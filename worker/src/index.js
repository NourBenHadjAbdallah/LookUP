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
//   USERS           KV namespace binding

const BTN_USERS = '👥 Users';
const BTN_REQUESTS = '🆕 Requests';
const ADMIN_KEYBOARD = { keyboard: [[{ text: BTN_USERS }, { text: BTN_REQUESTS }]], resize_keyboard: true, is_persistent: true };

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

// ---------- messages from people ----------
async function onMessage(env, msg) {
  if (msg.chat?.type !== 'private') return; // ignore groups
  const id = String(msg.from.id);
  const text = (msg.text || '').trim();
  const isAdmin = id === String(env.ADMIN_CHAT_ID);

  if (isAdmin) {
    if (text === BTN_USERS || text === '/users') return showUsers(env);
    if (text === BTN_REQUESTS || text === '/requests') return showRequests(env);
    return say(env, id, '👋 Admin menu: use the buttons below.\n👥 <b>Users</b>: everyone who joined and their status.\n🆕 <b>Requests</b>: people waiting for your approval.', { reply_markup: ADMIN_KEYBOARD });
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
  if (u.status === 'approved') return say(env, id, '✅ You\'re subscribed. The job alert arrives every morning at 07:00 (Tunisia time). Send /stop to unsubscribe.');
  if (u.status === 'pending') return say(env, id, '⏳ Your request is still waiting for approval.');
  if (u.status === 'stopped') {
    u.status = 'pending'; u.name = name; await putUser(env, u);
    await say(env, env.ADMIN_CHAT_ID, `🔁 ${who(u)} wants the job alert again.`, { reply_markup: decisionButtons(id) });
    return say(env, id, '⏳ Request sent again. You\'ll get a message here once it\'s approved.');
  }
  // refused or removed: don't notify the admin again (no spam)
  return say(env, id, 'Sorry, this alert is private.');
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
  const buttons = approved.slice(0, 30).map(u => [{ text: `🚫 Remove ${u.name || u.username || u.id}`.slice(0, 60), callback_data: `remove:${u.id}` }]);
  return say(env, env.ADMIN_CHAT_ID, lines.join('\n'), buttons.length ? { reply_markup: { inline_keyboard: buttons } } : { reply_markup: ADMIN_KEYBOARD });
}

// ---------- button presses ----------
async function onCallback(env, cq) {
  const done = text => tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text });
  if (String(cq.from.id) !== String(env.ADMIN_CHAT_ID)) return done('Only the admin can do this.');
  const [action, id] = String(cq.data || '').split(':');
  const u = await getUser(env, id);
  if (!u) return done('User not found.');
  const edit = text => tg(env, 'editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text, parse_mode: 'HTML' });

  if (action === 'approve') {
    u.status = 'approved'; u.decided = today(); await putUser(env, u);
    await say(env, id, '✅ <b>You\'re in!</b> You\'ll get the LookUP job alert every morning at 07:00 (Tunisia time), with an Excel file. Send /stop anytime to unsubscribe.');
    await edit(`✅ Approved: ${who(u)}`);
    return done('Approved');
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
