#!/usr/bin/env node
// Connects your Telegram bot to the deployed worker (run once after `npx wrangler deploy`).
// Usage:  node set-webhook.mjs https://lookup-job-bot.<your-subdomain>.workers.dev
// Reads TELEGRAM_BOT_TOKEN and WEBHOOK_SECRET from the environment or from ../.env
import { readFileSync, existsSync } from 'node:fs';

for (const f of ['../.env', '.env']) if (existsSync(f)) for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.+?)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const token = process.env.TELEGRAM_BOT_TOKEN, secret = process.env.WEBHOOK_SECRET, base = process.argv[2];
if (!token || !secret || !/^https:\/\//.test(base || '')) {
  console.error('Usage: node set-webhook.mjs https://<your-worker>.workers.dev\nNeeds TELEGRAM_BOT_TOKEN and WEBHOOK_SECRET in ../.env (the same WEBHOOK_SECRET you gave wrangler).');
  process.exit(1);
}
const call = async (method, body) => {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json(); if (!j.ok) throw new Error(`${method}: ${j.description}`); return j;
};
await call('setWebhook', { url: base.replace(/\/$/, '') + '/telegram', secret_token: secret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
await call('setMyCommands', { commands: [{ command: 'start', description: 'Ask to get the daily job alert' }, { command: 'stop', description: 'Stop the job alert' }] });
console.log('✅ Webhook set. Open your bot in Telegram and send /start to see the admin buttons.');
