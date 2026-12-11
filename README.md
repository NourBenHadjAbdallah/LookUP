# LookUP · Tunisia Job Alerts 🇹🇳

Every morning at **07:00 (Tunisia time)** you get a Telegram message with **new** jobs matching:
🔐 cybersecurity · ⛓️ blockchain / Web3 · 💻 web development · 🌐 network / systems · 🛠️ IT support / helpdesk,
**plus an Excel file** with the same jobs (one sheet per job type).

## Where it looks
| Site | How | What |
|---|---|---|
| Tanitjobs | public sitemap (every open job in one request) | Tunisia |
| Keejob | public search pages | Tunisia |
| TunisieTravail | RSS feed | Tunisia (+ some abroad) |
| PFEbooks | job sitemaps + job data on each page | Tunisian **PFE subjects** |
| Hi-Talents | sitemap + job data on each page (max 80 pages a day) | Tunisian **internships** |
| Remotive, RemoteOK, Himalayas, Jobicy | official free public APIs | remote jobs worldwide |
| Jobright.ai | its public job listing pages (allowed by its robots.txt) | **US jobs**, on-site or remote, any country accepted |

Tanitjobs refuses requests from GitHub's servers (HTTP 403), so on GitHub it shows as "failed". Use Tanitjobs' own free email alert ("Créer une alerte" on tanitjobs.com), or run the script on your PC, where it works.

**Location rule:** jobs in Tunisia are kept; a job **outside Tunisia is kept only if it is remote _and_ open to someone living in Tunisia** (worldwide, anywhere, EMEA, Africa, MENA, or a country list that includes Tunisia). "US only", "UK only", "Europe only" jobs are skipped.
**Exception: Jobright.** Its jobs are kept whatever the country (mostly the US), marked 🇺🇸 with the city and on-site / hybrid / remote. Turn it off with `"enabled": false` under `jobright` in `config.json`.

**Jobright "hidden jobs":** jobright shows these only inside a logged-in account, and its robots.txt forbids bots from reading those pages, so the bot can't fetch them. If a public listing ever marks a job as hidden, it gets a 🕵️ tag. For the real hidden-jobs feed, use jobright's own email alerts.

**Not included:**
- **LinkedIn:** LinkedIn forbids automated reading of its site (robots.txt and its user agreement), and accounts get restricted for it. Use LinkedIn's own **Job Alerts** instead (search a job → *Set alert*, choose daily, in the app or by email).
- **Emploitunisie, We Work Remotely, Glassdoor, Jooble:** they block automated access.
- **Optioncarriere, Dice:** their robots.txt forbids reading job pages.
- **JobTeaser:** offers are behind a school login.
- **Welcome to the Jungle, AIESEC Global Talent:** mostly on-site abroad, which the remote-only rule excludes. Worth browsing by hand.

## The daily message
- Grouped by job type, with a count per type at the top.
- Each job: ⭐ to ⭐⭐⭐, title, company, place (🏠 remote/hybrid in Tunisia, 🌍 remote abroad), contract/pay, closing date, why it matches, link.
- Stars come from: the field, internship / PFE / junior level, your skills (Spring Boot, Java, Python, Solidity, Power BI…), and location (Sousse area and remote rank higher).
- Skipped: senior / lead / manager titles, sales titles, and jobs asking more than 2 years of experience.
- At most 10 remote jobs from abroad per day, plus at most 10 Jobright jobs (`jobright.maxPerDay`), so Tunisian jobs are never crowded out.

## The Excel file
Sent right after the message: `jobs-YYYY-MM-DD.xlsx`
- Sheet **All jobs** + one sheet per job type.
- Columns: stars, score, type, title, company, location, remote, contract/pay, closing date, experience asked, why it matches, source, clickable link, date sent.
- Header filters, frozen first row.
- A backup copy is kept on GitHub for 90 days: *Actions* tab → a run → *Artifacts*.

## No duplicates, and a full first message
- **First run** (empty history): sends the **40 best matching jobs open right now**. After that, only new ones.
- **Never the same job twice:** not the same link, not the same job on two sites, not the same job re-posted under a new ID (matched by the job title plus company; title only when one copy hides the employer).
- If Telegram fails halfway, undelivered jobs are kept for the next day and delivered ones are never repeated.
- Jobs closing within 3 days get one reminder in a short "closing soon" list.

## Setup (once)
1. **Telegram bot:** message **@BotFather**, send `/newbot`, keep the token private. Send "hello" to your bot.
2. **Chat ID:** message **@userinfobot** (it replies with your Id), or put the token in a local `.env` file and run `node get-chat-id.mjs`.
3. **GitHub secrets:** repository → *Settings* → *Secrets and variables* → *Actions* → add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
4. **Test:** *Actions* tab → **Daily job alert** → **Run workflow**. From then on it runs by itself every day at 07:00.

## Search now, from Telegram (no waiting for 07:00)
In the bot (needs the always-on bot below and a `GH_TOKEN`):
- **🔎 Search** (you and approved users): pick a job type from the list (Cybersecurity, Pentest, SOC, GRC, Blockchain, Solidity, Web, React/Node, Java, Python, Cloud, Network, IT support, Internships/PFE, Remote). Nobody types search words, so there are no typing errors. The bot runs the search on GitHub right away and sends **every job open now** for that type (old and new), with an Excel file, in about 5 minutes. Results go only to the person who searched, and the daily alert is not affected. One search per person every 3 minutes (you have no limit, and only you can still type `/search words`).
- **⚡ New jobs now** (only you): the normal alert immediately, to you and approved users, as if it were 07:00 (only jobs never sent before).

Setup: create a GitHub token at *GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token*. Under **Repository access** choose *Only select repositories → LookUP*. Under **Permissions → Actions** choose *Read and write*. Then in the `worker` folder run `npx wrangler secret put GH_TOKEN` and paste it.

## Approve new users (optional, always-on bot)
The `worker/` folder is a small bot that runs all the time on Cloudflare Workers (free plan). With it:
- When someone opens your bot and presses **Start**, you get a message with **✅ Approve / ❌ Refuse** buttons, right away.
- Approved people get the same daily alert and Excel file as you. They can send `/stop` to unsubscribe.
- In your chat with the bot you get two buttons: **👥 Users** (everyone who joined, with their status, a 🚫 Remove button for subscribers and a ✅ Add button to bring back anyone removed, refused or stopped) and **🆕 Requests** (people waiting for approval).
- Someone you removed or refused can press **Start** again: you get the **✅ Approve / ❌ Refuse** buttons again (at most once a day per person), so you always decide.
- Everyone gets **your** alert (your job types, Tunisia + remote). It isn't personalized per person.

**Setup (once, ~10 minutes; needs a free Cloudflare account):**
1. In PowerShell, inside the `worker` folder:
   ```
   npm install
   npx wrangler login
   npx wrangler kv namespace create USERS
   ```
   Paste the `id` it prints into `worker/wrangler.toml` (replace `PASTE_THE_KV_ID_HERE`).
2. Make two random passwords (any long random text): one **webhook secret**, one **API key**. Then set the four secrets (each command asks for the value):
   ```
   npx wrangler secret put BOT_TOKEN
   npx wrangler secret put ADMIN_CHAT_ID
   npx wrangler secret put WEBHOOK_SECRET
   npx wrangler secret put API_KEY
   ```
   `BOT_TOKEN` = your bot token · `ADMIN_CHAT_ID` = your chat ID (same as `TELEGRAM_CHAT_ID`).
3. `npx wrangler deploy` → it prints your worker address, like `https://lookup-job-bot.<name>.workers.dev`.
4. Add `WEBHOOK_SECRET=...` (the same one) to the `.env` file in the main folder, then, still in the `worker` folder: `node set-webhook.mjs https://lookup-job-bot.<name>.workers.dev`
5. On GitHub → *Settings → Secrets and variables → Actions*, add:
   - `SUBSCRIBERS_URL` = `https://lookup-job-bot.<name>.workers.dev/subscribers`
   - `SUBSCRIBERS_KEY` = the API key from step 2
6. Open your bot in Telegram and send `/start`: the **👥 Users** and **🆕 Requests** buttons appear. Share the bot link (`t.me/<bot username>`) with people.

Good to know: once the webhook is set, `node get-chat-id.mjs` no longer works (Telegram sends updates to the worker instead). Without steps 5, the daily alert keeps going only to you. Test the bot logic offline with `node test.mjs` in `worker/`.

## Run it on your PC (optional)
```
npm install
npm run preview          # prints today's message and writes the Excel file to out/, sends nothing
node digest.mjs          # really sends to Telegram (needs .env with token + chat id)
```
To see why each job was kept or dropped (PowerShell): `$env:DEBUG="1"; $env:DRY_RUN="1"; node digest.mjs`

## Change what it looks for
Edit `config.json` (you can do it in the browser on GitHub):
- `categories`: title words for each job type · `excludeTitle`: words that skip a job
- `skills`, `locations`: what raises the score
- `maxYearsExperience`, `minScore`, `maxJobsPerMessage`, `maxRemoteAbroadPerDay`, `closingSoonDays`
- `firstRunDays`, `firstRunMaxJobs`: the very first message
- `keejobKeywords`: what to search on Keejob
- `jobright.pages`: which jobright listing pages to read (each shows its ~16-20 newest jobs) · `jobright.maxPerDay`

To start over with a fresh "first run" list, delete `state/seen.json` in the repository.

## Good to know
- GitHub pauses scheduled workflows after 60 days without activity; the daily commit of `state/seen.json` keeps it active.
- If a site is down or changes, the message says so at the bottom ("problem(s): …").
- Polite by design: follows each site's robots.txt, one request at a time with a pause, only opens postings whose title already matches, and calls each API once a day.
- The stars are a quick filter, not a full evaluation. For the good ones, use career-ops for a real evaluation and a tailored CV.
