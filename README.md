# Tunisia Job Alerts 🇹🇳

Every morning at **07:00 (Tunisia time)** you get a Telegram message with **new** jobs in Tunisia that match:
cybersecurity, blockchain / Web3, web development, network / systems administration, and IT support / helpdesk.

- Sources: **Tanitjobs** and **Keejob**.
- Free: runs on GitHub's servers (GitHub Actions), even when your PC is off. No AI, no paid API.
- Each job gets ⭐ to ⭐⭐⭐ based on: the field, whether it's an internship / PFE / junior role, your skills
  (Spring Boot, Java, Python, Solidity, Power BI…), and the location (Sousse area and remote rank higher).
- Senior roles, sales titles and jobs asking more than 2 years of experience are skipped.
- **First run:** with an empty history it sends the **40 best matching jobs open right now**, so you start with a full list. After that, only new ones.
- **No duplicates:** a job is never sent twice: not the same link, not the same job posted on both Tanitjobs and Keejob, and not the same job re-posted later under a new ID (matched by title + company). If Telegram fails halfway, the jobs that weren't delivered are kept for the next run, and the ones that were delivered are never repeated.
- Jobs closing within 3 days are reminded once more in a short "closing soon" list.

## One-time setup (about 15 minutes)

### 1. Create your Telegram bot
1. In Telegram, open **@BotFather** and send `/newbot`.
2. Pick a name and a username ending in `bot`.
3. BotFather replies with a **token** like `123456789:AA...`. Keep it private.
4. Open your new bot and send it any message (e.g. `hello`). This is needed so it is allowed to write to you.

### 2. Find your chat ID
In this folder, create a file named `.env` containing one line (paste your own token):
```
TELEGRAM_BOT_TOKEN=paste-your-token-here
```
Then run:
```
node get-chat-id.mjs
```
It prints `TELEGRAM_CHAT_ID=...`. Add that line to `.env` too.

Optional: preview today's message on your PC without sending it:
```
npm run preview
```
Or send a real test message to Telegram from your PC:
```
node digest.mjs
```
(If you do this locally, it also writes `state/seen.json`. Delete that file before pushing if you want GitHub's first run to start fresh.)

### 3. Put it on GitHub
1. Open **GitHub Desktop** → *File* → *Add local repository* → choose this folder → *create a repository* if asked.
2. Click **Publish repository**. Keeping it **private** is fine; Actions are free for private repos within the monthly free minutes (this uses about 1–2 minutes a day).
3. `.env` is listed in `.gitignore`, so your token is **not** uploaded.

### 4. Add your two secrets on GitHub
On github.com, open the repository → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**:
- `TELEGRAM_BOT_TOKEN` = your bot token
- `TELEGRAM_CHAT_ID` = your chat ID

### 5. Test it now
Repository → **Actions** tab → **Daily job alert** → **Run workflow**. Within a minute or two you should get the Telegram message.
From then on it runs by itself every day at 07:00.

## Changing what it looks for
Edit `config.json` (on GitHub you can edit it in the browser):
- `categories`: words that put a job title in a field. Add titles you want.
- `excludeTitle`: words that skip a job (senior, manager, commercial…).
- `skills`: words in the description that raise the score.
- `locations`: places that raise the score.
- `maxYearsExperience`, `minScore`, `maxJobsPerMessage`, `closingSoonDays`.
- `firstRunDays`, `firstRunMaxJobs`: how far back and how many jobs the very first message covers.

To start over (get a fresh "first run" list), delete `state/seen.json` in the repository.

To see why a job was kept or dropped, run locally with `DEBUG=1` (PowerShell: `$env:DEBUG="1"; $env:DRY_RUN="1"; node digest.mjs`).

## Good to know
- **GitHub pauses scheduled workflows in repositories with no activity for 60 days.** The daily commit of `state/seen.json` counts as activity, so this normally keeps running. If it ever stops, open the Actions tab and re-enable it.
- If a site is down or changes its layout, the message says so at the bottom ("problem(s): …") instead of failing silently.
- **Polite to the job sites:** it follows their robots.txt rules (Tanitjobs' keyword search is not crawled; its public sitemap is used instead), makes requests one at a time with a pause, and only opens postings whose title already matches.
- The ⭐ score is a quick filter, not a full evaluation. For the good ones, paste the link into career-ops for a real evaluation and a tailored CV.
