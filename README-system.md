# Shaka Fuerte, website and back office, system documentation

This document explains how the shaka-fuerte.com website, the client check in system
and the monitoring around it are built and how to operate them. It is a handover
runbook: read it before changing anything, and keep it updated when you do.

Last updated: 2026-12-01.

---

## 1. Overview and architecture

The whole thing runs on Cloudflare, at zero or near zero cost.

- **Static website**: plain HTML, CSS and JS, no framework. Multilingual (EN root,
  plus `/es/`, `/it/`, `/de/`). Served by Cloudflare as static assets.
- **Cloudflare Worker** (`worker.js`): one script that handles the dynamic parts
  (check in API, admin and rental APIs, settings, emails, backup, health). It runs
  asset first: static files are served directly, and the Worker only runs for paths
  that are not a static file (the API routes). Anything it does not handle falls
  back to the assets with `env.ASSETS.fetch(request)`.
- **Cloudflare D1** (`shaka-clients`): the SQLite database. Holds clients, rentals,
  a single settings row, and a small `health_ping` service table.
- **Brevo**: transactional email provider (welcome email, review request, backup,
  health alerts). Domain authenticated (DKIM, SPF, DMARC).
- **Cloudflare Turnstile**: anti spam on the public check in form.
- **Cloudflare Access**: login and role protection for the admin and rental pages.
- **Cron trigger**: fires the Worker on a schedule (reviews, backup, health).

Source lives in a public GitHub repo (`fomi/shaka-website`). Gio commits from VS Code;
Cloudflare is connected to the repo and deploys `main` automatically on push. There is
no build step, only finished files.

Key identifiers:

- D1 database name: `shaka-clients`, id `f5fc77ac-e5cf-484e-87b2-629be9039cc3`.
- Turnstile site key (public): `0x4AAAAAAFCNhiBH6MSifuXS`.
- Email sender: `hello@shaka-fuerte.com`, reply to `info@shaka-fuerte.com`.
- Cron: `0 */2 * * *` (every 2 hours), defined in `wrangler.jsonc`.

---

## 2. Repository structure

Public pages (served to visitors):

- `index.html`, `school.html`, `shop.html`, `about.html`
- `privacy.html`, `terms.html`, `cookie.html`
- `es/`, `it/`, `de/`: the same public pages translated.

Tool pages (behind Cloudflare Access, not for the public):

- `checkin-school.html`, `checkin-shop.html`: the kiosk check in forms (on the tablet).
- `admin.html`: served at `/admin`. Check ins table, rentals overview, CSV export,
  and links to Settings and System status.
- `rental.html`: served at `/rental`. Rental management.
- `admin/settings.html`: served at `/admin/settings`. Opening hours and promo bar.
- `admin/health.html`: served at `/admin/health`. System status, test emails, backup.

Code and config:

- `worker.js`: the Worker. All API routes, emails, backup, health.
- `wrangler.jsonc`: Worker config (name, D1 binding, cron). No secrets here.
- `js/site-data.js`: single source for hours, prices and promo shown on the public
  pages. Reads live hours and promo from `/api/settings` with a hard coded fallback.
- `schema.sql`, `migrate-add-*.sql`: database schema and migrations.
- `.assetsignore`: files that must NOT be served publicly (worker, config, sql, md).
- `.github/workflows/link-check.yml`: the automated link checker.

---

## 3. Client check in

Flow when a client fills the kiosk form:

1. The tablet shows `checkin-school.html` or `checkin-shop.html`.
2. The client enters name, email, phone (with country prefix) and picks an activity,
   and ticks the consents (review, waiver, privacy).
3. Turnstile produces a token that proves the submission is not a bot.
4. The form POSTs to `/api/checkin`. The Worker verifies the Turnstile token with
   `TURNSTILE_SECRET`, then inserts the record into the `clients` table.
5. Immediately after, if marketing consent was given, a welcome email is sent through
   Brevo. The send runs in the background (`ctx.waitUntil`) so it never blocks or
   breaks the check in, and only runs when `BREVO_API_KEY` is set.

Consents are stored as flags on the client row. Note: the consents are pre ticked on
the form. See section 11 for the GDPR caveat.

---

## 4. Admin, rental and roles

Access is protected by two Cloudflare Access applications (Zero Trust, one time PIN
login, one month session):

- **Shaka Admin**, covers `/admin`. Allowed: owner, rental, instructor.
- **Shaka Rental**, covers `/rental`. Allowed: owner, rental.

Inside the Worker, the signed in email (from the `Cf-Access-Authenticated-User-Email`
header) maps to a role:

| Email | Role | Can do |
|---|---|---|
| fomigiorgix@gmail.com | owner | everything |
| info@shaka-fuerte.com (Matteo) | rental | rentals read and write, settings, check ins read only |
| shaka.center@gmail.com | instructor | check ins read only |

The permission logic is the `can(role, action)` function in `worker.js`. CSV export,
check in edit and delete, backup and the health page are owner only.

Admin API routes (behind Shaka Admin):
`/admin/api/me`, `/admin/api/clients`, `/admin/api/rentals`,
`/admin/api/client-update`, `/admin/api/client-delete`, `/admin/api/settings`,
`/admin/api/backup-now`, `/admin/api/health`, `/admin/api/test-welcome`,
`/admin/api/test-review`.

Rental API routes (behind Shaka Rental):
`/rental/api/me`, `/rental/api/clients`, `/rental/api/rentals`, `/rental/api/rental`,
`/rental/api/rental-delete`.

Public routes (no login): `/api/checkin`, `/api/settings`, `/unsubscribe`.

---

## 5. Site settings (hours and promo)

The page `/admin/settings` (owner and rental) manages, without a deploy:

- **School hours**: single time range, plus optional closed days.
- **Shop hours**: morning range, optional evening range (on/off), optional closed days.
- **Closed days**: multiple per week allowed, for both school and shop.
- **Holiday closures**: date ranges (from, to inclusive) that apply to school, shop or
  both. During an active range the public pages show "closed for holidays, reopening
  on DD/MM" instead of the hours.
- **Promo bar**: on/off, end date, button link, and text plus button label in 4 languages.

How it works technically:

- Settings are a single JSON row (id = 1) in the `settings` D1 table.
- `GET /api/settings` is public and returns the current settings.
- `POST /admin/api/settings` saves them (owner and rental only, validated server side).
- `js/site-data.js` on every public page fetches `/api/settings` and applies the
  values. If the fetch fails, it falls back to the hard coded defaults in the file,
  so the site never breaks.

Google Business hours are NOT synced automatically. When you change hours here,
update Google Business by hand. The settings page shows a reminder about this.

---

## 6. Automatic emails

Through Brevo, from `hello@shaka-fuerte.com`, reply to `info@shaka-fuerte.com`.

- **Welcome email**: sent immediately on check in, to clients with marketing consent.
- **Review request**: sent 48 hours after check in, only to marketing opt ins not yet
  emailed, and only between 09:00 and 20:00 Canary time. It carries a point specific
  Google review link (school or shop) and an unsubscribe link. Sent in batches of up
  to 40 per cron run by `sendReviewBatch`.

The cron (`0 */2 * * *`) drives the review batch every 2 hours. The `scheduled`
handler in `worker.js` also triggers the weekly backup and the daily health check,
see sections 7 and 8.

---

## 7. Backup

Cloudflare D1 already has **Time Travel**: automatic 30 day point in time recovery,
built in, no setup. That is the internal safety net.

On top of that, an **off platform weekly backup**:

- Every Monday at 06:00 UTC the Worker exports the `clients` and `rentals` tables to a
  JSON file and emails it to `info@shaka-fuerte.com` through Brevo. Subject starts with
  `[Backup Shaka]`. The attachment is a `.txt` file (JSON inside, because Brevo does
  not accept `.json` attachments).
- A **manual backup** is available any time: the "Backup now" button on `/admin/health`
  (owner only), or the endpoint `GET /admin/api/backup-now`.
- Each successful backup records its timestamp in the `health_ping` table, so the
  health check can tell you if the last backup is stale.

To restore from a backup: the JSON attachment contains every client and rental record.
Reimport it into D1 with the Cloudflare D1 console or wrangler. For a recent accidental
change, prefer D1 Time Travel, which restores the whole database to a past moment.

---

## 8. Monitoring

Three layers, so there is no blind spot.

### Inside (does the system work)

- **Daily health check**: every day at 04:00 UTC the Worker runs all checks and, only
  if something is wrong, emails an alert to `info@shaka-fuerte.com` with the subject
  `[Shaka ALLARME]`. It also pings the external heartbeat (see below).
- Checks performed: D1 read and write, Brevo account reachable and credits, presence of
  the `BREVO_API_KEY` and `TURNSTILE_SECRET` secrets, email DNS records (DKIM brevo1 and
  brevo2, DMARC, MX), WhatsApp number and info email present and correct on the homepage,
  a guard against a sudden drop in the client count, and the age of the last backup.
- **System status page** `/admin/health` (owner only): live green/red panel of the same
  checks, buttons to send a test welcome and a test review email to any address, a
  manual backup button, and links to the check in forms. Endpoint: `GET /admin/api/health`.

### Outside (is the site reachable)

**UptimeRobot**, free plan, three monitors, email alerts to `info@shaka-fuerte.com`:

1. HTTP(s) on `https://shaka-fuerte.com`: the site is up. Catches Worker down, DNS,
   domain, expired certificate (the HTTPS check fails), full outage.
2. Keyword on `https://shaka-fuerte.com/admin`, keyword `Shop Rentals`, alert when the
   keyword EXISTS. Tripwire: that text only appears if the real admin page is served
   without the Access login, that is, if the admin ever becomes public.
3. Keyword on `https://shaka-fuerte.com/api/settings`, keyword `hours`, alert when the
   keyword does NOT exist. Confirms the Worker (not just static files) is alive and
   serving the API.

Note: UptimeRobot certificate and domain expiry widgets are paid and not used. Not
needed: Cloudflare auto renews the certificate, the domain has auto renew on, and an
actually expired certificate or lapsed domain would trip monitor 1 anyway.

### Worst case (is the automation even running)

**healthchecks.io**, free: an external heartbeat. The daily health run pings it. If the
Worker or cron ever stop, the ping stops, and healthchecks alerts you from the outside
after 1 day plus 6 hours of grace. This is the only thing that catches a system so dead
it cannot send its own alarm. The ping URL is stored as the `HEALTHCHECK_URL` secret.

### Links

**GitHub Action** (`.github/workflows/link-check.yml`): on every push to `main` and
every Monday, a link checker (lychee) scans the public pages in all 4 languages and
fails the run if a link is broken, emailing whoever pushed. Google review links,
WhatsApp links and the Web3Forms endpoint are excluded because they block or reject
automated requests (false positives); they are covered by the health check and the
test buttons instead.

---

## 9. Secrets and Cloudflare configuration

Secrets live only as Cloudflare Worker secrets (encrypted), never in the repo. Names:

- `BREVO_API_KEY`: the Brevo API key (starts with `xkeysib-`). Used for all emails.
- `TURNSTILE_SECRET`: the Turnstile secret key. Used to verify check in submissions.
- `HEALTHCHECK_URL`: the healthchecks.io ping URL. Enables the external heartbeat.

Public, non secret config (fine to be in the repo): the D1 `database_id`, the Turnstile
site key, the cron expression, the review links.

Where to set a secret: Cloudflare, Workers and Pages, `shaka-website`, Settings,
Variables and Secrets, add a Secret with the exact name above.

Cron schedule logic, inside the `scheduled` handler of `worker.js`:

- The cron fires every 2 hours. On every fire: run the review batch.
- When it is Monday at 06:00 UTC: also run the backup.
- When it is 04:00 UTC (any day): also run the daily health check.
  04:00 is chosen because it is outside the review sending window, so the run stays light.

---

## 10. Common operations

- **Change opening hours, closed days, holidays or promo**: go to `/admin/settings`,
  edit, save. Live within seconds, no deploy. Remember to update Google Business by hand.
- **Run a backup now**: `/admin/health`, "Backup now".
- **Send a test email**: `/admin/health`, pick address, language and point, send.
- **Check system status**: `/admin/health`, or open `/admin/api/health` for the raw JSON.
- **After any deploy**: open `/admin/health` and confirm everything is green. Do a hard
  refresh if a change does not show (static files can be cached).
- **Add or change a contact (WhatsApp, email) on the site**: if you change the WhatsApp
  number or info email, also update the `whatsapp` and `info_email` constants in the
  health block of `worker.js`, otherwise that check goes red on purpose.
- **Restore a backup**: see section 7.

---

## 11. Notes and open items

- **GDPR, pre ticked consents**: the check in consents, marketing included, are pre
  ticked. Under GDPR a pre ticked marketing consent is weak and contestable. To be fully
  compliant, leave marketing to be ticked by hand, and store when consent was given and
  which policy version was in force. Open decision.
- **Retention policy**: there is no automatic deletion of old client data yet. Best
  practice is to define a retention period and prune old records automatically. To do.
- **Data subject requests**: single client deletion exists in the admin. A targeted
  export of one client's data does not exist yet. To do.
- **Processors and records**: Cloudflare, Brevo and Google (the backup lands in Gmail)
  are data processors. Accept their standard data processing agreements once, and keep
  a short record of processing (what data, why, where, how long).
