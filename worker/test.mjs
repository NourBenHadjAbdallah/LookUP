// Offline test of the bot: fake Telegram API + fake KV. Run: node test.mjs
import assert from 'node:assert/strict';
import worker from './src/index.js';

const store = new Map();
const KV = {
  async get(k, type) { const v = store.get(k); return v ? (type === 'json' ? JSON.parse(v.value) : v.value) : null; },
  async put(k, value, opts = {}) { store.set(k, { value, metadata: opts.metadata }); },
  async list({ prefix }) { return { keys: [...store].filter(([k]) => k.startsWith(prefix)).map(([name, v]) => ({ name, metadata: v.metadata })), list_complete: true }; },
};
const env = { BOT_TOKEN: 'T', ADMIN_CHAT_ID: '100', WEBHOOK_SECRET: 'whsec', API_KEY: 'apikey', USERS: KV };
const sent = [];
globalThis.fetch = async (url, init) => { sent.push({ method: url.split('/').pop(), ...JSON.parse(init.body) }); return new Response(JSON.stringify({ ok: true, result: {} })); };

const post = (update, secret = 'whsec') => worker.fetch(new Request('https://x/telegram', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: JSON.stringify(update) }), env);
const msg = (id, text, first = 'Amine') => ({ message: { chat: { id, type: 'private' }, from: { id, first_name: first, username: 'amine_' + id }, text } });
const press = (from, data) => ({ callback_query: { id: 'cq', from: { id: from }, data, message: { chat: { id: from }, message_id: 7 } } });
const subs = async key => (await worker.fetch(new Request('https://x/subscribers', { headers: { Authorization: 'Bearer ' + key } }), env));

// wrong secret is refused
assert.equal((await post(msg(200, '/start'), 'bad')).status, 403);
assert.equal(sent.length, 0);

// new user → welcome + admin gets Approve/Refuse buttons
await post(msg(200, '/start'));
assert.ok(sent.some(s => s.chat_id === '200' && /request was sent/.test(s.text)));
const toAdmin = sent.find(s => s.chat_id === '100');
assert.match(toAdmin.text, /New user/);
assert.equal(toAdmin.reply_markup.inline_keyboard[0][0].callback_data, 'approve:200');

// pressing Start again doesn't spam the admin
sent.length = 0; await post(msg(200, '/start'));
assert.ok(!sent.some(s => s.chat_id === '100'));

// a non-admin can't approve
sent.length = 0; await post(press(200, 'approve:200'));
assert.match(sent.find(s => s.method === 'answerCallbackQuery').text, /Only the admin/);
assert.equal((await (await subs('apikey')).json()).chat_ids.length, 0);

// admin approves → user notified, listed as subscriber
sent.length = 0; await post(press(100, 'approve:200'));
assert.ok(sent.some(s => s.chat_id === '200' && /You're in/.test(s.text)));
assert.ok(sent.some(s => s.method === 'editMessageText' && /Approved/.test(s.text)));
assert.deepEqual((await (await subs('apikey')).json()).chat_ids, ['200']);
assert.equal((await subs('wrong')).status, 403);

// second user refused → private message, no re-notify on /start
await post(msg(300, '/start', 'Sami')); await post(press(100, 'refuse:300'));
sent.length = 0; await post(msg(300, '/start', 'Sami'));
assert.ok(sent.some(s => /private/.test(s.text)) && !sent.some(s => s.chat_id === '100'));

// admin buttons
sent.length = 0; await post(msg(100, '👥 Users'));
const list = sent.find(s => s.chat_id === '100');
assert.match(list.text, /1 subscribed/); assert.match(list.text, /Amine/); assert.match(list.text, /Sami/);
assert.equal(list.reply_markup.inline_keyboard[0][0].callback_data, 'remove:200');
await post(msg(400, '/start', 'Lina'));
sent.length = 0; await post(msg(100, '🆕 Requests'));
assert.equal(sent.filter(s => s.chat_id === '100').length, 1); assert.match(sent[0].text, /Lina/);

// /stop and remove
await post(msg(200, '/stop'));
assert.deepEqual((await (await subs('apikey')).json()).chat_ids, []);
await post(press(100, 'approve:400')); await post(press(100, 'remove:400'));
assert.deepEqual((await (await subs('apikey')).json()).chat_ids, []);

// HTML in names is escaped
sent.length = 0; await post(msg(500, '/start', '<b>x</b>'));
assert.ok(sent.find(s => s.chat_id === '100').text.includes('&lt;b&gt;x&lt;/b&gt;'));

console.log('✅ all bot tests passed');
