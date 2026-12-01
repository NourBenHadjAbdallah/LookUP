#!/usr/bin/env node
/**
 * Tunisia job alert — daily digest sent to Telegram. No AI, no paid API, no dependencies.
 *
 * 1. Reads new postings from Tanitjobs (its public sitemap: one request lists every open job)
 *    and Keejob (its public search pages).
 * 2. Keeps titles that match the categories in config.json, drops senior / off-topic titles.
 * 3. Opens only the matching postings to check: still open? years of experience? city? deadline?
 * 4. Scores them (category + internship/junior + your skills + location) and sends a Telegram message.
 * 5. Remembers what it has seen in state/seen.json so you only get new postings.
 *
 * Env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID   (required to send)
 *      DRY_RUN=1                              (print the message instead of sending)
 *
 * Polite by design: robots.txt rules are respected (Tanitjobs forbids crawling URLs that contain
 * "keyword", so its search is never used; the sitemap and job pages are allowed), requests run one
 * at a time with a pause, and only matching postings are opened.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'));
const STATE_FILE = join(HERE, 'state', 'seen.json');
const UA = 'Mozilla/5.0 (compatible; personal-job-alert/1.0; one daily run)';
const PAUSE_MS = 900;

// ---------- small helpers ----------

loadDotEnv();
const DRY = process.env.DRY_RUN === '1';
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Tunis' }).format(new Date()); // YYYY-MM-DD

function loadDotEnv() {
  const f = join(HERE, '.env');
  if (!existsSync(f)) return;
  for (const line of readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fold = s => ' ' + String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/['’`]/g, ' ').replace(/[^a-z0-9+#.]+/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const decodeEntities = s => String(s || '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const htmlToText = html => decodeEntities(String(html || '')
  .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<br\s*\/?>|<\/(p|li|div|h\d|tr)>/gi, '\n')
  .replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
// A pattern matches at the start of a word ("cyber" matches "cybersecurite");
// a trailing space in the pattern means whole word only ("soc " never matches "societe").
const has = (foldedText, pattern) => {
  const p = fold(pattern).trim();
  return foldedText.includes(' ' + p + (pattern.endsWith(' ') ? ' ' : ''));
};

async function get(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 25000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8' }, signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.text();
  } finally { clearTimeout(t); }
}

// ---------- state ----------

function loadState() {
  if (!existsSync(STATE_FILE)) return { tanitjobs: [], keejob: {}, sent: {} };
  const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  return { tanitjobs: s.tanitjobs || [], keejob: s.keejob || {}, sent: s.sent || {} };
}
const FIRST_RUN_DAYS = CONFIG.firstRunDays ?? 30;
const FIRST_RUN_MAX = CONFIG.firstRunMaxJobs ?? 40;

// One fingerprint per real job, whatever site or ID it comes with: the same posting is often on
// Tanitjobs and Keejob, and employers re-post the same job under a new ID.
function fingerprint(job) {
  const title = fold(job.title)
    .replace(/ h f | f h | h f x | m f /g, ' ')        // gender tags
    .replace(/ (cdi|cdd|sivp|civp|stage|pfe) /g, ' ')  // contract words differ between sites
    .replace(/\s+/g, ' ').trim().split(' ').slice(0, 8).join(' ');
  const company = fold(job.company).replace(/ (sarl|suarl|sa|tunisie|tunisia|group|groupe) /g, ' ').trim();
  return title + ' @ ' + (/anonyme|confidentiel/.test(company) ? '' : company);
}
function saveState(s) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 1) + '\n');
}
const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / 86400000);

// ---------- matching and scoring ----------

function classify(title) {
  const t = fold(title);
  if (CONFIG.excludeTitle.some(p => has(t, p))) return null;
  let best = null;
  for (const [name, cat] of Object.entries(CONFIG.categories)) {
    if (cat.title.some(p => has(t, p)) && (!best || cat.weight > best.weight)) best = { name, weight: cat.weight };
  }
  return best;
}

function yearsRequired(text) {
  const f = fold(text);
  const pats = [
    / (\d{1,2}) (?:a |-|a )?(?:\d{1,2} )?ans? (?:d )?(?:experience|exp) /,
    / experience (?:professionnelle )?(?:minimum |min )?(?:de |d au moins )?(\d{1,2}) ans? /,
    / (?:minimum|au moins) (\d{1,2}) ans? /,
    / (\d{1,2}) ? ?(?:years|yrs) (?:of )?(?:experience|exp) /,
  ];
  for (const re of pats) { const m = f.match(re); if (m) return Number(m[1]); }
  return null;
}

function score(job) {
  const t = fold(job.title);
  const body = fold(job.title + ' ' + (job.text || ''));
  const reasons = [];
  let s = job.category.weight;
  if (CONFIG.levelBonus.title.some(p => has(t, p)) || / (debutant|jeune diplome|stage pfe|stagiaire) /.test(body)) {
    s += CONFIG.levelBonus.points; reasons.push('internship/junior');
  }
  const skills = CONFIG.skills.list.filter(k => has(body, k + ' ')); // whole words: "java" must not match "javascript"
  if (skills.length) { s += Math.min(CONFIG.skills.max, skills.length * CONFIG.skills.pointsEach); reasons.push('skills: ' + skills.slice(0, 5).join(', ')); }
  const place = fold(job.location || '') + body.slice(0, 400);
  if (CONFIG.locations.bonus10.some(p => has(place, p))) { s += 10; reasons.push('near Sousse / remote'); }
  else if (CONFIG.locations.bonus5.some(p => has(place, p))) s += 5;
  if (job.years != null && job.years >= 2) { s -= 10; reasons.push(`asks ${job.years}y exp`); }
  else if (job.years === 1) reasons.push('asks 1y exp');
  return { score: Math.max(0, Math.min(100, s)), reasons };
}

// ---------- sources ----------

async function tanitjobs(state, report) {
  const xml = await get('https://www.tanitjobs.com/sitemap.xml');
  const entries = [...xml.matchAll(/<loc>(https:\/\/www\.tanitjobs\.com\/job\/(\d+)\/([^<]*))<\/loc>\s*<lastmod>([^<]*)<\/lastmod>/g)]
    .map(m => ({ url: decodeEntities(m[1]), id: m[2], slug: decodeURIComponent(m[3].replace(/\/$/, '')), lastmod: m[4] }));
  if (!entries.length) throw new Error('sitemap had no job entries');
  const seen = new Set(state.tanitjobs);
  const bootstrap = seen.size === 0;
  // First run: look at every job updated in the last FIRST_RUN_DAYS days, so the first message is a full
  // list of what is open now. Afterwards only IDs never seen before are checked.
  const fresh = entries.filter(e => !seen.has(e.id) && (!bootstrap || daysBetween(e.lastmod, today) <= FIRST_RUN_DAYS));
  report.tanitjobs = { listed: entries.length, new: bootstrap ? `${fresh.length} open (first run)` : fresh.length };
  const out = [];
  for (const e of fresh) {
    const titleGuess = e.slug.replace(/-/g, ' ');
    const category = classify(titleGuess);
    if (!category) continue;
    await sleep(PAUSE_MS);
    let html;
    try { html = await get(e.url); } catch (err) { report.errors.push(`Tanitjobs ${e.id}: ${err.message}`); continue; }
    const text = htmlToText(html);
    if (/Le poste a été pourvu|n'accepte plus de candidature/i.test(text)) continue;
    let ld = {};
    for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
      try { const j = JSON.parse(m[1]); if (j['@type'] === 'JobPosting') ld = j; } catch { /* ignore */ }
    }
    if (ld.validThrough && ld.validThrough.slice(0, 10) < today) continue;
    const title = (ld.title || titleGuess).replace(/\s*\|\s*[^|]*$/, '').trim();
    const cat2 = classify(title) || category;
    const a = text.search(/Description de l.emploi/i);
    const b = text.search(/Date d.expiration/i);
    const body = a >= 0 ? text.slice(a, b > a ? b : a + 6000) : text.slice(0, 6000);
    // Tanitjobs has a structured "Experience : 1 à 3 ans" field; its lower bound is what the employer accepts.
    const expField = (text.match(/Exp[ée]rience\s*:\s*([^\n]{0,40}?)\s*(?:Rémunération|Langue|Niveau|Type|Genre|\n|$)/i) || [])[1] || '';
    const fieldYears = !expField ? null : /d[ée]butant|moins d.un an|aucune|sans/i.test(expField) ? 0 : (expField.match(/\d+/) ? Number(expField.match(/\d+/)[0]) : null);
    out.push({
      source: 'Tanitjobs', key: 'tj:' + e.id, url: e.url, title, category: cat2,
      company: ld.hiringOrganization?.name || '',
      location: ld.jobLocation?.address?.addressLocality || (ld.title || '').split('|').pop().trim(),
      contract: String(ld.employmentType || '').replace(/FULL_TIME/g, 'full-time').replace(/INTERN/g, 'internship').replace(/TEMPORARY/g, 'temporary').replace(/,/g, ', ').toLowerCase(),
      validThrough: ld.validThrough ? ld.validThrough.slice(0, 10) : null,
      text: body, years: fieldYears != null ? fieldYears : yearsRequired(body),
    });
  }
  state.tanitjobs = entries.map(e => e.id); // keep only ids still listed, so the file stays small
  return out;
}

async function keejob(state, report) {
  const cards = new Map();
  for (const kw of CONFIG.keejobKeywords) {
    await sleep(PAUSE_MS);
    let html;
    try { html = await get('https://www.keejob.com/offres-emploi/?keywords=' + encodeURIComponent(kw)); }
    catch (err) { report.errors.push(`Keejob "${kw}": ${err.message}`); continue; }
    for (const art of html.split('<article').slice(1)) {
      const m = art.match(/href="(\/offres-emploi\/(\d+)\/[^"?]*)[^"]*"[^>]*>([^<]+)<\/a>/);
      if (!m || cards.has(m[2])) continue;
      const spans = [...art.matchAll(/<span[^>]*>\s*(?:<i[^>]*><\/i>)?\s*([^<]+?)\s*<\/span>/g)].map(x => decodeEntities(x[1]).trim()).filter(Boolean);
      const loc = (art.match(/fa-map-marker-alt[^>]*><\/i>\s*<span>\s*([^<]+)</) || [])[1];
      const date = (art.match(/fa-clock[^>]*><\/i>\s*<span>\s*([^<]+)</) || [])[1];
      // The company sits in the grey line right under the title; the first coloured tag is the industry.
      const company = decodeEntities(((art.match(/<p class="text-sm text-gray-600[^"]*">([\s\S]*?)<\/p>/) || [])[1] || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      const pay = spans.find(s => /TND|DT/.test(s)) || '';
      const contract = spans.filter(s => /CDI|CDD|SIVP|CIVP|Stage|PFE|Freelance|Indépendant/i.test(s)).join(', ');
      const desc = decodeEntities((art.match(/<p class="text-sm text-gray-700[^"]*">([\s\S]*?)<\/p>/) || [])[1] || '').replace(/\s+/g, ' ').trim();
      cards.set(m[2], { id: m[2], url: 'https://www.keejob.com' + m[1], title: decodeEntities(m[3]).trim(), company, location: (loc || '').replace(/\s+/g, ' ').trim(), date: (date || '').trim(), pay, contract, desc });
    }
  }
  const bootstrap = Object.keys(state.keejob).length === 0;
  const fresh = [...cards.values()].filter(c => !state.keejob[c.id]);
  report.keejob = { listed: cards.size, new: bootstrap ? `${fresh.length} (first run)` : fresh.length };
  const out = [];
  for (const c of fresh) {
    state.keejob[c.id] = today;
    const category = classify(c.title);
    if (!category) continue;
    await sleep(PAUSE_MS);
    let text = c.desc;
    try { text = htmlToText(await get(c.url)); } catch (err) { report.errors.push(`Keejob ${c.id}: ${err.message}`); }
    if (/offre (a )?expir|n'est plus disponible|n'accepte plus/i.test(text)) continue;
    const a = text.search(/Description|Missions|Profil/i);
    const body = a >= 0 ? text.slice(a, a + 6000) : text.slice(0, 6000);
    out.push({
      source: 'Keejob', key: 'kj:' + c.id, url: c.url, title: c.title, category, company: c.company,
      location: c.location, contract: [c.contract, c.pay].filter(Boolean).join(' · '), validThrough: null,
      text: body, years: yearsRequired(body),
    });
  }
  for (const [id, d] of Object.entries(state.keejob)) if (daysBetween(d, today) > 60) delete state.keejob[id];
  return out;
}

// ---------- message ----------

function stars(s) { return s >= 70 ? '⭐⭐⭐' : s >= 55 ? '⭐⭐' : '⭐'; }
function fmtDate(d) { return d ? d.slice(8, 10) + '/' + d.slice(5, 7) : ''; }

function buildMessages(jobs, closing, report) {
  const lines = []; // { text, keys } — keys = jobs carried by that piece of text
  const head = `🇹🇳 <b>Job alert · ${fmtDate(today)}/${today.slice(0, 4)}</b>\n` + (FIRST_RUN
    ? `👋 First run: here are the ${jobs.length} best matching jobs open right now. From tomorrow you'll only get new ones, never the same job twice.`
    : jobs.length ? `${jobs.length} new matching job${jobs.length > 1 ? 's' : ''} today` : 'No new matching jobs today.');
  for (const j of jobs) {
    const meta = [j.company, j.location, j.contract, j.validThrough ? 'closes ' + fmtDate(j.validThrough) : ''].filter(Boolean).map(esc).join(' · ');
    lines.push({ text: `${stars(j.score)} <b>${esc(j.title)}</b>\n${meta}\n<i>${esc(j.category.name)}${j.reasons.length ? ' · ' + esc(j.reasons.join(' · ')) : ''}</i>\n<a href="${esc(j.url)}">Open on ${j.source}</a>`, keys: [j.key] });
  }
  if (closing.length) {
    lines.push({ text: '⏰ <b>Closing soon</b> (sent before, still open)\n' + closing.map(c => `• <a href="${esc(c.url)}">${esc(c.title)}</a>, ${esc(c.company)}, closes ${fmtDate(c.validThrough)}`).join('\n'), keys: [] });
  }
  const src = [`Tanitjobs: ${report.tanitjobs ? report.tanitjobs.new + ' new' : 'failed'}`, `Keejob: ${report.keejob ? report.keejob.new + ' new' : 'failed'}`].join(' · ');
  const dup = (report.duplicatesSkipped ? ` ${report.duplicatesSkipped} duplicate(s) skipped.` : '') +
    (report.overLimit ? ` ${report.overLimit} lower-scored match(es) not shown (limit ${FIRST_RUN ? FIRST_RUN_MAX : CONFIG.maxJobsPerMessage}).` : '');
  lines.push({ text: `<i>Checked ${src}.${dup}${report.errors.length ? ' ' + report.errors.length + ' problem(s): ' + esc(report.errors.slice(0, 3).join('; ')) : ''}</i>`, keys: [] });

  const msgs = []; let cur = { text: head, keys: [] };
  for (const l of lines) {
    if ((cur.text + '\n\n' + l.text).length > 3800) { msgs.push(cur); cur = { text: l.text, keys: [...l.keys] }; }
    else { cur.text += '\n\n' + l.text; cur.keys.push(...l.keys); }
  }
  msgs.push(cur);
  return msgs;
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set (or use DRY_RUN=1).');
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error('Telegram: ' + j.description);
}

// ---------- main ----------

const state = loadState();
const FIRST_RUN = state.tanitjobs.length === 0 && Object.keys(state.keejob).length === 0 && Object.keys(state.sent).length === 0;
const report = { errors: [] };
let jobs = [];
for (const [name, fn] of [['Tanitjobs', tanitjobs], ['Keejob', keejob]]) {
  try { jobs = jobs.concat(await fn(state, report)); }
  catch (err) { report.errors.push(`${name}: ${err.message}`); }
}

if (process.env.DEBUG === '1') {
  for (const j of jobs) {
    const s = score(j);
    const why = j.years != null && j.years > CONFIG.maxYearsExperience ? `dropped: asks ${j.years}y` : s.score < CONFIG.minScore ? `dropped: score ${s.score}` : `kept: score ${s.score}`;
    console.error(`[debug] ${why} | ${j.source} | ${j.title.slice(0, 80)}`);
  }
}
jobs = jobs.filter(j => j.years == null || j.years <= CONFIG.maxYearsExperience)
  .map(j => ({ ...j, ...score(j) }))
  .filter(j => j.score >= CONFIG.minScore)
  .map(j => ({ ...j, fp: fingerprint(j) }))
  .sort((a, b) => b.score - a.score);

// Never send the same job twice: not the same link, and not the same job under a new ID or on the other site.
const sentKeys = new Set(Object.keys(state.sent));
const sentFps = new Set(Object.values(state.sent).map(s => s.fp).filter(Boolean));
const before = jobs.length;
jobs = jobs.filter(j => !sentKeys.has(j.key) && !sentFps.has(j.fp))
  .filter((j, i, all) => all.findIndex(o => o.fp === j.fp) === i); // same job on both sites today: keep the best copy
report.duplicatesSkipped = before - jobs.length;
const limit = FIRST_RUN ? FIRST_RUN_MAX : CONFIG.maxJobsPerMessage;
report.overLimit = Math.max(0, jobs.length - limit);
jobs = jobs.slice(0, limit);

const closing = Object.values(state.sent)
  .filter(s => s.validThrough && s.validThrough >= today && daysBetween(today, s.validThrough) <= CONFIG.closingSoonDays && !jobs.some(j => j.key === s.key));

for (const j of jobs) state.sent[j.key] = { key: j.key, fp: j.fp, title: j.title, company: j.company, url: j.url, validThrough: j.validThrough, sentOn: today };
for (const [k, s] of Object.entries(state.sent)) if (daysBetween(s.sentOn, today) > 120) delete state.sent[k];

const messages = buildMessages(jobs, closing, report);
const save = () => { if (process.env.NO_SAVE !== '1') saveState(state); };
if (DRY) {
  console.log(messages.map(m => m.text).join('\n\n────────\n\n'));
} else {
  for (let i = 0; i < messages.length; i++) {
    try {
      await sendTelegram(messages[i].text);
    } catch (err) {
      // Jobs in this and later messages were not delivered: forget them so tomorrow sends them,
      // but keep the ones already delivered so they are never repeated.
      // Also un-see them, or they would be skipped as "already seen" and never delivered.
      for (const m of messages.slice(i)) for (const k of m.keys) {
        delete state.sent[k];
        const [src, id] = k.split(':');
        if (src === 'tj') state.tanitjobs = state.tanitjobs.filter(x => x !== id);
        if (src === 'kj') delete state.keejob[id];
      }
      save();
      throw err;
    }
    await sleep(500);
  }
  console.log(`Sent ${messages.length} message(s) with ${jobs.length} job(s).`);
}
save();
if (report.errors.length) console.error('Problems:', report.errors.join(' | '));
