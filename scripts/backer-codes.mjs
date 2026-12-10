// Backer claim codes: one code per Kickstarter backer, from the backer report CSV.
//
//   BACKER_CODE_SECRET=... node scripts/backer-codes.mjs <report.csv> <out-dir> [--tier "Reward title"]...
//
// Writes <out-dir>/claim-codes.csv (for the mail merge to Kickstarter emails) and
// <out-dir>/claim-codes.sql (paste into the Supabase SQL editor). Both hold backer
// emails, so <out-dir> must be outside this public repo. A code is
// HMAC(secret, backer number), so a re-run gives every backer the same code and
// re-importing is safe. Keep the secret in the password manager: anyone with it
// and a backer number can make that backer's code. Runbook: docs/runbooks/enforcement-cutover.md.
import { createHmac, createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, relative, isAbsolute } from 'node:path';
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

export function claimCode(secret, backerNumber) {
  const mac = createHmac('sha256', secret).update(String(backerNumber)).digest();
  const body = [...mac.subarray(0, 8)].map(b => ALPHABET[b & 31]).join('');
  return `PRISM-${body.slice(0, 4)}-${body.slice(4)}`;
}

export const codeHash = code =>
  createHash('sha256').update(normalizeClaimCode(code), 'utf8').digest('hex');

// Kickstarter's report headers vary a little between exports, so match loosely.
function column(header, ...names) {
  const i = header.findIndex(h => names.some(n => h.trim().toLowerCase() === n));
  if (i < 0) throw new Error(`No column named ${names.join(' or ')}. Columns: ${header.join(', ')}`);
  return i;
}

export function buildBackers(rows, tiers = []) {
  const [header, ...data] = rows;
  const num = column(header, 'backer number', 'backer #', 'backer no');
  const mail = column(header, 'email', 'backer email');
  const tier = column(header, 'reward title', 'reward', 'reward tier');
  const seen = new Set();
  const backers = [], skipped = [];
  for (const r of data) {
    const backer = { number: Number(r[num]), email: r[mail].trim().toLowerCase(), tier: r[tier].trim() };
    if (!Number.isInteger(backer.number) || !backer.email.includes('@')) skipped.push(`bad row: ${r.join(',')}`);
    else if (tiers.length && !tiers.includes(backer.tier)) continue;
    else if (seen.has(backer.email)) skipped.push(`duplicate email, kept the first: backer ${backer.number}`);
    else { seen.add(backer.email); backers.push(backer); }
  }
  return { backers, skipped };
}

const sqlText = s => `'${s.replace(/'/g, "''")}'`;
const csvText = s => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

export function toSql(backers, secret) {
  const values = backers.map(b =>
    `  (${sqlText(b.email)}, ${b.number}, ${sqlText(codeHash(claimCode(secret, b.number)))})`);
  return `INSERT INTO public.backer_allowlist (email, backer_number, code_hash) VALUES
${values.join(',\n')}
ON CONFLICT (email) DO UPDATE SET backer_number = EXCLUDED.backer_number, code_hash = EXCLUDED.code_hash;

SELECT count(*) AS total,
       count(code_hash) AS with_code,
       count(*) FILTER (WHERE claimed_at IS NULL) AS unclaimed
FROM public.backer_allowlist;
`;
}

function main(argv) {
  const tiers = [];
  const paths = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tier') tiers.push(argv[++i]);
    else paths.push(argv[i]);
  }
  const secret = process.env.BACKER_CODE_SECRET ?? '';
  if (paths.length !== 2) throw new Error('Usage: BACKER_CODE_SECRET=... node scripts/backer-codes.mjs <report.csv> <out-dir> [--tier "Reward title"]...');
  if (secret.length < 32) throw new Error('BACKER_CODE_SECRET must be at least 32 characters (openssl rand -hex 32).');
  const outDir = resolve(paths[1]);
  const fromRepo = relative(fileURLToPath(new URL('..', import.meta.url)), outDir);
  if (!fromRepo.startsWith('..') && !isAbsolute(fromRepo)) throw new Error('Write the output outside the repo: it holds backer emails.');

  const { backers, skipped } = buildBackers(parseCsv(readFileSync(paths[0], 'utf8')), tiers);
  const counts = {};
  for (const b of backers) counts[b.tier] = (counts[b.tier] ?? 0) + 1;
  mkdirSync(outDir, { recursive: true });
  writeFileSync(resolve(outDir, 'claim-codes.csv'), ['backer_number,email,tier,code',
    ...backers.map(b => [b.number, b.email, b.tier, claimCode(secret, b.number)].map(String).map(csvText).join(','))].join('\n') + '\n');
  writeFileSync(resolve(outDir, 'claim-codes.sql'), toSql(backers, secret));
  console.log(`${backers.length} codes written to ${outDir}`);
  for (const [t, n] of Object.entries(counts)) console.log(`  ${n}  ${t}`);
  for (const s of skipped) console.warn(`  skipped ${s}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(1); }
}
