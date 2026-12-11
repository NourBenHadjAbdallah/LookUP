// Offline test of the bot: fake Telegram API + fake KV. Run: node test.mjs
import assert from 'node:assert/strict';
import worker from './src/index.js';

const store = new Map();
const KV = {
  async delete(k) { store.delete(k); },
  async get(k, type) { const v = store.get(k); return v ? (type === 'json' ? JSON.parse(v.value) : v.value) : null; },
  async put(k, value, opts = {}) { store.set(k, { value, metadata: opts.metadata }); },
  async list({ prefix }) { return { keys: [...store].filter(([k]) => k.startsWith(prefix)).map(([name, v]) => ({ name, metadata: v.metadata })), list_complete: true }; },
};
const env = { BOT_TOKEN: 'T', ADMIN_CHAT_ID: '100', WEBHOOK_SECRET: 'whsec', API_KEY: 'apikey', USERS: KV, GH_TOKEN: 'gh', GH_REPO: 'me/LookUP' };
const sent = [];
const getUserStatus = async id => JSON.parse(store.get('user:' + id).value).status;
const dispatches = [];
globalThis.fetch = async (url, init) => {
  if (url.startsWith('https://api.github.com/')) { dispatches.push({ url, auth: init.headers.Authorization, ...JSON.parse(init.body) }); return new Response(null, { status: 204 }); }
  sent.push({ method: url.split('/').pop(), ...JSON.parse(init.body) }); return new Response(JSON.stringify({ ok: true, result: {} }));
};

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

// second user refused → may ask again once a day, the admin decides
await post(msg(300, '/start', 'Sami')); await post(press(100, 'refuse:300'));
sent.length = 0; await post(msg(300, '/start', 'Sami'));
const again = sent.find(s => s.chat_id === '100');
assert.match(again.text, /refused earlier/); assert.equal(again.reply_markup.inline_keyboard[0][0].callback_data, 'approve:300');
sent.length = 0; await post(msg(300, '/start', 'Sami')); // second try the same day: no new admin message
assert.ok(!sent.some(s => s.chat_id === '100') && sent.some(s => /already sent/.test(s.text)));
assert.equal((await getUserStatus('300')), 'refused');

// admin buttons
sent.length = 0; await post(msg(100, '👥 Users'));
const list = sent.find(s => s.chat_id === '100');
assert.match(list.text, /1 subscribed/); assert.match(list.text, /Amine/); assert.match(list.text, /Sami/);
assert.equal(list.reply_markup.inline_keyboard[0][0].callback_data, 'remove:200');
assert.ok(list.reply_markup.inline_keyboard.flat().some(b => b.callback_data === 'readd:300'));
await post(msg(400, '/start', 'Lina'));
sent.length = 0; await post(msg(100, '🆕 Requests'));
assert.equal(sent.filter(s => s.chat_id === '100').length, 1); assert.match(sent[0].text, /Lina/);

// /stop and remove
await post(msg(200, '/stop'));
assert.deepEqual((await (await subs('apikey')).json()).chat_ids, []);
await post(press(100, 'approve:400')); await post(press(100, 'remove:400'));
assert.deepEqual((await (await subs('apikey')).json()).chat_ids, []);
// a removed user asks to come back: admin gets Approve/Refuse; approving lets them in
sent.length = 0; await post(msg(400, '/start', 'Lina'));
assert.match(sent.find(s => s.chat_id === '100').text, /removed earlier/);
await post(press(100, 'approve:400'));
assert.deepEqual((await (await subs('apikey')).json()).chat_ids, ['400']);
// the admin can add back anyone from 👥 Users without them asking (here: stopped user 200)
await post(press(100, 'readd:200'));
assert.deepEqual((await (await subs('apikey')).json()).chat_ids.sort(), ['200', '400']);
assert.ok(sent.some(s => s.chat_id === '200' && /You're in/.test(s.text)));
await post(press(100, 'remove:200')); await post(press(100, 'remove:400'));
// only the admin can press Add
await post(press(300, 'readd:300')); assert.equal(await getUserStatus('300'), 'refused');

// HTML in names is escaped
sent.length = 0; await post(msg(500, '/start', '<b>x</b>'));
assert.ok(sent.find(s => s.chat_id === '100').text.includes('&lt;b&gt;x&lt;/b&gt;'));

// ---- search and "new jobs now" ----
const textTo = id => sent.filter(s => s.chat_id === id).map(s => s.text).join(' | ');
await post(msg(600, '/start', 'Rim')); await post(press(100, 'approve:600'));
assert.equal(sent.find(s => s.chat_id === '600' && /You're in/.test(s.text)).reply_markup.keyboard[0][0].text, '🔎 Search');
// button → list of searches (no typing option)
sent.length = 0; await post(msg(600, '🔎 Search', 'Rim'));
const listMsg = sent.find(s => s.chat_id === '600');
assert.match(listMsg.text, /Pick one/);
const allBtns = listMsg.reply_markup.inline_keyboard.flat();
assert.ok(allBtns.some(b => b.callback_data === 'q:pentest') && allBtns.some(b => b.callback_data === 'q:cloud'));
assert.ok(!allBtns.some(b => /type/i.test(b.text) || b.callback_data === 'q:_type'));
assert.ok(allBtns.every(b => Buffer.byteLength(b.callback_data) <= 64));
// a user typing words or "/search words" gets the list, never a search
sent.length = 0; await post(msg(600, 'pentest stage', 'Rim')); await post(msg(600, '/search solidity', 'Rim'));
assert.equal(dispatches.length, 0);
assert.match(textTo('600'), /Pick one/);
await post(press(600, 'q:_type')); assert.equal(dispatches.length, 0);
// picking from the list starts the search
sent.length = 0; await post(press(600, 'q:cloud'));
assert.equal(dispatches.length, 1);
assert.deepEqual(dispatches[0].inputs, { search: 'cloud|aws|azure|gcp|kubernetes', chat_id: '600', label: '☁️ Cloud / cloud security' });
assert.equal(dispatches[0].ref, 'main'); assert.ok(dispatches[0].url.endsWith('me/LookUP/actions/workflows/daily.yml/dispatches'));
assert.match(textTo('600'), /Searching every open job/);
// cooldown for normal users
sent.length = 0; await post(press(600, 'q:python'));
assert.equal(dispatches.length, 1); assert.match(textTo('600'), /One search every 3 minutes/);
// a plain message after a finished search is not a search
sent.length = 0; await post(msg(600, 'hello', 'Rim'));
assert.equal(dispatches.length, 1); assert.match(textTo('600'), /subscribed/);
// dangerous characters are stripped; too short refused
await post(msg(100, '/search a'));
assert.equal(dispatches.length, 1);
await post(msg(100, '/search sol"idity$(rm) <b>'));
assert.equal(dispatches.at(-1).inputs.search, 'sol idity (rm) b');
// admin has no cooldown and gets the New jobs now button
await post(msg(100, '/search soc')); assert.equal(dispatches.at(-1).inputs.search, 'soc');
sent.length = 0; await post(msg(100, '⚡ New jobs now'));
assert.deepEqual(dispatches.at(-1).inputs, {}); assert.match(textTo('100'), /Looking for new jobs now/);
// pending / non-approved users cannot search
const before = dispatches.length;
await post(msg(700, '/start', 'Zed')); await post(msg(700, '/search soc', 'Zed'));
assert.equal(dispatches.length, before);
// normal users cannot press New jobs now
await post(msg(600, '⚡ New jobs now', 'Rim')); assert.equal(dispatches.length, before);

console.log('✅ all bot tests passed');

// ---- picking a search from the list ----
store.delete('cool:600');
await post(press(600, 'q:soc'));
assert.deepEqual(dispatches.at(-1).inputs, { search: 'soc|siem|blue team|threat', chat_id: '600', label: '🛡️ SOC / blue team' });
const n = dispatches.length;
await post(press(600, 'q:cyber')); // cooldown
assert.equal(dispatches.length, n);
await post(press(700, 'q:cyber')); // pending user
assert.equal(dispatches.length, n);
await post(press(100, 'q:nope')); // unknown preset
assert.equal(dispatches.length, n);
await post(press(100, 'q:chain'));
assert.equal(dispatches.at(-1).inputs.label, '⛓️ Blockchain / Web3');
// typed words can't inject the OR separator
await post(msg(100, '/search a|b|cc'));
assert.equal(dispatches.at(-1).inputs.search, 'a b cc');
console.log('✅ list search tests passed');
