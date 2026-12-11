// LookUP bot, always on (Cloudflare Worker).
// - Someone new presses Start → the admin gets a message with ✅ Approve / ❌ Refuse buttons.
// - Approved people get the daily job alert (digest.mjs on GitHub reads the list from /subscribers).
// - The admin has a "👥 Users" and "🆕 Requests" keyboard to see who joined and remove people.
//
// Settings (wrangler.toml [vars] + secrets):
//   BOT_TOKEN       secret  the Telegram bot token
//   ADMIN_CHAT_ID   secret  your own Telegram chat id (the only one who can approve)
//   WEBHOOK_SECRET  secret  random string; Telegram sends it back on every update
//   API_KEY         secret  random string; GitHub uses it to read the subscriber list
//   GH_TOKEN        secret  GitHub token allowed to start the workflow (Actions: read and write on the repo)
//   GH_REPO         var     owner/repo of the job alert, e.g. NourBenHadjAbdallah/LookUP
//   USERS           KV namespace binding
// - "🔎 Search" (everyone approved): runs the GitHub workflow now with the words; results go only to that person.
// - "⚡ New jobs now" (admin): runs the normal alert now instead of waiting for 07:00.

const BTN_USERS = '👥 Users';
const BTN_REQUESTS = '🆕 Requests';
const BTN_SEARCH = '🔎 Search';
const BTN_NOW = '⚡ New jobs now';
const ADMIN_KEYBOARD = { keyboard: [[{ text: BTN_SEARCH }, { text: BTN_NOW }], [{ text: BTN_USERS }, { text: BTN_REQUESTS }]], resize_keyboard: true, is_persistent: true };
const USER_KEYBOARD = { keyboard: [[{ text: BTN_SEARCH }]], resize_keyboard: true, is_persistent: true };
const SEARCH_COOLDOWN_S = 180; // one search per person every 3 minutes (each one is a full GitHub run)

// Starts the GitHub workflow (workflow_dispatch). Returns '' on success or a short error.
async function runWorkflow(env, inputs) {
  if (!env.GH_TOKEN || !env.GH_REPO) return 'search is not set up yet (GH_TOKEN / GH_REPO missing)';
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/actions/workflows/daily.yml/dispatches`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'lookup-job-bot', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
    body: JSON.stringify({ ref: 'main', inputs }),
  });
  if (r.status === 204) return '';
  const body = await r.text().catch(() => '');
  console.log('GitHub dispatch failed', r.status, body);
  if (r.status === 422) return 'the workflow on GitHub is not updated yet (push the latest LookUP changes)';
  if (r.status === 401 || r.status === 403) return 'the GitHub token is wrong, expired, or lacks "Actions: Read and write"';
  if (r.status === 404) return 'GitHub repo or workflow not found (check GH_REPO and the token\'s repository access)';
  return `GitHub said ${r.status}`;
}

// Searches to pick from (no typing). "a|b" = jobs with a OR b; words of 4 letters or less match whole words only.
const PRESETS = {
  cyber:    { label: '🔐 Cybersecurity',            q: 'cyber|securite|security' },
  pentest:  { label: '🕵️ Pentest / red team',       q: 'pentest|penetration|red team|ethical hack' },
  soc:      { label: '🛡️ SOC / blue team',          q: 'soc|siem|blue team|threat' },
  grc:      { label: '📋 GRC / ISO 27001',           q: 'grc|iso 27001|conformite|compliance' },
  chain:    { label: '⛓️ Blockchain / Web3',         q: 'blockchain|web3|crypto|defi|ethereum' },
  solidity: { label: '📜 Solidity / smart contracts', q: 'solidity|smart contract|evm' },
  web:      { label: '💻 Web development',           q: 'web|full stack|fullstack|frontend|backend' },
  react:    { label: '⚛️ React / Node.js',           q: 'react|node' },
  java:     { label: '☕ Java / Spring Boot',         q: 'java|spring' },
  python:   { label: '🐍 Python',                    q: 'python' },
  cloud:    { label: '☁️ Cloud / cloud security',  q: 'cloud|aws|azure|gcp|kubernetes' },
  network:  { label: '🌐 Network / systems',        q: 'reseau|network|systeme|system admin|devops' },
  support:  { label: '🛠️ IT support / helpdesk',     q: 'support|helpdesk|help desk|technicien' },
  intern:   { label: '🎓 Internships / PFE',         q: 'stage|stagiaire|pfe|intern' },
  remote:   { label: '🏠 Remote',                    q: 'remote|teletravail|full remote' },
};
const presetKeyboard = () => {
  const keys = Object.keys(PRESETS);
  const rows = [];
  for (let i = 0; i < keys.length; i += 2) rows.push(keys.slice(i, i + 2).map(k => ({ text: PRESETS[k].label, callback_data: `q:${k}` })));
  return { inline_keyboard: rows };
};

const cleanQuery = q => String(q || '').replace(/[<>"'`$\\|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

// query: what digest.mjs searches for; label: the name shown to the person.
async function startSearch(env, id, query, isAdmin, label = '') {
  const q = label ? query : cleanQuery(query);
  const kb = { reply_markup: isAdmin ? ADMIN_KEYBOARD : USER_KEYBOARD };
  if (q.replace(/[\s|]/g, '').length < 2) return say(env, id, 'Send at least 2 letters, for example <code>solidity</code> or <code>pentest stage</code>.', kb);
  if (!isAdmin && await env.USERS.get(`cool:${id}`)) return say(env, id, '⏳ One search every 3 minutes, please. Your last one is still running.', kb);
  const err = await runWorkflow(env, { search: q, chat_id: String(id), ...(label ? { label } : {}) });
  if (err) return say(env, id, `⚠️ Couldn't start the search: ${esc(err)}.`, kb);
  if (!isAdmin) await env.USERS.put(`cool:${id}`, '1', { expirationTtl: SEARCH_COOLDOWN_S });
  return say(env, id, `🔎 Searching every open job for <b>${esc(label || q)}</b>…\nResults arrive here in about 5 minutes, with an Excel file.`, kb);
}

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const today = () => new Date().toISOString().slice(0, 10);

function timingSafeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
  if (!j.ok) console.log(`Telegram ${method} failed: ${j.description}`);
  return j;
}
const say = (env, chat_id, text, extra = {}) => tg(env, 'sendMessage', { chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });

// ---------- storage: one KV key per user, status kept in metadata so a list needs no extra reads ----------
const key = id => `user:${id}`;
async function getUser(env, id) { return env.USERS.get(key(id), 'json'); }
async function putUser(env, u) { await env.USERS.put(key(u.id), JSON.stringify(u), { metadata: { status: u.status, name: u.name, username: u.username || '', joined: u.joined } }); }
async function listUsers(env) {
  const out = []; let cursor;
  do {
    const page = await env.USERS.list({ prefix: 'user:', cursor });
    for (const k of page.keys) out.push({ id: k.name.slice(5), ...(k.metadata || {}) });
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

const who = u => `<b>${esc(u.name || 'No name')}</b>${u.username ? ' (@' + esc(u.username) + ')' : ''} · id <code>${esc(u.id)}</code>`;
const decisionButtons = id => ({ inline_keyboard: [[{ text: '✅ Approve', callback_data: `approve:${id}` }, { text: '❌ Refuse', callback_data: `refuse:${id}` }]] });

// Search: the 🔎 button shows the list; people pick, they never type search words.
// Only the admin can still type "/search words". Returns null if the message is not about search.
async function searchStep(env, id, text, isAdmin) {
  if (isAdmin && /^\/search(@\w+)?\s+\S/i.test(text)) return startSearch(env, id, text.replace(/^\/search(@\w+)?\s+/i, ''), isAdmin);
  if (text === BTN_SEARCH || /^\/search\b/i.test(text)) {
    return say(env, id, '🔎 <b>What are you looking for?</b> Pick one:\n<i>I check every job open now on all the sites: Tunisia, remote, and Jobright (US).</i>', { reply_markup: presetKeyboard() });
  }
  return null;
}

// ---------- messages from people ----------
async function onMessage(env, msg) {
  if (msg.chat?.type !== 'private') return; // ignore groups
  const id = String(msg.from.id);
  const text = (msg.text || '').trim();
  const isAdmin = id === String(env.ADMIN_CHAT_ID);

  if (isAdmin) {
    if (text === BTN_USERS || text === '/users') return showUsers(env);
    if (text === BTN_REQUESTS || text === '/requests') return showRequests(env);
    if (text === BTN_NOW || text === '/now') {
      const err = await runWorkflow(env, {});
      return say(env, id, err ? `⚠️ Couldn't start it: ${esc(err)}.` : '⚡ Looking for new jobs now…\nThey arrive in about 5 minutes, to you and every approved user, like the 07:00 alert (only jobs not sent before).', { reply_markup: ADMIN_KEYBOARD });
    }
    const s = await searchStep(env, id, text, true);
    if (s) return s;
    return say(env, id, '👋 Admin menu: use the buttons below.\n🔎 <b>Search</b>: pick a job type, get every open job for it right now.\n⚡ <b>New jobs now</b>: the daily alert, without waiting for 07:00.\n👥 <b>Users</b>: everyone who joined and their status.\n🆕 <b>Requests</b>: people waiting for your approval.', { reply_markup: ADMIN_KEYBOARD });
  }

  const name = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ');
  let u = await getUser(env, id);

  if (text === '/stop') {
    if (u && u.status === 'approved') {
      u.status = 'stopped'; u.decided = today(); await putUser(env, u);
      await say(env, env.ADMIN_CHAT_ID, `👋 ${who(u)} stopped the job alert.`);
    }
    return say(env, id, '🔕 You won\'t get the job alert any more. Send /start to ask again.');
  }

  if (!u) {
    u = { id, name, username: msg.from.username || '', status: 'pending', joined: today() };
    await putUser(env, u);
    await say(env, env.ADMIN_CHAT_ID, `🆕 <b>New user</b> wants the job alert:\n${who(u)}`, { reply_markup: decisionButtons(id) });
    return say(env, id, '👋 Welcome to <b>LookUP</b>, a daily alert with new cybersecurity, Web3, web dev, network and IT support jobs in Tunisia and remote.\n\n⏳ Your request was sent. You\'ll get a message here once it\'s approved.');
  }
  if (u.status === 'approved') {
    const s = await searchStep(env, id, text, false);
    if (s) return s;
    return say(env, id, '✅ You\'re subscribed. The job alert arrives every morning at 07:00 (Tunisia time).\n🔎 Press <b>Search</b> to look for jobs right now. Send /stop to unsubscribe.', { reply_markup: USER_KEYBOARD });
  }
  if (u.status === 'pending') return say(env, id, '⏳ Your request is still waiting for approval.');
  if (u.status === 'stopped') {
    u.status = 'pending'; u.name = name; await putUser(env, u);
    await say(env, env.ADMIN_CHAT_ID, `🔁 ${who(u)} wants the job alert again.`, { reply_markup: decisionButtons(id) });
    return say(env, id, '⏳ Request sent again. You\'ll get a message here once it\'s approved.');
  }
  // Refused or removed: they may ask again, and the admin decides. At most one request a day reaches the admin (no spam).
  if (await env.USERS.get(`asked:${id}`)) return say(env, id, '⏳ Your request was already sent. You\'ll get a message here if it\'s accepted.');
  await env.USERS.put(`asked:${id}`, '1', { expirationTtl: 86400 });
  const was = u.status === 'removed' ? 'removed earlier' : 'refused earlier';
  await say(env, env.ADMIN_CHAT_ID, `🔁 ${who(u)} (${was}) asks to join the job alert again.`, { reply_markup: decisionButtons(id) });
  return say(env, id, '⏳ Your request was sent. You\'ll get a message here if it\'s accepted.');
}

async function showRequests(env) {
  const pending = (await listUsers(env)).filter(u => u.status === 'pending');
  if (!pending.length) return say(env, env.ADMIN_CHAT_ID, '🆕 No one is waiting for approval.', { reply_markup: ADMIN_KEYBOARD });
  for (const u of pending.slice(0, 20)) await say(env, env.ADMIN_CHAT_ID, `🆕 ${who(u)}\njoined ${esc(u.joined)}`, { reply_markup: decisionButtons(u.id) });
  if (pending.length > 20) await say(env, env.ADMIN_CHAT_ID, `…and ${pending.length - 20} more. Approve these first, then press 🆕 Requests again.`);
}

async function showUsers(env) {
  const users = await listUsers(env);
  if (!users.length) return say(env, env.ADMIN_CHAT_ID, '👥 No one has joined yet. Share your bot link: t.me/<your bot username>', { reply_markup: ADMIN_KEYBOARD });
  const by = s => users.filter(u => u.status === s);
  const approved = by('approved');
  const lines = [`👥 <b>Users</b>: ${approved.length} subscribed · ${by('pending').length} waiting · ${by('stopped').length} stopped · ${by('refused').length + by('removed').length} refused/removed`];
  const label = { approved: '✅', pending: '⏳', stopped: '🔕', refused: '❌', removed: '🚫' };
  for (const u of users.sort((a, b) => String(b.joined).localeCompare(String(a.joined))).slice(0, 50)) lines.push(`${label[u.status] || '•'} ${who(u)} · ${esc(u.joined)}`);
  if (users.length > 50) lines.push(`…and ${users.length - 50} more.`);
  // One button per person: remove the subscribed ones, add back anyone else (removed, refused, stopped or waiting).
  const nameOf = u => u.name || u.username || u.id;
  const buttons = [
    ...approved.map(u => [{ text: `🚫 Remove ${nameOf(u)}`.slice(0, 60), callback_data: `remove:${u.id}` }]),
    ...users.filter(u => u.status !== 'approved').map(u => [{ text: `✅ Add ${nameOf(u)}`.slice(0, 60), callback_data: `readd:${u.id}` }]),
  ].slice(0, 60);
  return say(env, env.ADMIN_CHAT_ID, lines.join('\n'), buttons.length ? { reply_markup: { inline_keyboard: buttons } } : { reply_markup: ADMIN_KEYBOARD });
}

// ---------- button presses ----------
async function onCallback(env, cq) {
  const done = text => tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text });
  const isAdmin = String(cq.from.id) === String(env.ADMIN_CHAT_ID);

  // Search list: allowed for the admin and approved users.
  if (String(cq.data || '').startsWith('q:')) {
    const me = String(cq.from.id);
    if (!isAdmin && (await getUser(env, me))?.status !== 'approved') return done('Only approved users can search.');
    const k = String(cq.data).slice(2);
    const p = PRESETS[k];
    if (!p) return done('Unknown search');
    await startSearch(env, me, p.q, isAdmin, p.label);
    return done(p.label);
  }

  if (!isAdmin) return done('Only the admin can do this.');
  const [action, id] = String(cq.data || '').split(':');
  const u = await getUser(env, id);
  if (!u) return done('User not found.');
  const edit = text => tg(env, 'editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text, parse_mode: 'HTML' });

  if (action === 'approve' || action === 'readd') {
    if (u.status === 'approved') return done('Already subscribed');
    u.status = 'approved'; u.decided = today(); await putUser(env, u);
    await env.USERS.delete(`asked:${id}`);
    await say(env, id, '✅ <b>You\'re in!</b> You\'ll get the LookUP job alert every morning at 07:00 (Tunisia time), with an Excel file.\n🔎 Press <b>Search</b> anytime to look for jobs right now. Send /stop to unsubscribe.', { reply_markup: USER_KEYBOARD });
    if (action === 'approve') await edit(`✅ Approved: ${who(u)}`);
    else await say(env, env.ADMIN_CHAT_ID, `✅ Added back: ${who(u)}`);
    return done(action === 'approve' ? 'Approved' : 'Added back');
  }
  if (action === 'refuse') {
    u.status = 'refused'; u.decided = today(); await putUser(env, u);
    await say(env, id, 'Sorry, your request for this alert was not accepted.');
    await edit(`❌ Refused: ${who(u)}`);
    return done('Refused');
  }
  if (action === 'remove') {
    u.status = 'removed'; u.decided = today(); await putUser(env, u);
    await say(env, id, 'You were removed from the LookUP job alert.');
    await say(env, env.ADMIN_CHAT_ID, `🚫 Removed: ${who(u)}`);
    return done('Removed');
  }
  return done('Unknown action');
}

// ---------- HTTP ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/telegram' && request.method === 'POST') {
      if (!timingSafeEqual(request.headers.get('X-Telegram-Bot-Api-Secret-Token'), env.WEBHOOK_SECRET)) return new Response('forbidden', { status: 403 });
      const update = await request.json().catch(() => null);
      try {
        if (update?.message) await onMessage(env, update.message);
        else if (update?.callback_query) await onCallback(env, update.callback_query);
      } catch (err) { console.log('update failed:', err.stack || err.message); }
      return new Response('ok'); // always 200, or Telegram retries the same update
    }

    // Read by digest.mjs on GitHub: the chat ids that should get the daily alert.
    if (url.pathname === '/subscribers' && request.method === 'GET') {
      const auth = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      if (!timingSafeEqual(auth, env.API_KEY)) return new Response('forbidden', { status: 403 });
      const ids = (await listUsers(env)).filter(u => u.status === 'approved').map(u => u.id);
      return Response.json({ chat_ids: ids });
    }

    return new Response('LookUP bot is running.');
  },
};
