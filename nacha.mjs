// Deterministic NACHA (US ACH) file builder and validator. No network, no AI, no floats for money.
// Runs unchanged in the browser and in Node.

export const LIMITS = { maxCents: 9999999999n, nameLen: 22, accountLen: 17, idLen: 15 };

// ---------- CSV ----------
export function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  const s = text.replace(/^\uFEFF/, '');
  // Rows copied straight from Excel or Google Sheets are tab-separated; saved CSV files use commas.
  const sep = s.split(/\r?\n/, 1)[0].includes('\t') ? '\t' : ',';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((x) => x.trim() !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  if (q) throw new Error('CSV has an unclosed quote');
  row.push(cell);
  if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}

const HEADER_ALIASES = {
  name: ['name', 'payee', 'payee name', 'employee', 'vendor', 'recipient'],
  routing: ['routing', 'routing number', 'aba', 'aba number', 'rtn', 'transit'],
  account: ['account', 'account number', 'acct', 'bank account'],
  amount: ['amount', 'amt', 'payment', 'net pay'],
  type: ['type', 'account type'],
  id: ['id', 'reference', 'employee id', 'vendor id', 'invoice'],
};

export function rowsFromCsv(text) {
  const table = parseCsv(text);
  if (table.length < 2) throw new Error('The sheet needs a header row and at least one payment row');
  const head = table[0].map((h) => h.trim().toLowerCase());
  const col = {};
  for (const [key, names] of Object.entries(HEADER_ALIASES)) col[key] = head.findIndex((h) => names.includes(h));
  const missing = ['name', 'routing', 'account', 'amount'].filter((k) => col[k] < 0);
  if (missing.length) throw new Error(`Missing column(s): ${missing.join(', ')}`);
  return table.slice(1).map((r, i) => ({
    line: i + 2,
    name: (r[col.name] ?? '').trim(),
    routing: (r[col.routing] ?? '').trim(),
    account: (r[col.account] ?? '').trim(),
    amount: (r[col.amount] ?? '').trim(),
    type: col.type >= 0 ? (r[col.type] ?? '').trim() : '',
    id: col.id >= 0 ? (r[col.id] ?? '').trim() : '',
  }));
}

// ---------- field checks ----------
export function routingIsValid(r) {
  if (!/^\d{9}$/.test(r)) return false;
  const d = [...r].map(Number);
  return (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8])) % 10 === 0;
}

// "1,234.50" or "$1234.5" -> 123450n cents. Never uses floating point.
export function amountToCents(raw) {
  const s = raw.replace(/[$\s]/g, '');
  if (/e/i.test(s)) return { error: 'amount is in scientific notation (spreadsheet formatting); format the column as Number' };
  if (/^\(.*\)$/.test(s) || s.startsWith('-')) return { error: 'negative amounts are not allowed' };
  if (!/^\d{1,3}(,\d{3})*(\.\d+)?$|^\d+(\.\d+)?$/.test(s)) return { error: `"${raw}" is not a valid amount` };
  const [whole, frac = ''] = s.replace(/,/g, '').split('.');
  if (frac.length > 2) return { error: 'amount has more than 2 decimal places' };
  const cents = BigInt(whole) * 100n + BigInt((frac + '00').slice(0, 2));
  if (cents === 0n) return { error: 'zero amounts are not allowed (prenotes are not supported)' };
  if (cents > LIMITS.maxCents) return { error: 'amount exceeds the ACH maximum of $99,999,999.99' };
  return { cents };
}

const ACH_TEXT = /^[A-Z0-9 .,&'\-\/#()*$:;@+=!?%]*$/;

function cleanText(raw) {
  const up = raw.toUpperCase().replace(/\s+/g, ' ').trim();
  return ACH_TEXT.test(up) ? { text: up } : { error: 'contains characters that ACH files cannot carry (accents, non-Latin letters or symbols)' };
}

// ---------- validation of input rows ----------
export function checkRows(rows, { allowDuplicates = false } = {}) {
  const errors = [], warnings = [], entries = [], seen = new Map();
  for (const r of rows) {
    const e = (msg) => errors.push({ line: r.line, message: msg });
    const name = cleanText(r.name);
    if (!r.name) e('name is empty');
    else if (name.error) e(`name ${name.error}`);
    else if (name.text.length > LIMITS.nameLen) warnings.push({ line: r.line, message: `name shortened to ${LIMITS.nameLen} characters: "${name.text.slice(0, LIMITS.nameLen)}"` });

    let routing = r.routing.replace(/[\s-]/g, '');
    if (/e\+?\d+$/i.test(routing)) e('routing number is in scientific notation; format the column as Text');
    else if (/^\d{8}$/.test(routing)) e('routing number has 8 digits; a leading zero was probably dropped by the spreadsheet. Format the column as Text and re-enter it');
    else if (!/^\d{9}$/.test(routing)) e('routing number must be exactly 9 digits');
    else if (!routingIsValid(routing)) e('routing number fails the ABA check digit; it is mistyped');

    const account = r.account.replace(/[\s-]/g, '').toUpperCase();
    if (!account) e('account number is empty');
    else if (/^\d(\.\d+)?E\+?\d+$/.test(account)) e('account number is in scientific notation; digits were lost by the spreadsheet. Format the column as Text and re-enter it');
    else if (!/^[A-Z0-9]+$/.test(account)) e('account number contains invalid characters');
    else if (account.length > LIMITS.accountLen) e(`account number is longer than ${LIMITS.accountLen} characters`);

    const amt = amountToCents(r.amount);
    if (amt.error) e(amt.error);

    const t = r.type.toLowerCase();
    let kind = 'checking';
    if (t === '' || t.startsWith('c')) kind = 'checking';
    else if (t.startsWith('s')) kind = 'savings';
    else e(`account type "${r.type}" must be checking or savings`);

    const id = cleanText(r.id);
    if (id.error) e(`id ${id.error}`);
    else if (id.text.length > LIMITS.idLen) e(`id is longer than ${LIMITS.idLen} characters`);

    const key = `${routing}|${account}|${amt.cents}|${name.text}`;
    if (seen.has(key)) {
      const msg = `same payee, account and amount as line ${seen.get(key)}; possible double payment`;
      (allowDuplicates ? warnings : errors).push({ line: r.line, message: msg });
    } else seen.set(key, r.line);

    entries.push({ line: r.line, name: name.text, routing, account, cents: amt.cents, kind, id: id.text ?? '' });
  }
  return { errors, warnings, entries };
}

// ---------- file building ----------
const padR = (s, n) => (s ?? '').toString().slice(0, n).padEnd(n, ' ');
const padL = (v, n) => v.toString().padStart(n, '0').slice(-n);
const yymmdd = (iso) => iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10);

export function checkSettings(s) {
  const errors = [];
  const need = (k, re, msg) => { if (!re.test(s[k] ?? '')) errors.push({ line: 0, message: msg }); };
  need('bankRouting', /^\d{9}$/, 'your bank routing number must be 9 digits');
  if (/^\d{9}$/.test(s.bankRouting ?? '') && !routingIsValid(s.bankRouting)) errors.push({ line: 0, message: 'your bank routing number fails the ABA check digit' });
  need('companyId', /^[A-Z0-9]{9,10}$/, 'company ID must be 9-10 letters or digits (usually 1 + your EIN, as assigned by your bank)');
  need('companyName', /^.{1,16}$/, 'company name is required (max 16 characters)');
  need('bankName', /^.{1,23}$/, 'bank name is required (max 23 characters)');
  need('effectiveDate', /^\d{4}-\d{2}-\d{2}$/, 'effective date must be YYYY-MM-DD');
  need('createdAt', /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/, 'creation time must be an ISO timestamp');
  if (!['PPD', 'CCD'].includes(s.secCode)) errors.push({ line: 0, message: 'entry class must be PPD (people) or CCD (businesses)' });
  if (s.balanced) {
    if (!/^[A-Z0-9]{1,17}$/.test((s.offsetAccount ?? '').toUpperCase())) errors.push({ line: 0, message: 'balanced file: your own account number (for the offset entry) is required, up to 17 letters or digits' });
    if (s.offsetType && !['checking', 'savings'].includes(s.offsetType)) errors.push({ line: 0, message: 'balanced file: offset account type must be checking or savings' });
  }
  if (!['credit', 'debit'].includes(s.direction)) errors.push({ line: 0, message: 'direction must be credit (pay out) or debit (collect)' });
  for (const k of ['companyName', 'bankName', 'description']) {
    if (s[k] && !ACH_TEXT.test(s[k].toUpperCase())) errors.push({ line: 0, message: `${k} contains characters that ACH files cannot carry` });
  }
  return errors;
}

export function buildFile(entries, s) {
  const odfi = s.bankRouting.slice(0, 8);
  const credit = s.direction === 'credit';
  const svc = s.balanced ? '200' : (credit ? '220' : '225');
  const lines = [];
  lines.push('1' + '01' + ' ' + s.bankRouting + s.companyId.padStart(10, ' ') + yymmdd(s.createdAt) +
    s.createdAt.slice(11, 13) + s.createdAt.slice(14, 16) + (s.fileIdModifier ?? 'A') + '094' + '10' + '1' +
    padR(s.bankName.toUpperCase(), 23) + padR(s.companyName.toUpperCase(), 23) + padR('', 8));
  lines.push('5' + svc + padR(s.companyName.toUpperCase(), 16) + padR('', 20) + padR(s.companyId, 10) + s.secCode +
    padR((s.description ?? 'PAYMENT').toUpperCase(), 10) + padR('', 6) + yymmdd(s.effectiveDate) + '   ' + '1' + odfi + padL(1, 7));
  let hash = 0n, total = 0n, seq = 0;
  for (const e of entries) {
    seq++;
    const code = credit ? (e.kind === 'savings' ? '32' : '22') : (e.kind === 'savings' ? '37' : '27');
    lines.push('6' + code + e.routing + padR(e.account, 17) + padL(e.cents, 10) + padR(e.id, 15) + padR(e.name, 22) +
      '  ' + '0' + odfi + padL(seq, 7));
    hash += BigInt(e.routing.slice(0, 8)); total += e.cents;
  }
  let debit = credit ? 0n : total, cr = credit ? total : 0n;
  if (s.balanced) {
    // Offset entry: one opposite-direction entry against the company's own account, so the batch nets to zero.
    seq++;
    const sav = s.offsetType === 'savings';
    const code = credit ? (sav ? '37' : '27') : (sav ? '32' : '22');
    lines.push('6' + code + s.bankRouting + padR(s.offsetAccount.toUpperCase(), 17) + padL(total, 10) + padR('OFFSET', 15) +
      padR(s.companyName.toUpperCase(), 22) + '  ' + '0' + odfi + padL(seq, 7));
    hash += BigInt(s.bankRouting.slice(0, 8));
    if (credit) debit += total; else cr += total;
  }
  const h = padL(hash % 10000000000n, 10);
  lines.push('8' + svc + padL(seq, 6) + h + padL(debit, 12) + padL(cr, 12) + padR(s.companyId, 10) + padR('', 19) + padR('', 6) + odfi + padL(1, 7));
  const blocks = Math.ceil((lines.length + 1) / 10);
  lines.push('9' + padL(1, 6) + padL(blocks, 6) + padL(seq, 8) + h + padL(debit, 12) + padL(cr, 12) + padR('', 39));
  while (lines.length % 10 !== 0) lines.push('9'.repeat(94));
  return lines.join('\r\n') + '\r\n';
}

// ---------- independent validator for any NACHA file ----------
export function validateFile(text) {
  const problems = [];
  const lines = text.split(/\r?\n/); if (lines.at(-1) === '') lines.pop();
  const p = (n, msg) => problems.push({ line: n, message: msg });
  if (!lines.length) return { ok: false, problems: [{ line: 0, message: 'file is empty' }] };
  lines.forEach((l, i) => { if (l.length !== 94) p(i + 1, `record is ${l.length} characters, must be 94`); });
  if (problems.length) return { ok: false, problems };
  if (lines.length % 10 !== 0) p(lines.length, 'record count is not a multiple of 10 (missing 9-fill padding)');
  if (lines[0][0] !== '1') p(1, 'first record must be a file header (type 1)');
  // Compares a numeric field with the expected value; reports letters or blanks instead of throwing.
  const same = (n, raw, want, label, msg) => {
    if (!/^\d+$/.test(raw)) p(n, `${label} is not numeric`);
    else if (BigInt(raw) !== BigInt(want)) p(n, msg);
  };
  // Called when the records belonging to the last entry are over.
  const closeEntry = () => {
    if (open?.wants && !open.got) p(open.line, 'addenda indicator is 1 but no addenda record follows this payment');
    open = null;
  };
  let open = null, fPayments = 0, fAddenda = 0;
  let batch = null, batches = 0, fEntries = 0, fHash = 0n, fDebit = 0n, fCredit = 0n, control = null;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i], n = i + 1, t = l[0];
    if (control) { if (l !== '9'.repeat(94)) p(n, 'only 9-fill records may follow the file control record'); continue; }
    if (t !== '7') closeEntry();
    if (t === '5') {
      if (batch) p(n, 'batch header inside an open batch');
      batch = { svc: l.slice(1, 4), sec: l.slice(50, 53), count: 0, hash: 0n, debit: 0n, credit: 0n, odfi: l.slice(79, 87), last: 0 };
      if (!['200', '220', '225'].includes(batch.svc)) p(n, `unknown service class ${batch.svc}`);
      if (batch.sec === 'IAT') p(n, 'international (IAT) batches use a different layout and are not supported by this checker');
      if (!/^\d{6}$/.test(l.slice(69, 75))) p(n, 'effective entry date is not YYMMDD');
    } else if (t === '6') {
      if (!batch) { p(n, 'entry outside a batch'); continue; }
      open = { line: n, trace: l.slice(87, 94), wants: l[78] === '1', got: 0 };
      batch.count++; fPayments++;
      const code = l.slice(1, 3), rt = l.slice(3, 12), amt = l.slice(29, 39), trace = l.slice(79, 94);
      if (!routingIsValid(rt)) p(n, `routing number ${rt} fails the check digit`);
      if (/^\d{8}/.test(rt)) batch.hash += BigInt(rt.slice(0, 8));
      if (!/^\d{10}$/.test(amt)) { p(n, 'amount is not numeric'); continue; }
      const isCredit = ['22', '32', '23', '33', '24', '34'].includes(code), isDebit = ['27', '37', '28', '38', '29', '39'].includes(code);
      if (!isCredit && !isDebit) p(n, `unsupported transaction code ${code}`);
      if ((isCredit || isDebit) && !'27'.includes(code[1]) && BigInt(amt) !== 0n) p(n, `transaction code ${code} is a test or zero-dollar entry, so its amount must be zero`);
      if (batch.svc === '220' && isDebit) p(n, 'debit entry in a credits-only batch');
      if (batch.svc === '225' && isCredit) p(n, 'credit entry in a debits-only batch');
      if (trace.slice(0, 8) !== batch.odfi) p(n, 'trace number does not start with the originating bank ID');
      const sq = Number(trace.slice(8)); if (!(sq > batch.last)) p(n, 'trace numbers are not ascending'); batch.last = sq;
      if (!'01'.includes(l[78])) p(n, 'addenda indicator (position 79) must be 0 or 1');
      if (isCredit) batch.credit += BigInt(amt); else batch.debit += BigInt(amt);
    } else if (t === '7') {
      if (!batch) { p(n, 'addenda record outside a batch'); continue; }
      batch.count++; fAddenda++;
      if (!open) { p(n, 'addenda record does not follow a payment'); continue; }
      open.got++;
      const kind = l.slice(1, 3);
      if (!open.wants && open.got === 1) p(open.line, 'addenda indicator is 0 but an addenda record follows this payment');
      if (kind === '98' || kind === '99') { p(n, 'this looks like a return or correction file from the bank; the checker only covers files you send'); continue; }
      if (kind !== '05') { p(n, `unsupported addenda type ${kind}`); continue; }
      if (['PPD', 'CCD'].includes(batch.sec) && open.got === 2) p(n, `${batch.sec} payments can carry only one addenda record`);
      same(n, l.slice(83, 87), open.got, 'addenda sequence number', `addenda sequence number says ${Number(l.slice(83, 87))}, expected ${open.got}`);
      if (l.slice(87, 94) !== open.trace) p(n, 'addenda entry number does not match the payment above it (last 7 digits of its trace number)');
    } else if (t === '8') {
      if (!batch) { p(n, 'batch control without a batch'); continue; }
      if (Number(l.slice(4, 10)) !== batch.count) p(n, `batch entry count says ${Number(l.slice(4, 10))}, file has ${batch.count}`);
      same(n, l.slice(10, 20), batch.hash % 10000000000n, 'batch entry hash', 'batch entry hash does not match the entries');
      same(n, l.slice(20, 32), batch.debit, 'batch debit total', 'batch debit total does not match the entries');
      same(n, l.slice(32, 44), batch.credit, 'batch credit total', 'batch credit total does not match the entries');
      batches++; fEntries += batch.count; fHash += batch.hash; fDebit += batch.debit; fCredit += batch.credit; batch = null;
    } else if (t === '9') {
      if (batch) p(n, 'file control before the batch was closed');
      control = true;
      if (Number(l.slice(1, 7)) !== batches) p(n, 'file batch count is wrong');
      if (Number(l.slice(7, 13)) !== lines.length / 10) p(n, 'file block count is wrong');
      if (Number(l.slice(13, 21)) !== fEntries) p(n, 'file entry count is wrong');
      same(n, l.slice(21, 31), fHash % 10000000000n, 'file entry hash', 'file entry hash is wrong');
      same(n, l.slice(31, 43), fDebit, 'file debit total', 'file debit total is wrong');
      same(n, l.slice(43, 55), fCredit, 'file credit total', 'file credit total is wrong');
    } else p(n, `unknown record type "${t}"`);
  }
  if (!control) p(lines.length, 'file control record (type 9) is missing');
  if (!batches) p(lines.length, 'file has no complete batch');
  return { ok: problems.length === 0, problems, summary: { batches, entries: fPayments, addenda: fAddenda, debitCents: fDebit, creditCents: fCredit } };
}

// ---------- one call: sheet in, safe file out (or a list of reasons why not) ----------
export function makeAchFile(csvText, settings, opts = {}) {
  let rows;
  try { rows = rowsFromCsv(csvText); } catch (err) { return { ok: false, errors: [{ line: 0, message: err.message }], warnings: [] }; }
  const { errors, warnings, entries } = checkRows(rows, opts);
  errors.push(...checkSettings(settings));
  if (opts.maxEntries && rows.length > opts.maxEntries) {
    errors.push({ line: 0, message: `the free version builds files of up to ${opts.maxEntries} payments; this sheet has ${rows.length}. Every row was still checked above` });
  }
  if (errors.length) return { ok: false, errors, warnings };
  const file = buildFile(entries, settings);
  const check = validateFile(file); // refuse to hand over anything our own validator rejects
  if (!check.ok) return { ok: false, errors: check.problems.map((x) => ({ line: 0, message: `internal check failed: ${x.message}` })), warnings };
  const totalCents = entries.reduce((a, e) => a + e.cents, 0n);
  return { ok: true, file, warnings, errors: [], summary: { entries: entries.length, balanced: !!settings.balanced, totalCents, total: centsToText(totalCents) } };
}

export function centsToText(c) {
  const s = c.toString().padStart(3, '0');
  return '$' + s.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + s.slice(-2);
}
