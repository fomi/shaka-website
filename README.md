# Shaka Fuerte, complete system documentation

This document describes the whole shaka-fuerte.com system: the public website, the
client check in and back office, the infrastructure (hosting, domain, email, DNS), and
the monitoring around it. It is a handover runbook: read it before changing anything,
and keep it updated when you do.

Last updated: 2026-12-11.

Note on sources: the code and pages are the ground truth. Infrastructure details
(domain, email, DNS) reflect how the system was built and should be checked against the
live Cloudflare and Google dashboards if something looks off.

---

## 1. Overview and architecture

Everything runs on Cloudflare, at zero or near zero cost.

- **Static website**: plain HTML, CSS and JS, no framework. Multilingual (EN root,
  plus `/es/`, `/it/`, `/de/`). Served by Cloudflare as static assets.
- **Cloudflare Worker** (`worker.js`): one script for the dynamic parts (check in API,
  admin and rental APIs, settings, emails, backup, health). It runs asset first: static
  files are served directly, the Worker runs only for paths that are not a static file.
  Anything it does not handle falls back to the assets via `env.ASSETS.fetch(request)`.
- **Cloudflare D1** (`shaka-clients`): the SQLite database. Clients, rentals, a single
  settings row, a `change_log` of every edit, and a small `health_ping` service table.
- **Brevo**: transactional email (welcome, review request, staff reminder, backup, health
  alerts).
- **Cloudflare Turnstile**: anti spam on the public check in form.
- **Cloudflare Access**: login and role protection for the admin and rental pages.
- **Cron trigger**: fires the Worker on a schedule (reviews, backup, health).

Source lives in a public GitHub repo (`fomi/shaka-website`). Gio commits from VS Code;
Cloudflare is connected to the repo and deploys `main` automatically on push. No build
step, only finished files. `main` is production, `perf` is a preview branch for testing
new features before they go live.

Key identifiers:

- D1 database: `shaka-clients`, id `f5fc77ac-e5cf-484e-87b2-629be9039cc3`.
- Turnstile site key (public): `0x4AAAAAAFCNhiBH6MSifuXS`.
- Email sender: `hello@shaka-fuerte.com`, reply to `info@shaka-fuerte.com`.
- Cron: `0 * * * *` (hourly), in `wrangler.jsonc`.

---

## 2. Repository structure

Public pages (served to visitors), each also translated under `es/`, `it/`, `de/`:

- `index.html`, `school.html`, `shop.html`, `spots.html`, `about.html`
- `privacy.html`, `terms.html`, `cookie.html`

Tool pages (behind Cloudflare Access, not public):

- `checkin-school.html`, `checkin-shop.html`: the kiosk check in forms (tablet).
- `admin.html` (`/admin`): check ins table, rentals overview, CSV export, links to
  Settings, Online promo and System status.
- `rental.html` (`/rental`): rental management for the shop counter.
- `admin/settings.html` (`/admin/settings`): opening hours and holiday closures.
- `admin/promo.html` (`/admin/promo`): online promo, seasonal discounts, high season
  periods and promo bar texts.
- `admin/health.html` (`/admin/health`): system status, test emails, backup, test data.
- `admin/log.html` (`/admin/log`): change log of every client and rental edit.
- `risposte.html`: ready made templates for replying to Google reviews.

Code and config:

- `worker.js`: the Worker (all API routes, emails, backup, health).
- `wrangler.jsonc`: Worker config (name, D1 binding, cron, `previews` block for the `perf`
  preview). No secrets.
- `css/style.css`: all site styles.
- `js/site-data.js`: single source for hours, prices and promo on the public pages.
- `js/forms.js`: contact form handling.
- `schema.sql`, `migrate-add-*.sql`, `schema-log.sql`: database schema, migrations and
  the change log table.
- `_redirects`: 301 redirects from the old WordPress URLs to the new pages.
- `sitemap.xml`, `robots.txt`: SEO.
- `.assetsignore`: files not served publicly (worker, config, sql, md).
- `.github/workflows/link-check.yml`: the automated link checker.
- `fonts/`, `images/`, `icons/`: assets.

---

## 3. The public website

Five content pages (home, school, shop, spots, about) plus three legal pages (privacy,
terms, cookie), each in EN, ES, IT, DE: 32 pages in total. The translated pages share the same
`js/site-data.js` and `css/style.css`; the language is read from the `<html lang>`
attribute.

### Design and brand

- Colours: navy accent `#273043` (primary), dark `#1a212f`, off white backgrounds
  (`#faf9f6`, `#f0ede8`, `#e0ddd8`), grey text (`#6e6e6e`, `#909090`), WhatsApp green
  `#25d366`. Overall black and white with the navy accent.
- Fonts, self hosted (not Google Fonts) as subsetted woff2 in `fonts/`, with metric
  matched fallbacks to avoid layout shift: Bebas Neue 400 (display), Barlow Condensed
  400/600/700 (headings), Barlow 400/600 and italic (body).

### Navigation

- Main menu, mobile drawer and footer "Explore" column all carry the same five items:
  The School, The Shop, Spots, About Us, Contact. "The School", "The Shop" and "Spots" stay
  in English in every language; the current page gets `class="active"` in the main menu.
- Between 769 and 1100 px wide the desktop menu switches to a compact style (smaller
  labels, tighter gap, no wrapping) so five items fit next to the logo. Rule at the end of
  `style.css`.

### Spot guide (`/spots`)

- Local guide to nine spots in three zones: The South (Costa Calma, Sotavento, Risco del
  Paso, La Pared, Cruz Roja, Esquinzo), Centre and East (Puerto Lajas), The North (Flag
  Beach, Majanicho). Built in December 2026 to recover the old WordPress spot pages, which
  brought about 20% of the site impressions before the migration.
- Each spot: sport tags (navy for wind sports, teal for surf), description, a data row
  (level, water or type, wind, swell where relevant, season, mind) and a Google Maps link
  (official place link, school pin or coordinates).
- FAQ accordion with FAQPage schema matching the visible text, and a contact form at the
  bottom (same Web3Forms form as about, email subject "New message from Shaka website
  (Spots page)"). The kite and surf links in the FAQ jump to that form and prefill the
  Subject field.
- Hero photo `images/spots-hero.webp` (Risco del Paso lagoon, 1600x1200). Page styles live
  in `style.css` under `.page-spots`.
- Linked from the menu, drawer, footer and from the intro text of school and shop
  (`.intro-text a` style in `style.css`).
- Translations are written naturally, not word for word. "School", "Shop", "cross shore"
  and "off shore" stay in English, and wind directions use the same letters in every
  language (W, NE, SW). Wind and swell data come from Gio as instructor: check with him
  before changing conditions.

### Performance

- Self hosted subsetted fonts with `font-display: block` and preload of the hero font
  (chosen over swap after the visible font flicker was rejected).
- Critical CSS inlined, the rest of `style.css` loaded after.
- Images compressed and served as WebP.
- Hero carousels with real photos, FAQ accordions.
- Result: Lighthouse around 91 (up from about 68 at the start), LCP around 3.5s.

### SEO

- Per page: meta description, `rel=canonical` to the shaka-fuerte.com URL, Open Graph
  tags (title, description, url, image 1200x630 at `/images/og-image.jpg`), Twitter card.
- Structured data (JSON-LD): FAQ schema on the pages with FAQs, and LocalBusiness schema
  for both locations, verified against the Google listings.
- `sitemap.xml` (32 URLs, each with hreflang alternates) and `robots.txt` present, site
  verified in Google Search Console and Bing Webmaster Tools.
- `_redirects` maps the old WordPress URLs (including per language slugs) to the new
  structure with 301s, so old links and search results keep working. The four old spot
  URLs (`/spots/`, `/es/spots-es/`, `/it/spots-it/`, `/de/spots-de/`) point to the matching
  spot page (until December 2026 they pointed to the home page). Redirect targets use
  clean URLs, one hop, matching the canonical.

### Contact forms and maps

- Contact forms use **Web3Forms**. They POST to `https://api.web3forms.com/submit` with
  a public access key `2f9d7e15-bd84-440a-93be-74198fca3790`. This key is meant to live
  in the page (it only routes the submission to the owner inbox, it cannot read past
  submissions), so it is not a secret. Handling is in `js/forms.js`.
- Google Maps uses click to load: the map is a static placeholder until the visitor
  clicks, so no Google cookies are set until then. Present on home, school, shop, about.

---

## 4. Client check in

Flow when a client fills the kiosk form:

1. The tablet shows `checkin-school.html` or `checkin-shop.html`.
2. The client enters name, email, phone (with country prefix) and picks an activity,
   and ticks the consents (review, waiver, privacy).
3. Turnstile produces a token that proves the submission is not a bot.
4. The form POSTs to `/api/checkin`. The Worker verifies the token with
   `TURNSTILE_SECRET`, then inserts the record into the `clients` table.
5. Right after, a welcome email is sent through Brevo in the background
   (`ctx.waitUntil`), so it never blocks or breaks the check in. The welcome now goes to
   every check in, not only to marketing opt ins (see section 7).

Consents are stored as flags on the client row. The consents are pre ticked on the form;
see section 13 for the GDPR caveat.

---

## 5. Admin, rental and roles

Protected by two Cloudflare Access applications (Zero Trust, one time PIN login, one
month session):

- **Shaka Admin**, covers `/admin`. Allowed: owner, rental, instructor.
- **Shaka Rental**, covers `/rental`. Allowed: owner, rental.

Inside the Worker the signed in email (header `Cf-Access-Authenticated-User-Email`) maps
to a role:

| Email | Role | Can do |
|---|---|---|
| fomigiorgix@gmail.com | owner | everything |
| info@shaka-fuerte.com (Matteo) | rental | rentals read and write, settings, check ins read only |
| shaka.center@gmail.com | instructor | check ins read only |

The permission logic is `can(role, action)` in `worker.js`. Check in edit and delete,
backup, the health page and the manual reminder trigger are owner only.

Admin API routes: `/admin/api/me`, `/admin/api/clients`, `/admin/api/rentals`,
`/admin/api/client-update`, `/admin/api/client-delete`, `/admin/api/settings`,
`/admin/api/promo`,
`/admin/api/backup-now`, `/admin/api/health`, `/admin/api/test-welcome`,
`/admin/api/test-review`, `/admin/api/reminders-now`, `/admin/api/log`,
`/admin/api/seed-test`, `/admin/api/seed-clear`, `/admin/api/incomplete-now`.

Rental API routes: `/rental/api/me`, `/rental/api/clients`, `/rental/api/rentals`,
`/rental/api/rental`, `/rental/api/rental-delete`.

Public routes: `/api/checkin`, `/api/settings`, `/unsubscribe`.

Data model: `clients` holds the check ins (contact plus consents). `rentals` holds
rental lines (one client, many lines): item, extras, start time, days, price, paid,
notes, returned. Balance and return date are computed from start plus days times 24h.
Every create, edit and delete on a client or a rental is written to `change_log` (see the
Change log subsection below). A shop client also carries `incomplete_notified`, the
counter for the "to complete" email alerts.

### Admin interface (`/admin`)

Compact back office, distinct from the high visibility beach check in. Italian and
English toggle (default Italian, choice stored in `localStorage` `shaka_admin_lang`,
shared with `/rental`). Top bar with system status, settings, online promo, refresh and the language
switch.

- **Rental records are grouped by client**: one row (desktop) or card (mobile) per
  client, with name, phone and contact icons shown once, the client's materials listed
  underneath (each with its own dates, status and balance) and the client's total
  balance. No more repeated rows for a client with several items.
- **Status colours** on every row and card: red for overdue or unpaid (including a
  returned item still to be paid), orange for returns due today, green for active, grey
  for finished (returned and paid), blue for shop clients with no rental yet (to
  complete).
- **Counters** (by single item, not by client): new clients to complete, to pick up
  today, returns today, to collect today, overdue.
- **Month calendar** (compact box on desktop, counters beside it) with pickup (teal) and
  return (orange) dots always shown as a record, overdue in red; click a day to filter.
- **Check ins** shown as a sortable table on desktop and compact expandable cards on
  mobile. Phone is a tap to call plus WhatsApp icon. Shop and School labels stay in
  English in both languages.

### Rental interface (`/rental`)

The shop operations page, rewritten to match the admin style. Italian and English
toggle (same shared setting). Desktop is a two column layout (client list left, client
card right), mobile stacks. Same status colours and categories as the admin (All, To
complete, Active with To pay and To return, Done). Client search is global: it finds any
shop client by name, phone or email, ignoring the selected category.

When adding a rental line:

- The gear dropdown is **preselected** from the activity the client chose at check in
  (the check in values match the rental item names exactly).
- **Price is filled from the shop price list** (the tiers copied from `js/site-data.js`:
  1, 4, 6, 9, 12 days). For a day count that is not a tier, it shows the nearest lower
  tier and reveals a red "extra days" field to add the supplement by hand. Price is
  always editable.
- **Surf** shows a soft or hard board choice (only for surf); the price follows.
- **Extras**: Wetsuit, Helmet and Harness, when selected, reveal a red manual "Extras"
  field to price by hand. Harness is offered only for kite rental, kite lesson and
  windsurf rental. **Carbon boom** is offered only for windsurf rental and adds a read
  only "Boom extra" field computed automatically at 10 EUR per day. **Fins** is offered
  only for Bodyboard / Skimboard rental and, like the other manual extras, uses the
  shared red "Extras" field (its stored value is "Fins", shown as "Pinne" in Italian).
- A large live **Total** sums price, extra days, extras and boom. The saved `price` is
  that total (the components are not stored separately).
- **Duplicate**: each rental line has a Duplicate button that reopens the add form
  pre-filled with that line's data (paid reset to zero, not returned), to save as a
  separate rental. Use it to rent several identical units: each stays its own record, so
  returns and payments are tracked per unit and the counts and revenue in any statistics
  stay correct. This is why there is no quantity field: one unit, one row.

### Change log (`/admin/log`)

Every create, edit and delete on a client or a rental is recorded in the `change_log`
table: who did it, when, the entity and its id, the client, and a before/after snapshot.
The page `/admin/log` shows the records as collapsible cards (closed: title plus two
badges; open: date, author and the changed fields). Search by client name or rental
number, and filter by author (check in, Giorgio, Matteo, instructors) and by action (new
client, created, added, updated, deleted). Each card's left border carries the action
colour. Records older than 183 days are pruned automatically by the daily cron
(`cleanupLog`).

---

## 6. Site settings and online promo

Two protected pages (owner and rental), no deploy needed, live in seconds.

### Hours and closures (`/admin/settings`)

- **School hours**: single range plus optional closed days.
- **Shop hours**: morning range, optional evening range (on/off), optional closed days.
- **Closed days**: multiple per week, for school and shop.
- **Holiday closures**: date ranges (from, to inclusive) for school, shop or both.
  During an active range the public pages show "closed for holidays, reopening DD/MM".

Google Business hours are NOT synced. When you change hours here, update Google Business
by hand. The settings page shows a reminder.

### Online promo (`/admin/promo`)

Goal: push bookings made in advance. Most clients today are walk ins who decide at the
beach; the promo gives a reason to book online before the holiday, and moves to direct
the share of GYG clients who plan ahead (about 1 in 5 GYG bookings is made 8 or more days
before the activity; the rest is last minute and stays on GYG). Rules:

- **Who**: windsurf and wingfoil lessons and 3 day courses booked online at least
  **N days before the lesson** (default 7, set on the page). The booking date is the day
  the form is sent. Private lessons are excluded (not sold on GYG). At the beach the
  standard price list applies, no on the spot discounts. With 7 days, someone already at
  the beach on a one week holiday cannot use it.
- **How much**: low season percentage and high season percentage (same as GYG, today 15
  and 10). The free hour of beach rental (SUP, kayak, windsurf or wing) is included in
  low season only, when the gear is idle.
- **GYG**: unchanged, discounts with no minimum notice. GYG is the last minute channel.
- **Seasons**: list of high season periods (from, to inclusive), copied from the dates
  set on GYG. They follow the German school holidays, so they change every year.
  Outside them it is low season. The discount depends on the **date of the lesson**.
- **Seasons defined until**: the last date for which the seasons are known. After it
  the booking form says "we will confirm the conditions" and the bar hides. Move it
  forward every time you add the new periods.
- **Bar texts**: one low season and one high season text per language. `{pct}` becomes
  the percentage and `{days}` the minimum days; "for lessons until DD/MM" (end of the
  current season) is added automatically.
- **One switch** (Promo active) turns on both the bar and the price line in the School
  booking form.

The page has collapsible boxes (open state remembered per browser), a live preview of
today's status and of the bar in the 4 languages, warnings (seasons missing, ending
within 30 days, overlapping periods) and a "try a request" simulator that uses the same
rules as the public site.

**School booking form** (`school.html`, 4 languages): the fields are unchanged. When the
promo is active and a start date is chosen, one line appears under the fields: the
discount, the free hour, and the discounted price per person for the 1 day lesson or
the 3 day course; or why standard prices apply (date too close, private lesson). A
hidden field `online_offer` carries the same calculation, in Italian, into the request
email, so staff confirm the right conditions.

### Technically

Settings are a single JSON row (id = 1) in the `settings` table, with `hours`,
`closures` and `promo`. `GET /api/settings` is public. `POST /admin/api/settings` saves
only hours and closures, `POST /admin/api/promo` saves only the promo: neither page can
overwrite the other's data. Old promo data (single text per language) is read as the
text for both seasons until the first save from `/admin/promo`.

`js/site-data.js` fetches `/api/settings` on every public page and applies it, with the
hard coded values in the file as fallback if the fetch fails (promo off). The season and
offer rules live there (`SITE_DATA.promoEngine`) and are reused by `/admin/promo` for
the preview, so the preview always matches the site.

---

## 7. Automatic emails

Through Brevo, from `hello@shaka-fuerte.com`, reply to `info@shaka-fuerte.com`.

- **Welcome email**: immediately on check in, to **every** client (no longer gated on
  marketing consent). Shaka styled, four languages (IT, EN, ES, DE), differentiated Shop
  and School. It carries a WhatsApp button (Shop and School use different numbers), a
  "Come arrivare" Maps link for that location, an Instagram link, a cross promo (the Shop
  promotes the School courses, the School promotes the Shop as a store) and a 10 percent
  offer. All links point to the page in the client's language. No unsubscribe link: it
  carries promo to everyone, an accepted choice.
- **Review request**: only to marketing opt ins not yet emailed, only between 09:00 and
  20:00 Canary time, one clear call to action to the point specific Google review link,
  with an unsubscribe link and a `List-Unsubscribe` one click header (RFC 8058). Timing:
  for the **Shop** it goes out after the gear is **returned** (`returned_at`, with a 2h
  margin); for the **School** 48 hours after check in; with a 48 hour fallback for a shop
  client that never got a rental. Batches of up to 40 per cron run (`sendReviewBatch`).
- **Staff shop reminder** (`runReminders`): one email to `info@shaka-fuerte.com` every
  night at 00:00 Canary time, so it is in the inbox first thing. It lists the **returns
  due today** and the **pickups due tomorrow** (each with client, phone, material and
  balance, unpaid balances in red) plus the **next 5 future bookings**. Subject
  `SHOP: ritiri X, resi Y`, with a hidden preheader summary. If there is nothing today or
  tomorrow, no email is sent. Owner can trigger it on demand from `/admin/health` or
  `/admin/api/reminders-now`.
- **Client to complete alert** (`runIncompleteAlerts`): for a **Shop** check in that still
  has **no rental**, an email to `info@shaka-fuerte.com` at 1, 6, 12 and 24 hours after
  check in, then it stops (four at most). Each email names the client, phone, activity and
  check in time, with a "Completa il noleggio" button linking straight to that client in
  `/rental` (`?c=ID`). A counter on the client (`incomplete_notified`) avoids repeating a
  step; adding a rental removes the client from the sweep. Owner test:
  `/admin/api/incomplete-now` (add `?test=1` for a sample email).

All emails are built with table based HTML (Outlook safe), a light `color-scheme` for
dark mode and alt text on the logo. The two `/admin/health` test buttons each send a
single email that stacks every variant (all four languages for both Shop and School), to
check them all at once.

Cron trigger (`wrangler.jsonc`): `0 * * * *`, hourly. It drives the review batch, the
weekly backup (Monday 06:00 UTC), the daily health check (04:00 UTC), the staff reminder
(guarded on the local Canary hour, so it fires once a day whether midnight Canary is 00:00
UTC in winter or 23:00 UTC in summer) and the client to complete alerts (checked every
hour so the 1 hour mark is accurate).

---

## 8. Backup

Cloudflare D1 has **Time Travel**: automatic 30 day point in time recovery, built in.
That is the internal safety net.

On top, an **off platform weekly backup**:

- Every Monday 06:00 UTC the Worker exports `clients` and `rentals` to JSON and emails
  it to `info@shaka-fuerte.com` via Brevo. Subject starts with `[Backup Shaka]`. The
  attachment is a `.txt` file (JSON inside, because Brevo does not accept `.json`).
- Manual backup any time: the "Backup now" button on `/admin/health` (owner), or
  `GET /admin/api/backup-now`.
- Each successful backup records its timestamp in `health_ping`, so the health check can
  flag a stale backup.

To restore: the JSON contains every client and rental record, reimport into D1 via the
D1 console or wrangler. For a recent accidental change, prefer D1 Time Travel.

---

## 9. Monitoring

Three layers, no blind spot.

**Inside (does the system work)**
- Daily health check at 04:00 UTC: the Worker runs all checks and emails an alert to
  `info@shaka-fuerte.com` (subject `[Shaka ALLARME]`) only if something is red. It also
  pings the external heartbeat.
- Checks: D1 read and write, Brevo account and credits, presence of `BREVO_API_KEY` and
  `TURNSTILE_SECRET`, email DNS records (DKIM brevo1 and brevo2, DMARC, MX), WhatsApp
  number and info email correct on the homepage, a guard against a drop in the client
  count, the age of the last backup, and the promo seasons (red when the promo is active
  and the seasons are missing or end within 30 days).
- System status page `/admin/health` (owner): collapsible boxes with a live green/red
  panel; buttons to send a test welcome and a test review email (each one email with all
  four languages for Shop and School); a manual backup button and a manual reminder
  button; a **test data** box that inserts 5 fake clients (1 School, 4 Shop) with rentals
  in different states and no emails, and removes them again; links to the check in forms.
  Endpoints `GET /admin/api/health`, `/admin/api/seed-test`, `/admin/api/seed-clear`.

**Outside (is the site reachable)**, UptimeRobot free, three monitors, email to info@:
1. HTTP(s) on `https://shaka-fuerte.com`: site up, catches Worker down, DNS, domain,
   expired certificate, full outage.
2. Keyword on `/admin`, keyword `Shop Rentals`, alert when it EXISTS: tripwire for the
   admin becoming public if Access ever fails.
3. Keyword on `/api/settings`, keyword `hours`, alert when it does NOT exist: confirms
   the Worker (not just static files) is alive.

UptimeRobot certificate and domain expiry widgets are paid and not used: Cloudflare auto
renews the certificate, the domain has auto renew, and an actual failure trips monitor 1.

**Worst case (is the automation running)**, healthchecks.io free: an external heartbeat.
The daily run pings it; if the Worker or cron stop, the ping stops and healthchecks
alerts after 1 day plus 6 hours grace. The ping URL is the `HEALTHCHECK_URL` secret.

**Links**, GitHub Action (`.github/workflows/link-check.yml`): on every push to `main`
and every Monday, lychee scans the public pages in all 4 languages and fails (emailing
the pusher) on a broken link. Google review links, WhatsApp links and the Web3Forms
endpoint are excluded (they block or reject bots); they are covered by the health check
and the test buttons instead.

### What to do when an alert fires

- **UptimeRobot "Shaka sito" down**: the public site is unreachable. Check Cloudflare
  status and the Worker deployment, and whether the domain and DNS are fine.
- **UptimeRobot "admin protetto" incident**: the admin page is public. Check Cloudflare
  Access is still protecting `/admin`. Urgent, it exposes client data.
- **UptimeRobot "API worker" down**: the Worker is failing on API routes. Check the last
  deploy and the Worker logs in Cloudflare.
- **`[Shaka ALLARME]` email**: open `/admin/health` for the detail. A red DNS line means
  an email record changed; a red Brevo line means the key or credits; a red D1 line means
  the database; a client count drop means possible mass deletion (check and restore).
- **healthchecks alert (check is down)**: no ping arrived, the whole automation may be
  stopped. Check the Worker and the cron trigger in Cloudflare.
- **GitHub Action red**: a link is broken. Open the Actions run, see which URL and page,
  fix and push.

---

## 10. Infrastructure

**Hosting and deploy**
- Cloudflare, Workers with static assets. GitHub `fomi/shaka-website` is connected;
  pushing to `main` deploys production automatically. `perf` branch builds a preview URL
  for testing before going live (`npx wrangler preview`). No CI build step.
- The preview needs the `previews` block in `wrangler.jsonc`, otherwise the build stops
  with "missing a previews block". The preview uses the **production D1 database**: do not
  use check in, admin or rental pages from the preview URL, writes go to real data. Cron
  triggers run only in production.

**Domain**
- `shaka-fuerte.com` on Cloudflare Registrar (transferred from a SiteGround account),
  about 10 USD a year at cost, auto renew on. DNS is on Cloudflare.

**Email**
- Receiving: Google Workspace (Business Starter, annual), a dedicated org for the domain,
  Gio super admin (`admin@shaka-fuerte.com`), the working mailbox is the `info@` alias.
  MX points to Google, DKIM active, DMARC at p=quarantine.
- Sending (transactional): Brevo, from `hello@shaka-fuerte.com`, with its own domain
  authentication (DKIM records `brevo1._domainkey` and `brevo2._domainkey`) separate from
  the Google Workspace receiving setup. The health check watches these DNS records.

**DNS (on Cloudflare), the email critical records**
- MX to Google, SPF, DKIM for Google and for Brevo, DMARC. If any of these change, email
  deliverability degrades silently, which is why the daily health check verifies them.

**Google Business**
- Two listings: School (Costa Calma beach) and Shop (C.C. Botánico), each linked to the
  matching page (`/school.html`, `/shop.html`). The review links they expose are the ones
  used by the review request email.

---

## 11. Secrets and Cloudflare configuration

Secrets live only as Cloudflare Worker secrets (encrypted), never in the repo:

- `BREVO_API_KEY`: the Brevo API key (`xkeysib-...`). All emails.
- `TURNSTILE_SECRET`: the Turnstile secret key. Verifies check in submissions.
- `HEALTHCHECK_URL`: the healthchecks.io ping URL. Enables the external heartbeat.

Public, non secret config (fine in the repo): the D1 `database_id`, the Turnstile site
key, the cron expression, the review links, the Web3Forms access key.

Set a secret: Cloudflare, Workers and Pages, `shaka-website`, Settings, Variables and
Secrets, add a Secret with the exact name.

Cron logic in the `scheduled` handler of `worker.js`: the cron fires hourly and always
runs the review batch and the client to complete alerts; on Monday at 06:00 UTC it also
runs the backup; at 04:00 UTC any day it also runs the daily health check and the log
cleanup. The staff reminder runs once a day when the local Canary hour is 00 (00:00 UTC in
winter, 23:00 UTC in summer, both covered by the hourly cron).

---

## 12. Common operations

- **Change hours, closed days or holidays**: `/admin/settings`, edit, save. Live in
  seconds, no deploy. Update Google Business by hand.
- **Change discounts, minimum days, seasons or promo bar**: `/admin/promo`, edit, save. Every year,
  when you set the new season dates on GYG, add the same high season periods here and
  move "Seasons defined until" forward.
- **Backup now**: `/admin/health`, "Backup now".
- **Send the staff reminder now**: `/admin/health`, "Invia promemoria ora" (or open
  `/admin/api/reminders-now`). Sends the real email to info@ with today's data.
- **Send a test email**: `/admin/health`, enter the address, press Welcome or Review; one
  email with all languages for Shop and School arrives.
- **Generate or clear test data**: `/admin/health`, the Test data box: add 5 fake clients
  with rentals (no emails sent), or remove them.
- **See who changed a record**: `/admin/log`, search by client name or rental number,
  filter by author or action.
- **Check system status**: `/admin/health`, or `/admin/api/health` for raw JSON.
- **After any deploy**: open `/admin/health`, confirm green. Hard refresh if a change
  does not show (static files can be cached).
- **Change a contact (WhatsApp, email) on the site**: also update the `whatsapp` and
  `info_email` constants in the health block of `worker.js`, or that check goes red.
- **Restore a backup**: see section 8.
- **Preview a risky change**: first bring `perf` level with `main` (merge `main` into
  `perf`), then commit the change on `perf`, check its preview URL, then merge `perf` into
  `main`. Never test on an outdated `perf`: the preview would mix old and new files.

---

## 13. Notes and open items

- **GDPR, pre ticked consents**: the check in consents, marketing included, are pre
  ticked. A pre ticked marketing consent is weak and contestable under GDPR. To be fully
  compliant, leave marketing to be ticked by hand, and store when consent was given and
  which policy version was in force. Open decision.
- **Retention policy**: no automatic deletion of old client data yet. Define a retention
  period and prune old records automatically. To do.
- **Data subject requests**: single client deletion exists in the admin; a targeted
  export of one client's data does not. To do.
- **Processors and records**: Cloudflare, Brevo and Google are data processors. Accept
  their standard data processing agreements, and keep a short record of processing (what
  data, why, where, how long).
- **Old mail import**: mail from the previous SiteGround host was still to be imported and
  SiteGround closed only after. Verify this was completed.
- **Rental price list duplicated**: the shop price tiers live both in `js/site-data.js`
  (the public site) and copied inside `rental.html` for the auto price. If you change the
  prices on the site, update `rental.html` too, or later wire the rental page to
  `/api/settings` so there is a single source. To do.
- **Rental enhancements considered, not built**: security deposit field (held or
  returned), payment method (cash or card) for end of day cash reconciliation, a warning
  when Paid exceeds Price, and gear availability or inventory (how many units of an item
  are out on a given day, to avoid double booking). Backlog.
- **Spot guide, German text**: the DE spot page still needs a native speaker review.
- **Spot guide, results**: early January 2027, check in Search Console impressions and
  positions of `/spots`, `/es/spots`, `/it/spots`, `/de/spots` against the old spot pages
  (5,885 impressions in 3 months, positions 9 to 17).
- **Promo bar, German text**: the DE text saved in `/admin/promo` must say
  "Materialverleih am Strand", not "Strandverleih" (the code default is already fixed).
