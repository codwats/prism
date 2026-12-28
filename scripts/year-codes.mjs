// Printed 1-year Membership codes (#574): a numbered batch for the printer.
//
//   BACKER_CODE_SECRET=... node scripts/year-codes.mjs <batch> <count> <out-dir>
//
// Writes <out-dir>/year-codes-<batch>.csv (one code a line, for the cards) and
// year-codes-<batch>.sql (paste into the Supabase SQL editor). Both must stay out
// of this public repo. A code is HMAC(secret, `year:batch:n`), so a re-run gives
// the same codes and a higher count only adds to the batch. Same secret as
// backer-codes.mjs. Runbook: docs/runbooks/enforcement-cutover.md.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { macCode, codeHash, readSecret, privateOutDir, writePrivate } from './backer-codes.mjs';

export const yearCode = (secret, batch, n) => macCode(secret, `year:${batch}:${n}`, 3);

export const toSql = (batch, codes) => `INSERT INTO public.year_codes (code_hash, batch) VALUES
${codes.map(code => `  ('${codeHash(code)}', '${batch}')`).join(',\n')}
ON CONFLICT (code_hash) DO NOTHING;

SELECT count(*) AS codes, count(redeemed_at) AS redeemed, count(cancelled_at) AS cancelled
FROM public.year_codes WHERE batch = '${batch}';
`;

function main([batch, count, out]) {
  if (!out) throw new Error('Usage: BACKER_CODE_SECRET=... node scripts/year-codes.mjs <batch> <count> <out-dir>');
  if (!/^[a-z0-9-]+$/.test(batch)) throw new Error('The batch name takes lowercase letters, digits and dashes.');
  if (!/^[1-9]\d*$/.test(count)) throw new Error('The count must be a whole number above 0.');
  const secret = readSecret();
  const outDir = privateOutDir(out);
  const codes = Array.from({ length: Number(count) }, (_, i) => yearCode(secret, batch, i + 1));
  writePrivate(resolve(outDir, `year-codes-${batch}.csv`), ['code', ...codes].join('\n') + '\n');
  writePrivate(resolve(outDir, `year-codes-${batch}.sql`), toSql(batch, codes));
  console.log(`${codes.length} codes for batch ${batch} written to ${outDir}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(1); }
}
