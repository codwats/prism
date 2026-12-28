#!/usr/bin/env node
// Registers the PRISM ops Discord app's commands (#558). Run once, and again
// after changing COMMANDS:
//   DISCORD_BOT_TOKEN=<bot token> node scripts/register-discord-commands.mjs
// PUT replaces the whole global list, so a command taken out here leaves Discord too.
// Names must match netlify/edge-functions/discord-interactions-edge.ts.

const APP_ID = '1578899019286192170'; // public: it is in every install link

// Server install and user install; in servers, DMs with the bot, and group DMs.
const EVERYWHERE = { integration_types: [0, 1], contexts: [0, 1, 2] };
// Command types, and option types.
const MESSAGE_COMMAND = 3;
const SUB_COMMAND = 1;
const STRING = 3;
const USER = 6;

const COMMANDS = [
  {
    name: 'task', description: 'Add a commitment to PRISM ops', ...EVERYWHERE, options: [
      { type: STRING, name: 'title', description: 'What needs doing', required: true, max_length: 200 },
      { type: STRING, name: 'due', description: 'Due date, like 2026-12-09 or Dec 9', required: true, max_length: 20 },
      { type: USER, name: 'owner', description: 'Who owns it. You, unless you pick someone' },
    ],
  },
  {
    name: 'idea', description: 'Add an idea to PRISM ops', ...EVERYWHERE, options: [
      { type: STRING, name: 'title', description: 'The idea', required: true, max_length: 200 },
      { type: STRING, name: 'topic', description: 'Merch, cons or other', choices: [
        { name: 'Merch', value: 'merch' }, { name: 'Cons', value: 'cons' }, { name: 'Other', value: 'other' },
      ] },
    ],
  },
  {
    name: 'vendor', description: 'Vendor records in PRISM ops', ...EVERYWHERE, options: [
      { type: SUB_COMMAND, name: 'note', description: 'Add a note to a vendor', options: [
        { type: STRING, name: 'vendor', description: 'Which vendor', required: true, autocomplete: true, max_length: 200 },
        { type: STRING, name: 'text', description: 'The note', required: true, max_length: 4000 },
      ] },
    ],
  },
  // Message command: right-click a message, Apps, Add to PRISM ops.
  { type: MESSAGE_COMMAND, name: 'Add to PRISM ops', ...EVERYWHERE },
];

const token = process.env.DISCORD_BOT_TOKEN;
if (!token) {
  console.error('Set DISCORD_BOT_TOKEN (Developer Portal, Bot, Reset Token).');
  process.exit(1);
}
const res = await fetch(`https://discord.com/api/v10/applications/${APP_ID}/commands`, {
  method: 'PUT',
  headers: { 'Authorization': `Bot ${token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify(COMMANDS),
});
if (!res.ok) {
  console.error(`Discord refused the commands: ${res.status} ${await res.text()}`);
  process.exit(1);
}
console.log(`Registered ${(await res.json()).length} commands.`);
