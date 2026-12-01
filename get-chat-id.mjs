#!/usr/bin/env node
// Prints the Telegram chat ID(s) that have messaged your bot.
// 1. Send any message (e.g. "hello") to your bot in Telegram.
// 2. Run:  node get-chat-id.mjs   (reads TELEGRAM_BOT_TOKEN from the environment or from .env)
import { readFileSync, existsSync } from 'node:fs';

if (!process.env.TELEGRAM_BOT_TOKEN && existsSync('.env')) {
  for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*TELEGRAM_BOT_TOKEN\s*=\s*(.+?)\s*$/);
    if (m) process.env.TELEGRAM_BOT_TOKEN = m[1].replace(/^["']|["']$/g, '');
  }
}
const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  console.error('Put TELEGRAM_BOT_TOKEN=... in a .env file in this folder first (see README).');
  process.exit(1);
}
const r = await fetch(`https://api.telegram.org/bot${token}/getUpdates`);
const j = await r.json();
if (!j.ok) { console.error('Telegram said:', j.description); process.exit(1); }
const chats = new Map();
for (const u of j.result) {
  const c = (u.message || u.channel_post || u.edited_message || {}).chat;
  if (c) chats.set(c.id, c.first_name || c.title || c.username || '');
}
if (!chats.size) console.log('No messages yet. Send "hello" to your bot in Telegram, then run this again.');
for (const [id, name] of chats) console.log(`TELEGRAM_CHAT_ID=${id}   (${name})`);
