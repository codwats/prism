#!/usr/bin/env node
// Emails each backer their claim codes through the Resend CLI (`resend login`), from the claim-codes.csv
// that scripts/backer-codes.mjs writes. Sends nothing without --test or --send.
//
//   node scripts/send-backer-codes.mjs <claim-codes.csv>                  check the CSV, write two previews
//   node scripts/send-backer-codes.mjs <csv> --test you@example.com   the samples, fake codes
//   node scripts/send-backer-codes.mjs <csv> --send [--limit 100]     real backers
//
// Backers already emailed are listed in sent.log beside the CSV and skipped, so
// --limit and a re-run after a failure both carry on from where it stopped.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCsv } from './backer-codes.mjs';
import { render, C, SANS } from './build-email-templates.mjs';

const FROM = 'PRISM <accounts@prismmtg.com>';
const REPLY_TO = 'hello@prismcardco.com';
const BATCH = 100; // Resend's most per batch call
const CODE = /^PRISM-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const claimUrl = code => `https://prismmtg.com/profile.html#claim=${code}`;

export function readBackers(csv) {
  const [header, ...rows] = parseCsv(csv);
  const at = name => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`No ${name} column: pass the claim-codes.csv from backer-codes.mjs.`);
    return i;
  };
  const num = at('backer_number'), mail = at('email'), own = at('own_code'), bundle = at('bundle_codes');
  return rows.map(r => {
    const b = { number: r[num], email: r[mail], own: r[own], bundle: (r[bundle] ?? '').split(' ').filter(Boolean) };
    if (!/^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(b.email) || ![b.own, ...b.bundle].every(c => CODE.test(c))) {
      throw new Error(`Backer ${b.number} has a bad email or code. Nothing was sent.`);
    }
    return b;
  });
}

export function buildEmail(b) {
  const subject = b.bundle.length ? 'Your PRISM lifetime Memberships' : 'Your PRISM lifetime Membership';
  const intro = 'Thank you for backing PRISM on Kickstarter. Your reward includes a lifetime Membership. '
    + 'To add it, open your link, sign in or create an account, then select Redeem. Any email address works.';
  const gift = 'Giving your own code as a gift? Ask them to redeem it before you sign in to PRISM with this email address. '
    + 'Signing in with it adds the Membership to your account.';
  const group = `Your bundle has ${b.bundle.length} more for your group. Give each person a different code. Each code works once.`;
  const p = html => `<p class="text" style="margin: 24px 0 0; font-family: ${SANS}; font-size: 16px; line-height: 1.55; color: ${C.text};">${html}</p>`;
  const link = code => `<a class="text" href="${claimUrl(code)}" style="color: ${C.button}; font-family: Menlo, Consolas, monospace;">${code}</a>`;
  return {
    from: FROM, to: [b.email], reply_to: REPLY_TO, subject,
    html: render({
      supabase: 'Backer claim codes', subject, heading: subject,
      body: `${intro}<br><br>Your code: <strong>${b.own}</strong>`,
      button: 'Redeem your code', url: claimUrl(b.own),
      after: (b.bundle.length ? p(`${group}<br><br>${b.bundle.map(link).join('<br>')}`) : '') + p(gift),
      why: 'You’re receiving this because you backed PRISM on Kickstarter with this address. Questions? Reply to this email.',
    }),
    text: [intro, `Your code: ${b.own}\n${claimUrl(b.own)}`,
      ...(b.bundle.length ? [group, b.bundle.map(c => `${c}\n${claimUrl(c)}`).join('\n\n')] : []),
      gift, 'You’re receiving this because you backed PRISM on Kickstarter with this address. Questions? Reply to this email.'].join('\n\n'),
  };
}

// The key is the payload's hash: if a reply is lost after Resend accepted the
// batch, re-running within 24 hours resends the same batch and Resend drops it.
export function sendBatch(emails, run = runResend) {
  const body = JSON.stringify(emails);
  run(body, `backer-codes/${createHash('sha256').update(body).digest('hex')}`);
}

// The Resend CLI holds the login, so no API key passes through here. A file, not
// stdin: the CLI fails to read a full batch from a pipe. mkdtemp is owner-only.
function runResend(body, key) {
  const tmp = mkdtempSync(join(tmpdir(), 'prism-batch-'));
  try {
    const file = join(tmp, 'batch.json');
    writeFileSync(file, body, { mode: 0o600 });
    const r = spawnSync('resend', ['emails', 'batch', '--file', file, '--idempotency-key', key, '--json'],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.error) throw new Error(`Could not run the Resend CLI: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`Resend refused the batch: ${r.stderr || r.stdout}`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export async function sendAll(backers, { logPath, limit = Infinity, run }) {
  const done = new Set(existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n') : []);
  const todo = backers.filter(b => !done.has(b.number));
  const now = todo.slice(0, limit);
  for (let i = 0; i < now.length; i += BATCH) {
    const chunk = now.slice(i, i + BATCH);
    sendBatch(chunk.map(buildEmail), run);
    appendFileSync(logPath, chunk.map(b => `${b.number}\n`).join(''), { mode: 0o600 });
    console.log(`  accepted ${i + chunk.length} of ${now.length}`);
    await new Promise(r => setTimeout(r, 250)); // well under Resend's rate limit
  }
  return { sent: now.length, left: todo.length - now.length };
}

async function main([path, mode, ...rest]) {
  if (!path || ![undefined, '--test', '--send'].includes(mode)) {
    throw new Error('Usage: node scripts/send-backer-codes.mjs <claim-codes.csv> [--test you@example.com | --send [--limit 100]]');
  }
  const csvPath = resolve(path), dir = dirname(csvPath), logPath = join(dir, 'sent.log');
  const backers = readBackers(readFileSync(csvPath, 'utf8'));
  const sample = (email, bundle) => ({ number: '0', email, own: 'PRISM-TEST-0001', bundle });
  const samples = email => [sample(email, []), sample(email, ['PRISM-TEST-0002', 'PRISM-TEST-0003', 'PRISM-TEST-0004'])];

  if (!mode) {
    const [single, bundle] = samples('you@example.com').map(buildEmail);
    writeFileSync(join(dir, 'preview-single.html'), single.html);
    writeFileSync(join(dir, 'preview-bundle.html'), bundle.html);
    console.log(`${backers.length} emails ready (${backers.filter(b => b.bundle.length).length} with bundle codes). Nothing sent. Previews in ${dir}`);
    return;
  }
  if (mode === '--test') {
    if (!rest[0]?.includes('@')) throw new Error('--test needs the address to send the samples to.');
    sendBatch(samples(rest[0]).map(buildEmail));
    console.log(`Sent 2 samples to ${rest[0]}. Their codes are fake.`);
    return;
  }
  const limit = rest.length ? Number(rest[1]) : Infinity;
  if (rest.length && (rest.length !== 2 || rest[0] !== '--limit' || !(Number.isInteger(limit) && limit > 0))) throw new Error('--send takes only --limit N.');
  const { sent, left } = await sendAll(backers, { logPath, limit });
  console.log(`Resend accepted ${sent} emails. ${left} left to send.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(err => { console.error(err.message); process.exit(1); });
}
