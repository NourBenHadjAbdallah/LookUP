#!/usr/bin/env node
/**
 * Tunisia job alert — daily digest sent to Telegram, with an Excel file. No AI, no paid API.
 *
 * 1. Reads new postings from Tanitjobs (its public sitemap: one request lists every open job),
 *    Keejob (public search pages), TunisieTravail (RSS feed) and the remote-only boards Remotive,
 *    RemoteOK, Himalayas and Jobicy (their official public APIs).
 *    Rule: a job outside Tunisia is kept only if it is remote AND open to someone living in Tunisia.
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

// ---------- on-demand search (from the Telegram bot) ----------
// SEARCH="words" REPLY_CHAT=<chat id>: looks at every job open now (not only new ones), keeps those
// containing the words, sends them only to that chat, and saves nothing (the daily alert is untouched).
// "a b" = a AND b; "a b|c" = (a AND b) OR c. Words of 4 letters or less match whole words only ("soc" ≠ "societe", "siem" ≠ "siemens").
const SEARCH = String(process.env.SEARCH || '').replace(/[<>]/g, ' ').trim().slice(0, 120);
const SEARCH_GROUPS = SEARCH ? SEARCH.split('|')
  .map(g => fold(g).trim().split(' ').filter(w => w.length >= 2).map(w => w.length <= 4 ? w + ' ' : w))
  .filter(g => g.length) : [];
const SEARCH_LABEL = SEARCH.split('|').map(s => s.trim()).filter(Boolean).join(' or ');
if (SEARCH) {
  if (!SEARCH_GROUPS.length) { console.error('Search words are too short.'); process.exit(1); }
  process.env.NO_SAVE = '1';
  if (process.env.REPLY_CHAT) process.env.TELEGRAM_CHAT_ID = process.env.REPLY_CHAT;
  // An extra job type made of the search words, so sources that only open matching titles also open these.
  CONFIG.categories = { 'Search results': { weight: 99, title: [...new Set(SEARCH_GROUPS.flat())] }, ...CONFIG.categories };
}
const placeRank = j => j.inTunisia ? 0 : j.anyCountry ? 2 : 1;
const isoDate = j => /^\d{4}-\d{2}-\d{2}/.test(String(j.date || '')) ? String(j.date).slice(0, 10) : '';
const searchOrder = (a, b) => placeRank(a) - placeRank(b) || isoDate(b).localeCompare(isoDate(a));
const matchesSearch = j => {
  const t = fold([j.title, j.company, j.location, j.text].join(' ')) + ' ';
  return SEARCH_GROUPS.some(g => g.every(w => has(t, w)));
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
  if (!existsSync(STATE_FILE)) return { tanitjobs: [], keejob: {}, other: {}, sent: {} };
  const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  return { tanitjobs: s.tanitjobs || [], keejob: s.keejob || {}, other: s.other || {}, sent: s.sent || {} };
}
const FIRST_RUN_DAYS = CONFIG.firstRunDays ?? 30;
const FIRST_RUN_MAX = CONFIG.firstRunMaxJobs ?? 40;

// One fingerprint per real job, whatever site or ID it comes with: the same posting is often on
// Tanitjobs and Keejob, and employers re-post the same job under a new ID.
function fingerprint(job) {
  // Drop gender tags, contract words and small words, which vary between copies of the same job
  // ("CDI ou CIVP" vs "CDI / CIVP"), then compare the first 6 meaningful words.
  const NOISE = new Set(['h', 'f', 'x', 'm', 'cdi', 'cdd', 'sivp', 'civp', 'stage', 'pfe', 'ou', 'et', 'de', 'des', 'du', 'la', 'le', 'les',
    'en', 'a', 'au', 'aux', 'pour', 'avec', 'sur', 'd', 'l', 'un', 'une', 'and', 'or', 'the', 'of', 'for', 'with', 'in', 'ne', 'se', 'e']);
  // Also drop reference codes ("IT-03", "(PFE 04)", "réf DEVSC03") and a subtitle after a long dash,
  // so the same PFE subject listed on two sites matches.
  const mainTitle = String(job.title || '').split(/\s[—–]\s|\s\|\s/)[0];
  const title = fold(mainTitle).trim().split(' ')
    .filter(w => w && !NOISE.has(w) && !/^\d+$/.test(w) && !/^[a-z]{1,3}\d{1,4}$/.test(w) && !/^(it|ref|pfe|n)$/.test(w))
    .slice(0, 6).join(' ');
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
  if (!SEARCH && CONFIG.excludeTitle.some(p => has(t, p))) return null; // a search shows every level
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
    / (\d{1,2}) ?\+ ?(?:years|yrs|ans) /,                       // "3+ years", "5+ ans"
    / (?:at least|minimum of|minimum) (\d{1,2}) (?:years|yrs) /,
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

// ---------- location rules: in Tunisia, or remote and open to someone in Tunisia ----------

const TN_PLACES = ['tunisie', 'tunisia', 'tunis', 'ariana', 'ben arous', 'manouba', 'nabeul', 'hammamet', 'zaghouan', 'bizerte', 'beja',
  'jendouba', 'kef', 'siliana', 'sousse', 'monastir', 'mahdia', 'sfax', 'kairouan', 'kasserine', 'sidi bouzid', 'gabes', 'medenine',
  'djerba', 'tataouine', 'gafsa', 'tozeur', 'kebili', 'lac', 'charguia', 'el ghazala', 'ghazala', 'la marsa', 'marsa', 'carthage',
  'la soukra', 'soukra', 'aouina', 'ennasr', 'menzah', 'manar', 'montplaisir', 'centre urbain nord', 'megrine', 'rades', 'mourouj',
  'fouchana', 'ksar hellal', 'moknine', 'msaken', 'kalaa', 'enfidha', 'grombalia', 'korba', 'kelibia', 'sahline', 'khzema', 'sahloul',
  'hammam sousse', 'zarzis', 'bab bhar', 'lafayette', 'mutuelleville', 'belvedere', 'el aouina', 'technopole', 'mornag', 'le kram', 'kram'];
// Remote WORK, not remote support: "support a distance" (helping customers remotely) must not count.
const REMOTE_WORDS = ['teletravail', 'remote', 'full remote', '100 remote', 'telecommute', 'work from home', 'distanciel'];
const REMOTE_IN_TEXT = ['teletravail', 'full remote', '100 remote', 'fully remote', 'remote position', 'remote role', 'travail a distance', 'poste a distance', 'en distanciel', 'work from home', '100 teletravail'];
const GEO_OK = ['worldwide', 'anywhere', 'global', 'international', 'emea', 'africa', 'afrique', 'mena', 'middle east', 'north africa',
  'tunisia', 'tunisie', 'maghreb', 'utc+1', 'utc 1', 'cet', 'all countries', 'any location', 'everywhere'];

const isTunisian = loc => TN_PLACES.some(p => has(fold(loc), p));
// Remote if the title/location says so, or the description clearly says the WORK is remote.
const isRemote = (titleAndPlace, text = '') => REMOTE_WORDS.some(w => has(fold(titleAndPlace), w)) || REMOTE_IN_TEXT.some(w => has(fold(text), w));

// For remote boards: is the job open to a candidate living in Tunisia?
function remoteOpenToTunisia(geo) {
  const g = fold(geo).trim();
  if (!g || /^(remote|anywhere|worldwide)$/.test(g)) return { ok: true, note: g ? '' : 'location not specified' };
  if (GEO_OK.some(w => has(' ' + g + ' ', w))) return { ok: true, note: '' };
  return { ok: false, note: geo }; // e.g. "USA only", "Europe", "UK", "Germany"
}

// ---------- extra sources: Tunisian board + remote-only boards (official public feeds / APIs) ----------

const seenOther = (state, key) => !!state.other[key];
const markOther = (state, key) => { state.other[key] = today; };

async function tunisieTravail(state, report) {
  const xml = await get('https://www.tunisietravail.net/feed/');
  const items = xml.split('<item>').slice(1);
  let fresh = 0; const out = [];
  for (const it of items) {
    const link = decodeEntities((it.match(/<link>([^<]+)<\/link>/) || [])[1] || '').trim();
    const id = (link.match(/-(\d+)\/?$/) || [])[1] || link;
    const key = 'tt:' + id;
    if (!link || seenOther(state, key)) continue;
    markOther(state, key); fresh++;
    const rawTitle = decodeEntities((it.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '').trim();
    const m = rawTitle.match(/^(.*?)\s+(?:recrute|is hiring|cherche|recherche)\s+(.*)$/i);
    const company = m ? m[1].trim() : '';
    const title = m ? m[2].trim() : rawTitle;
    const category = classify(title);
    if (!category) continue;
    const cats = [...it.matchAll(/<category><!\[CDATA\[([^\]]*)\]\]><\/category>/g)].map(x => x[1]);
    const text = htmlToText(((it.match(/<content:encoded><!\[CDATA\[([\s\S]*?)\]\]><\/content:encoded>/) || [])[1]) || ((it.match(/<description><!\[CDATA\[([\s\S]*?)\]\]>/) || [])[1]) || '');
    const places = cats.filter(c => !/offres d|pays|^[A-Z][a-z]+ \/|consult|technicien|ingenieur/i.test(c));
    const location = places.filter(c => c.length < 30).slice(-3).join(', ');
    out.push({ source: 'TunisieTravail', key, url: link, title, category, company, location,
      remote: isRemote(title + ' ' + location, text.slice(0, 1500)), contract: '', validThrough: null, text: text.slice(0, 6000), years: yearsRequired(text),
      inTunisia: cats.some(c => /^tunisie$/i.test(c)) || isTunisian(location) });
  }
  report.tunisietravail = { listed: items.length, new: fresh };
  return out;
}

// ---------- PFEbooks and Hi-Talents: Tunisian PFE / internship sites (sitemaps + JobPosting data) ----------

function jobPostingFrom(html) {
  for (const m of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      const j = JSON.parse(m[1]);
      const all = [].concat(j).flatMap(x => x && x['@graph'] ? x['@graph'] : [x]);
      const jp = all.find(x => x && x['@type'] === 'JobPosting');
      if (jp) return jp;
    } catch { /* ignore */ }
  }
  return null;
}

// Job type from the title, or, when the title is a project name, from the start of the description.
// The description only counts when it names the field at least twice (two different words),
// so a business project that mentions "site web" once is not mistaken for a web job.
function classifyWithDescription(title, desc, useDescription) {
  const byTitle = classify(title);
  if (byTitle || !useDescription || (!SEARCH && CONFIG.excludeTitle.some(p => has(fold(title), p)))) return byTitle;
  const d = fold(String(desc || '').slice(0, 900));
  let best = null;
  for (const [name, cat] of Object.entries(CONFIG.categories)) {
    const hits = cat.title.filter(p => has(d, p)).length;
    if (hits >= 2 && (!best || hits > best.hits)) best = { name, weight: cat.weight, hits };
  }
  return best && { name: best.name, weight: best.weight };
}

async function sitemapSource({ name, prefix, sitemaps, urlFilter, slugClassify, useDescription = false, maxPages }, state, report) {
  const entries = [];
  for (const sm of sitemaps) {
    await sleep(PAUSE_MS);
    let xml;
    try { xml = await get(sm); } catch (e) { report.errors.push(`${name} sitemap: ${e.message}`); continue; }
    for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>\s*(?:<lastmod>([^<]*)<\/lastmod>)?/g)) {
      const url = decodeEntities(m[1]).trim();
      if (urlFilter(url)) entries.push({ url, lastmod: (m[2] || today).slice(0, 10) });
    }
  }
  if (!entries.length) throw new Error('no job entries in sitemap');
  const firstTime = !Object.keys(state.other).some(k => k.startsWith(prefix + ':'));
  const days = firstTime ? Math.min(FIRST_RUN_DAYS, CONFIG.firstRunDaysBigSites ?? 7) : 45;
  let fresh = entries.filter(e => !seenOther(state, prefix + ':' + e.url) && daysBetween(e.lastmod, today) <= days)
    .sort((a, b) => b.lastmod.localeCompare(a.lastmod));
  const out = []; let opened = 0;
  for (const e of fresh) {
    const key = prefix + ':' + e.url;
    if (slugClassify) {
      const guess = decodeURIComponent(e.url.replace(/\/$/, '').split('/').pop()).replace(/-/g, ' ');
      if (!classify(guess)) { markOther(state, key); continue; } // not our field: no need to open it
    }
    if (opened >= maxPages) break; // the rest stays unseen and is checked on the next run
    opened++;
    await sleep(PAUSE_MS);
    let html;
    try { html = await get(e.url); } catch (err) { report.errors.push(`${name}: ${err.message}`); continue; }
    markOther(state, key);
    const jp = jobPostingFrom(html);
    if (!jp) continue;
    if (jp.validThrough && String(jp.validThrough).slice(0, 10) < today) continue;
    const desc = htmlToText(decodeEntities(jp.description || ''));
    const title = decodeEntities(jp.title || '').trim();
    const category = classifyWithDescription(title, desc, useDescription);
    if (!category) continue;
    const addr = [].concat(jp.jobLocation || [])[0]?.address || {};
    const country = String(addr.addressCountry?.name || addr.addressCountry || '').trim();
    const place = [addr.addressLocality, addr.addressRegion].filter(Boolean).join(', ') || (/^(tn|tunisie|tunisia)$/i.test(country) ? 'Tunisia' : country);
    const remote = /TELECOMMUTE/i.test(jp.jobLocationType || '') || isRemote(title + ' ' + place, desc.slice(0, 1500));
    const fieldYears = jp.experienceRequirements?.monthsOfExperience != null ? Math.floor(jp.experienceRequirements.monthsOfExperience / 12) : null;
    out.push({
      source: name, key, url: e.url, title, category,
      company: decodeEntities(jp.hiringOrganization?.name || ''), location: place,
      contract: [].concat(jp.employmentType || []).join(', ').replace(/INTERN/g, 'internship').replace(/FULL_TIME/g, 'full-time').replace(/PART_TIME/g, 'part-time').toLowerCase(),
      validThrough: jp.validThrough ? String(jp.validThrough).slice(0, 10) : null,
      text: desc.slice(0, 6000), years: fieldYears != null ? fieldYears : yearsRequired(desc),
      remote, inTunisia: /^(tn|tunisie|tunisia)$/i.test(country) || isTunisian(place),
    });
  }
  report[prefix] = { listed: entries.length, new: fresh.length, opened };
  return out;
}

const pfebooks = (state, report) => sitemapSource({
  name: 'PFEbooks', prefix: 'pb',
  sitemaps: ['https://pfebooks.com/job_listing-sitemap.xml', 'https://pfebooks.com/job_listing-sitemap2.xml', 'https://pfebooks.com/job_listing-sitemap3.xml'],
  urlFilter: u => /pfebooks\.com\/stages\/[^/]+\/?$/.test(u),
  slugClassify: true, // its URLs are "title-company-city", so non-matching subjects are never opened
  maxPages: CONFIG.maxPagesPerSite ?? 80,
}, state, report);

const hiTalents = (state, report) => sitemapSource({
  name: 'Hi-Talents', prefix: 'ht',
  sitemaps: ['https://hi-talents.com/sitemap.xml'],
  urlFilter: u => /hi-talents\.com\/internships\/(?!categories)[^/]+$/.test(u),
  slugClassify: false, useDescription: true, // titles are often project names, so the description can decide
  maxPages: CONFIG.maxPagesPerSite ?? 80,
}, state, report);

// Remote boards: only remote by definition; each job must still be open to someone in Tunisia.
function remoteJob(source, id, { url, title, company, geo, text, date, level }) {
  const category = classify(title);
  if (!category) return null;
  if (!SEARCH && level && /senior|lead|principal|staff|manager|director|executive|head/i.test(level)) return null;
  const g = remoteOpenToTunisia(geo);
  if (!g.ok) return null;
  const junior = level && /entry|junior|intern|graduate|trainee/i.test(level);
  return { source, key: source.toLowerCase() + ':' + id, url, title: junior && !/junior|intern|entry/i.test(title) ? title + ' (entry level)' : title,
    category, company, location: 'Remote' + (geo ? ' · ' + geo : '') + (g.note && !geo ? ' · location not specified' : ''),
    remote: true, inTunisia: false, contract: '', validThrough: null, text: htmlToText(text).slice(0, 6000), years: yearsRequired(htmlToText(text)), date };
}

async function remoteBoards(state, report) {
  const out = []; const counts = {};
  const add = j => { if (!j || seenOther(state, j.key)) return; markOther(state, j.key); counts[j.source] = (counts[j.source] || 0) + 1; out.push(j); };
  const tryJson = async (name, url) => { try { await sleep(PAUSE_MS); return JSON.parse(await get(url)); } catch (e) { report.errors.push(`${name}: ${e.message}`); return null; } };

  for (const cat of ['software-dev', 'devops']) {
    const r = await tryJson('Remotive', `https://remotive.com/api/remote-jobs?category=${cat}&limit=100`);
    for (const j of r?.jobs || []) add(remoteJob('Remotive', j.id, { url: j.url, title: j.title, company: j.company_name, geo: j.candidate_required_location, text: j.description, date: j.publication_date }));
  }
  const ro = await tryJson('RemoteOK', 'https://remoteok.com/api');
  for (const j of (ro || []).slice(1)) add(remoteJob('RemoteOK', j.id, { url: j.url, title: j.position, company: j.company, geo: j.location, text: j.description, date: j.date }));
  for (let offset = 0; offset < 200; offset += 20) {
    const hi = await tryJson('Himalayas', `https://himalayas.app/jobs/api?limit=20&offset=${offset}`);
    if (!hi?.jobs?.length) break;
    for (const j of hi.jobs) add(remoteJob('Himalayas', j.guid || j.applicationLink, { url: j.applicationLink || j.guid, title: j.title, company: j.companyName,
    geo: (j.locationRestrictions || []).length > 12 ? (j.locationRestrictions.some(c => /tunisia/i.test(c)) ? 'many countries incl. Tunisia' : (j.locationRestrictions || []).join(', ')) : (j.locationRestrictions || []).join(', '), text: j.description || j.excerpt, date: j.pubDate, level: [].concat(j.seniority || []).join(' ') }));
  }
  for (const ind of ['dev', 'engineering', 'technical-support', 'data-science']) {
    const jc = await tryJson('Jobicy', `https://jobicy.com/api/v2/remote-jobs?count=50&industry=${ind}`);
    for (const j of jc?.jobs || []) add(remoteJob('Jobicy', j.id, { url: j.url, title: j.jobTitle, company: j.companyName, geo: j.jobGeo, text: j.jobDescription || j.jobExcerpt, date: j.pubDate, level: j.jobLevel }));
  }
  report.remote = counts;
  return out;
}

// ---------- jobright.ai: US jobs (any country is fine for this source) ----------
// Reads only jobright's public listing pages (allowed by its robots.txt); never /api/ or logged-in pages.
// Each page shows its 16-20 newest jobs; the job data is embedded in the page (__NEXT_DATA__).
async function jobright(state, report) {
  const cfg = CONFIG.jobright || {};
  if (cfg.enabled === false) return [];
  const out = []; let pagesOk = 0;
  for (const path of cfg.pages || []) {
    let list;
    try {
      await sleep(PAUSE_MS);
      const html = await get('https://jobright.ai' + path);
      const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      if (!m) throw new Error('no job data on page');
      const pp = JSON.parse(m[1]).props?.pageProps || {};
      list = pp.jobList || pp.defaultData || [];
      pagesOk++;
    } catch (e) { report.errors.push(`Jobright ${path}: ${e.message}`); continue; }
    for (const x of list) {
      const j = x.jobResult || {}, c = x.companyResult || {};
      if (!j.jobId || !j.jobTitle) continue;
      const key = 'jobright:' + j.jobId;
      if (seenOther(state, key)) continue;
      markOther(state, key);
      if (!SEARCH && /senior|lead|staff|principal|director|executive|manager/i.test(j.jobSeniority || '')) continue;
      const category = classify(j.jobTitle);
      if (!category) continue;
      const level = j.jobSeniority || '';
      const junior = /intern|entry|new grad/i.test(level);
      const remote = /remote/i.test(j.workModel || '') || j.isRemote === true;
      const hidden = String(j.isHiddenJob) === '1' || j.isHiddenJob === true || (j.recommendationTags || []).some(t => /hidden/i.test(t));
      const text = [j.jobSummary, ...(j.coreResponsibilities || []), ...(j.requirements || [])].filter(v => typeof v === 'string').join(' ');
      out.push({
        source: 'Jobright', key, url: (j.url || `https://jobright.ai/jobs/info/${j.jobId}`).replace(/\?utm_source=\d+$/, ''),
        title: junior && !/intern|junior|entry|stagiaire/i.test(j.jobTitle) ? `${j.jobTitle} (${/intern/i.test(level) ? 'internship' : 'entry level'})` : j.jobTitle,
        category, company: c.companyName || '',
        location: `${!j.jobLocation || /united states|usa|, [A-Z]{2}$/.test(j.jobLocation) ? '🇺🇸' : '🌍'} ${j.jobLocation || 'United States'} · ${j.workModel || (remote ? 'Remote' : 'Onsite')}` + (hidden ? ' · 🕵️ hidden job' : ''),
        remote, inTunisia: false, anyCountry: true,
        contract: [j.employmentType, j.salaryDesc].filter(Boolean).join(' · '),
        validThrough: null, text: text.slice(0, 6000),
        years: j.minYearsOfExperience != null && j.minYearsOfExperience !== '' ? Number(j.minYearsOfExperience) : yearsRequired(text),
        date: (j.publishTime || '').slice(0, 10),
      });
    }
  }
  if (!pagesOk && (cfg.pages || []).length) throw new Error('all pages failed');
  report.jobright = { new: out.length };
  return out;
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
      remote: /TELECOMMUTE/i.test(ld.jobLocationType || '') || isRemote(title + ' ' + (ld.jobLocation?.address?.addressLocality || ''), body.slice(0, 1500)),
      inTunisia: /^(tn|tunisie|tunisia)$/i.test(String(ld.jobLocation?.address?.addressCountry || '').trim()) || isTunisian(ld.jobLocation?.address?.addressLocality || title),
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
      remote: isRemote(c.title + ' ' + c.location, body.slice(0, 1500)),
      inTunisia: !c.location || isTunisian(c.location), // Keejob is a Tunisian board; a blank city means Tunisia
    });
  }
  for (const [id, d] of Object.entries(state.keejob)) if (daysBetween(d, today) > 60) delete state.keejob[id];
  return out;
}

// ---------- message ----------

const CAT_ICON = { 'Search results': '🔎', 'Cybersecurity': '🔐', 'Blockchain / Web3': '⛓️', 'Web development': '💻', 'Network / Systems': '🌐', 'IT support / Helpdesk': '🛠️' };
const CAT_ORDER = Object.keys(CONFIG.categories);
function stars(s) { return s >= 70 ? '⭐⭐⭐' : s >= 55 ? '⭐⭐' : '⭐'; }
function fmtDate(d) { return d ? d.slice(8, 10) + '/' + d.slice(5, 7) : ''; }
const groupJobs = jobs => CAT_ORDER.map(name => ({ name, jobs: jobs.filter(j => j.category.name === name).sort((a, b) => b.score - a.score) })).filter(g => g.jobs.length);

function buildMessages(jobs, closing, report) {
  const lines = []; // { text, keys } — keys = jobs carried by that piece of text
  const groups = groupJobs(jobs);
  const summary = groups.map(g => `${CAT_ICON[g.name] || '•'} ${g.name}: ${g.jobs.length}`).join('\n');
  const head = SEARCH
    ? `🔎 <b>Search: ${esc(process.env.SEARCH_NAME || SEARCH_LABEL)}</b>\n` + (jobs.length ? `${jobs.length} matching job${jobs.length > 1 ? 's' : ''} open right now (old and new).` : 'No open job matches these words right now. Try fewer or other words.') +
      (summary ? '\n\n' + summary : '') + (jobs.length ? '\n\n📎 The Excel file follows.' : '')
    : `🇹🇳 <b>Job alert · ${fmtDate(today)}/${today.slice(0, 4)}</b>\n` + (FIRST_RUN
    ? `👋 First run: here are the ${jobs.length} best matching jobs open right now. From tomorrow you'll only get new ones, never the same job twice.`
    : jobs.length ? `${jobs.length} new matching job${jobs.length > 1 ? 's' : ''} today` : 'No new matching jobs today.') +
    (summary ? '\n\n' + summary : '') + (jobs.length ? '\n\n📎 The Excel file with all of them follows.' : '');
  for (const g of groups) {
    lines.push({ text: `━━━━━━━━━━\n${CAT_ICON[g.name] || '•'} <b>${esc(g.name.toUpperCase())}</b> (${g.jobs.length})`, keys: [] });
    for (const j of g.jobs) {
      const where = j.anyCountry ? j.location : j.remote ? (j.inTunisia ? '🏠 Remote / hybrid' : '🌍 Remote') : j.location;
      const meta = [j.company, where === j.location ? j.location : [where, !j.remote ? '' : (j.location || '').replace(/^Remote( · )?/, '')].filter(Boolean).join(' · '),
        j.contract, j.validThrough ? 'closes ' + fmtDate(j.validThrough) : ''].filter(Boolean).map(esc).join(' · ');
      lines.push({ text: `${SEARCH ? '•' : stars(j.score)} <b>${esc(j.title)}</b>\n${meta}\n${j.reasons.length ? '<i>' + esc(j.reasons.join(' · ')) + '</i>\n' : ''}<a href="${esc(j.url)}">Open on ${j.source}</a>`, keys: [j.key] });
    }
  }
  if (closing.length) {
    lines.push({ text: '⏰ <b>Closing soon</b> (sent before, still open)\n' + closing.map(c => `• <a href="${esc(c.url)}">${esc(c.title)}</a>, ${esc(c.company)}, closes ${fmtDate(c.validThrough)}`).join('\n'), keys: [] });
  }
  const r = report;
  const remoteN = r.remote ? Object.values(r.remote).reduce((a, b) => a + b, 0) : 0;
  const src = [
    `Tanitjobs ${r.tanitjobs ? r.tanitjobs.new : 'failed'}`, `Keejob ${r.keejob ? r.keejob.new : 'failed'}`,
    `TunisieTravail ${r.tunisietravail ? r.tunisietravail.new : 'failed'}`,
    `PFEbooks ${r.pb ? r.pb.new : 'failed'}`, `Hi-Talents ${r.ht ? r.ht.new + (r.ht.opened < r.ht.new ? ` (${r.ht.opened} read today)` : '') : 'failed'}`,
    `remote boards ${r.remote ? remoteN + ' matching' : 'failed'}`,
    ...(CONFIG.jobright?.enabled === false ? [] : [`Jobright ${r.jobright ? r.jobright.new + ' matching' : 'failed'}`]),
  ].join(' · ');
  const notes = (r.duplicatesSkipped ? ` ${r.duplicatesSkipped} duplicate(s) skipped.` : '') +
    (r.outsideNotRemote ? ` ${r.outsideNotRemote} outside Tunisia and not remote skipped.` : '') +
    (r.overLimit ? ` ${r.overLimit} lower-scored match(es) not shown.` : '');
  lines.push({ text: `<i>New postings checked: ${src}.${notes}${r.errors.length ? ' ' + r.errors.length + ' problem(s): ' + esc(r.errors.slice(0, 3).join('; ')) : ''}</i>`, keys: [] });

  const msgs = []; let cur = { text: head, keys: [] };
  for (const l of lines) {
    if ((cur.text + '\n\n' + l.text).length > 3800) { msgs.push(cur); cur = { text: l.text, keys: [...l.keys] }; }
    else { cur.text += '\n\n' + l.text; cur.keys.push(...l.keys); }
  }
  msgs.push(cur);
  return msgs;
}

// ---------- Excel file ----------

async function buildExcel(jobs, file) {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Tunisia Job Alerts'; wb.created = new Date();
  const columns = [
    { header: 'Stars', key: 'stars', width: 8 }, { header: 'Score', key: 'score', width: 7 },
    { header: 'Type', key: 'type', width: 20 }, { header: 'Title', key: 'title', width: 55 },
    { header: 'Company', key: 'company', width: 26 }, { header: 'Location', key: 'location', width: 26 },
    { header: 'Remote', key: 'remote', width: 9 }, { header: 'Contract / pay', key: 'contract', width: 24 },
    { header: 'Closes', key: 'closes', width: 11 }, { header: 'Experience asked', key: 'years', width: 11 },
    { header: 'Why it matches', key: 'why', width: 45 }, { header: 'Source', key: 'source', width: 14 },
    { header: 'Link', key: 'link', width: 14 }, { header: 'Sent on', key: 'sent', width: 11 },
  ];
  const fill = (ws, list) => {
    ws.columns = columns;
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F7B8A' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    for (const j of list) {
      const row = ws.addRow({
        stars: SEARCH ? '' : '★'.repeat([...stars(j.score)].length), score: SEARCH ? '' : j.score, type: j.category.name,
        title: j.title, company: j.company, location: j.location, remote: j.remote ? 'Yes' : 'No', contract: j.contract,
        closes: j.validThrough || '', years: j.years == null ? '' : j.years + ' y', why: j.reasons.join(' · '),
        source: j.source, link: { text: 'Open', hyperlink: j.url }, sent: today,
      });
      row.getCell('link').font = { color: { argb: 'FF0563C1' }, underline: true };
      row.alignment = { vertical: 'top', wrapText: true };
    }
    ws.autoFilter = { from: 'A1', to: { row: 1, column: columns.length } };
  };
  fill(wb.addWorksheet('All jobs'), jobs);
  for (const g of groupJobs(jobs)) fill(wb.addWorksheet(g.name.replace(/[\\/?*[\]:]/g, '-').slice(0, 31)), g.jobs);
  mkdirSync(dirname(file), { recursive: true });
  await wb.xlsx.writeFile(file);
}

// ---------- Telegram ----------

async function sendTelegram(text, chat = process.env.TELEGRAM_CHAT_ID) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token || !chat) throw new Error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set (or use DRY_RUN=1).');
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true }),
  });
  const j = await r.json();
  if (!j.ok) throw new Error('Telegram: ' + j.description);
}

async function sendTelegramFile(file, caption, chat = process.env.TELEGRAM_CHAT_ID) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const form = new FormData();
  form.append('chat_id', chat);
  form.append('caption', caption);
  form.append('document', new Blob([readFileSync(file)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), file.split(/[\\/]/).pop());
  const r = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: 'POST', body: form });
  const j = await r.json();
  if (!j.ok) throw new Error('Telegram file: ' + j.description);
}

// Approved users (see worker/): the always-on bot keeps the list; GitHub reads it here.
async function subscribers() {
  const url = process.env.SUBSCRIBERS_URL, key = process.env.SUBSCRIBERS_KEY;
  if (!url || !key) return [];
  try {
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + key } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const ids = (await r.json()).chat_ids || [];
    return ids.map(String).filter(id => id !== String(process.env.TELEGRAM_CHAT_ID));
  } catch (e) { console.error('Could not read the subscriber list:', e.message); return []; }
}

// ---------- main ----------

const state = SEARCH ? { tanitjobs: [], keejob: {}, other: {}, sent: {} } : loadState(); // search: every open job
const FIRST_RUN = !SEARCH && state.tanitjobs.length === 0 && Object.keys(state.keejob).length === 0 && Object.keys(state.other).length === 0 && Object.keys(state.sent).length === 0;
const report = { errors: [] };
let jobs = [];
for (const [name, fn] of [['Tanitjobs', tanitjobs], ['Keejob', keejob], ['TunisieTravail', tunisieTravail], ['PFEbooks', pfebooks], ['Hi-Talents', hiTalents], ['Remote boards', remoteBoards], ['Jobright', jobright]]) {
  try { jobs = jobs.concat(await fn(state, report)); }
  catch (err) { report.errors.push(`${name}: ${err.message}`); }
}

// Location rule: a job outside Tunisia is only kept if it is remote.
const beforeLoc = jobs.length;
jobs = jobs.filter(j => j.inTunisia || j.remote || j.anyCountry); // anyCountry: sources where you accept jobs in any country (Jobright)
report.outsideNotRemote = beforeLoc - jobs.length;

if (process.env.DEBUG === '1') {
  for (const j of jobs) {
    const s = score(j);
    const why = j.years != null && j.years > CONFIG.maxYearsExperience ? `dropped: asks ${j.years}y` : s.score < CONFIG.minScore ? `dropped: score ${s.score}` : `kept: score ${s.score}`;
    console.error(`[debug] ${why} | ${j.source} | ${j.remote ? 'remote' : 'onsite'} | ${j.title.slice(0, 70)} | ${j.location}`);
  }
}
jobs = jobs.filter(j => SEARCH || j.years == null || j.years <= CONFIG.maxYearsExperience)
  .map(j => ({ ...j, ...score(j) }))
  .filter(j => SEARCH ? matchesSearch(j) : j.score >= CONFIG.minScore)
  .map(j => ({ ...j, fp: fingerprint(j) }))
  // A search is not tailored to the CV: one list, Tunisia first, then remote, then Jobright, newest first.
  .map(j => SEARCH ? { ...j, category: { name: 'Search results', weight: 99 }, reasons: [] } : j)
  .sort(SEARCH ? searchOrder : (a, b) => b.score - a.score);

// Never send the same job twice: not the same link, and not the same job under a new ID or on another site.
// When one copy hides the employer ("Entreprise Anonyme"), only the title can be compared.
const titlePart = fp => fp.split(' @ ')[0];
const anon = fp => /@ ?$/.test(fp);
const sameJob = (a, b) => a === b || ((anon(a) || anon(b)) && titlePart(a) === titlePart(b));
const sentKeys = new Set(Object.keys(state.sent));
const sentFpList = Object.values(state.sent).map(s => s.fp).filter(Boolean);
const before = jobs.length;
jobs = jobs.filter(j => !sentKeys.has(j.key) && !sentFpList.some(fp => sameJob(fp, j.fp)))
  .filter((j, i, all) => all.findIndex(o => sameJob(o.fp, j.fp)) === i); // same job on two sites today: keep the best copy
report.duplicatesSkipped = before - jobs.length;

// Keep remote jobs from abroad from crowding out Tunisian ones.
const maxRemote = CONFIG.maxRemoteAbroadPerDay ?? 10;
const maxJobright = CONFIG.jobright?.maxPerDay ?? 10;
let remoteAbroad = 0, jobrightN = 0;
jobs = jobs.filter(j => SEARCH || j.inTunisia || (j.anyCountry ? ++jobrightN <= maxJobright : ++remoteAbroad <= maxRemote));
const limit = SEARCH ? (CONFIG.searchMaxJobs ?? 40) : FIRST_RUN ? FIRST_RUN_MAX : CONFIG.maxJobsPerMessage;
report.overLimit = Math.max(0, jobs.length - limit) + Math.max(0, remoteAbroad - maxRemote) + Math.max(0, jobrightN - maxJobright);
jobs = jobs.slice(0, limit);

const closing = Object.values(state.sent)
  .filter(s => s.validThrough && s.validThrough >= today && daysBetween(today, s.validThrough) <= CONFIG.closingSoonDays && !jobs.some(j => j.key === s.key));

for (const j of jobs) state.sent[j.key] = { key: j.key, fp: j.fp, title: j.title, company: j.company, url: j.url, validThrough: j.validThrough, sentOn: today };
for (const [k, s] of Object.entries(state.sent)) if (daysBetween(s.sentOn, today) > 120) delete state.sent[k];
for (const [k, d] of Object.entries(state.other)) if (daysBetween(d, today) > 90) delete state.other[k];

const messages = buildMessages(jobs, closing, report);
const excelFile = join(HERE, 'out', `jobs-${today}.xlsx`);
if (jobs.length) {
  try { await buildExcel(jobs, excelFile); } catch (err) { report.errors.push('Excel: ' + err.message); console.error('Excel failed:', err); }
}
const save = () => { if (process.env.NO_SAVE !== '1') saveState(state); };
if (DRY) {
  console.log(messages.map(m => m.text).join('\n\n────────\n\n'));
  if (jobs.length && existsSync(excelFile)) console.log(`\n[Excel file written: ${excelFile}]`);
} else {
  for (let i = 0; i < messages.length; i++) {
    try {
      await sendTelegram(messages[i].text);
    } catch (err) {
      // Jobs in this and later messages were not delivered: forget them (sent and seen) so the next run
      // sends them, but keep the ones already delivered so they are never repeated.
      for (const m of messages.slice(i)) for (const k of m.keys) {
        delete state.sent[k];
        const [src, id] = k.split(':');
        if (src === 'tj') state.tanitjobs = state.tanitjobs.filter(x => x !== id);
        else if (src === 'kj') delete state.keejob[id];
        else delete state.other[k];
      }
      save();
      throw err;
    }
    await sleep(500);
  }
  if (jobs.length && existsSync(excelFile)) {
    // The jobs are already delivered as text; a failed file upload must not cause repeats.
    try { await sendTelegramFile(excelFile, `📊 ${jobs.length} job(s) · ${fmtDate(today)}/${today.slice(0, 4)} · one sheet per job type`); }
    catch (err) { console.error(err.message); }
  }
  console.log(`Sent ${messages.length} message(s) with ${jobs.length} job(s).`);

  // Same alert to approved users. Best effort: a user who blocked the bot never affects your alert or the saved state.
  const subs = SEARCH ? [] : await subscribers(); // a search goes only to the person who asked
  let okSubs = 0;
  for (const chat of subs) {
    try {
      for (const m of messages) { await sendTelegram(m.text, chat); await sleep(400); }
      if (jobs.length && existsSync(excelFile)) await sendTelegramFile(excelFile, `📊 ${jobs.length} job(s) · ${fmtDate(today)}/${today.slice(0, 4)}`, chat).catch(() => {});
      okSubs++;
    } catch (err) { console.error(`Subscriber ${chat}: ${err.message}`); }
  }
  if (subs.length) console.log(`Also sent to ${okSubs}/${subs.length} approved user(s).`);
}
save();
if (report.errors.length) console.error('Problems:', report.errors.join(' | '));
