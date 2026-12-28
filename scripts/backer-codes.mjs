// Backer claim codes: one code per lifetime seat, from the Kickstarter backer report CSV.
//
//   BACKER_CODE_SECRET=... node scripts/backer-codes.mjs <report.csv> <out-dir>
//     [--tier "Reward title"]...      only these tiers carry a Membership (default: all)
//     [--seats "Reward title=4"]...   lifetime Memberships in a tier (default 1)
//
// A "Seats" column in the CSV, when present, wins over --seats for its row.
// Seat 1 is the backer's own (it and their Kickstarter email match each other);
// seats 2 and up are codes for the rest of a bundle.
//
// Writes <out-dir>/claim-codes.csv (for the mail merge to Kickstarter emails) and
// <out-dir>/claim-codes.sql (paste into the Supabase SQL editor). Both hold backer
// emails, so <out-dir> must be outside this public repo. A code is
// HMAC(secret, `number:seat`), so a re-run gives every seat the same code and
// re-importing is safe. Keep the secret in the password manager: anyone with it
// and a backer number can make that backer's code. Runbook: docs/runbooks/enforcement-cutover.md.
import { createHmac, createHash } from 'node:crypto';
import { readFileSync, mkdirSync, realpathSync, openSync, fchmodSync, ftruncateSync, writeSync, closeSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32: no I, L, O, U

export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(f => f.trim()));
}

// Must match redeem_backer_code in supabase-schema.sql.
export function normalizeClaimCode(code) {
  let body = String(code).toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (body.startsWith('PRISM')) body = body.slice(5);
  return body.replace(/O/g, '0').replace(/[IL]/g, '1');
}

// 5 bits a character, `groups` groups of four. Also year-codes.mjs, whose codes have three.
export function macCode(secret, input, groups) {
  const mac = createHmac('sha256', secret).update(input).digest();
  const body = [...mac.subarray(0, groups * 4)].map(b => ALPHABET[b & 31]).join('');
  return `PRISM-${body.match(/.{4}/g).join('-')}`;
}

export const claimCode = (secret, backerNumber, seat = 1) => macCode(secret, `${backerNumber}:${seat}`, 2);

export const codeHash = code =>
  createHash('sha256').update(normalizeClaimCode(code), 'utf8').digest('hex');

// Kickstarter's report headers vary a little between exports, so match loosely.
const findColumn = (header, ...names) => header.findIndex(h => names.some(n => h.trim().toLowerCase() === n));
function column(header, ...names) {
  const i = findColumn(header, ...names);
  if (i < 0) throw new Error(`No column named ${names.join(' or ')}. Columns: ${header.join(', ')}`);
  return i;
}

export function buildBackers(rows, tiers = [], tierSeats = {}) {
  const [header, ...data] = rows;
  const num = column(header, 'backer number', 'backer #', 'backer no');
  const mail = column(header, 'email', 'backer email');
  const tier = column(header, 'reward title', 'reward', 'reward tier');
  const seatCol = findColumn(header, 'seats', 'lifetime seats');
  const statusCol = findColumn(header, 'pledged status', 'pledge status');
  const refundCol = findColumn(header, 'pledge total refunded');
  const pmOnlyCol = findColumn(header, 'pledge manager backer only');
  const pmTotalCol = findColumn(header, 'pledge manager total');
  const pmRefundCol = findColumn(header, 'pledge manager total refunded');
  const cell = (r, i) => (i >= 0 ? (r[i] ?? '').trim() : '');
  const money = (r, i) => Number(cell(r, i).replace(/[^0-9.]/g, '')) || 0;
  // Why a row gets no seats, or '' when it paid. A lifetime grant can't be
  // taken back, so any refund, even partial, rules the row out.
  const unpaidReason = r => {
    if (money(r, refundCol) > 0) return 'pledge refunded';
    // Pledge Manager-only backers paid there, so their Pledged Status says nothing.
    if (/^(true|yes|y|1)$/i.test(cell(r, pmOnlyCol))) {
      return money(r, pmTotalCol) > 0 && money(r, pmRefundCol) === 0 ? '' : 'Pledge Manager order unpaid or refunded';
    }
    // Dropped or errored pledges were never paid.
    if (statusCol >= 0 && cell(r, statusCol).toLowerCase() !== 'collected') {
      return `pledge not collected (${cell(r, statusCol) || 'blank'})`;
    }
    return '';
  };
  const seen = new Set();
  const backers = [], skipped = [];
  for (const r of data) {
    const backer = { number: Number(r[num]), email: (r[mail] ?? '').trim().toLowerCase(), tier: (r[tier] ?? '').trim() };
    backer.seats = Number(seatCol >= 0 && r[seatCol]?.trim() ? r[seatCol] : tierSeats[backer.tier] ?? 1);
    if (tiers.length && !tiers.includes(backer.tier)) continue;
    const reason = unpaidReason(r);
    if (!Number.isInteger(backer.number) || !backer.email.includes('@') || !(Number.isInteger(backer.seats) && backer.seats >= 1)) {
      skipped.push(`bad row: ${r.join(',')}`);
    }
    else if (reason) skipped.push(`${reason}: backer ${backer.number}`);
    else if (seen.has(backer.email)) skipped.push(`duplicate email, kept the first: backer ${backer.number}`);
    else { seen.add(backer.email); backers.push(backer); }
  }
  return { backers, skipped };
}

const sqlText = s => `'${s.replace(/'/g, "''")}'`;
const csvText = s => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

export const seatCodes = (secret, b) =>
  Array.from({ length: b.seats }, (_, i) => claimCode(secret, b.number, i + 1));

export function toSql(backers, secret) {
  const emails = backers.map(b => `  (${sqlText(b.email)})`);
  const codes = backers.flatMap(b => seatCodes(secret, b).map((code, i) =>
    `  (${sqlText(codeHash(code))}, ${b.number}, ${i + 1}, ${i === 0 ? sqlText(b.email) : 'NULL'})`));
  return `BEGIN;
-- Email claims wait for the load, so seat 1 can't be claimed between the inserts and the update below.
LOCK TABLE public.backer_allowlist IN SHARE ROW EXCLUSIVE MODE;
INSERT INTO public.backer_allowlist (email) VALUES
${emails.join(',\n')}
ON CONFLICT (email) DO NOTHING;

-- On a re-run, an unclaimed seat 1 follows the backer's current email.
INSERT INTO public.backer_codes (code_hash, backer_number, seat, email) VALUES
${codes.join(',\n')}
ON CONFLICT (code_hash) DO UPDATE SET email = EXCLUDED.email
WHERE backer_codes.claimed_at IS NULL AND backer_codes.email IS DISTINCT FROM EXCLUDED.email
  AND NOT EXISTS (SELECT 1 FROM public.backer_allowlist a
                  WHERE a.email = backer_codes.email AND a.claimed_at IS NOT NULL);

-- Every allowlist email must be some backer's seat 1, or it is a second grant
-- for that seat (an old email left behind by the move above).
DELETE FROM public.backer_allowlist a
WHERE a.claimed_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM public.backer_codes c WHERE c.email = a.email);

-- A backer who claimed by email before this load has used their seat 1 already.
UPDATE public.backer_codes c SET claimed_at = a.claimed_at, claimed_by = a.claimed_by
FROM public.backer_allowlist a
WHERE c.email = a.email AND c.claimed_at IS NULL AND a.claimed_at IS NOT NULL;
COMMIT;

SELECT count(*) AS codes,
       count(DISTINCT backer_number) AS backers,
       count(*) FILTER (WHERE claimed_at IS NULL) AS unclaimed
FROM public.backer_codes;
`;
}

export function readSecret() {
  const secret = process.env.BACKER_CODE_SECRET ?? '';
  if (secret.length < 32) throw new Error('BACKER_CODE_SECRET must be at least 32 characters (openssl rand -hex 32).');
  return secret;
}

// mkdir first so realpath sees through symlinks before the inside-the-repo check.
export function privateOutDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const outDir = realpathSync(path);
  const fromRepo = relative(realpathSync(fileURLToPath(new URL('..', import.meta.url))), outDir);
  if (fromRepo !== '..' && !fromRepo.startsWith('..' + sep) && !isAbsolute(fromRepo)) {
    throw new Error('Write the output outside the repo: it holds live codes.');
  }
  return outDir;
}

// Owner-only: the files hold live codes and backer emails. A file left by an
// earlier run keeps its mode on open, so tighten it before truncating and writing.
export function writePrivate(path, text) {
  const fd = openSync(path, 'a', 0o600);
  try {
    fchmodSync(fd, 0o600);
    ftruncateSync(fd, 0);
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

function main(argv) {
  const tiers = [], paths = [], tierSeats = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tier') tiers.push(argv[++i]);
    else if (argv[i] === '--seats') {
      const [, title, n] = argv[++i]?.match(/^(.*)=(\d+)$/) ?? [];
      if (!title) throw new Error('--seats takes "Reward title=4"');
      tierSeats[title] = Number(n);
    } else paths.push(argv[i]);
  }
  if (paths.length !== 2) throw new Error('Usage: BACKER_CODE_SECRET=... node scripts/backer-codes.mjs <report.csv> <out-dir> [--tier "Reward title"]... [--seats "Reward title=4"]...');
  const secret = readSecret();
  const { backers, skipped } = buildBackers(parseCsv(readFileSync(paths[0], 'utf8')), tiers, tierSeats);
  if (!backers.length) throw new Error('No backers selected: check --tier against the Reward title column.');

  const outDir = privateOutDir(paths[1]);
  const counts = {};
  for (const b of backers) {
    const key = `${b.tier}, ${b.seats} seat${b.seats === 1 ? '' : 's'}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  // One row per backer for the mail merge: their own code, then any bundle codes.
  writePrivate(resolve(outDir, 'claim-codes.csv'), ['backer_number,email,tier,seats,own_code,bundle_codes',
    ...backers.map(b => {
      const [own, ...rest] = seatCodes(secret, b);
      return [b.number, b.email, b.tier, b.seats, own, rest.join(' ')].map(String).map(csvText).join(',');
    })].join('\n') + '\n');
  writePrivate(resolve(outDir, 'claim-codes.sql'), toSql(backers, secret));
  const total = backers.reduce((n, b) => n + b.seats, 0);
  console.log(`${total} codes for ${backers.length} backers written to ${outDir}`);
  for (const [t, n] of Object.entries(counts)) console.log(`  ${n} backers  ${t}`);
  for (const s of skipped) console.warn(`  skipped ${s}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(1); }
}
