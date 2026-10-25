# AL Amine Confirmation — ready-to-deploy site

Landing page (`/`), merchant + team console (`/app`), API on Netlify Functions, data in Postgres (Neon).
**The only setting you must provide is `DATABASE_URL`.** The four accounts are already prepared in `seed-users.json`.

## First sign-in accounts
| Who | Login | Role |
|---|---|---|
| Owner | `owner` | everything |
| Confirmer 1 / 2 / 3 | `confirmer1` / `confirmer2` / `confirmer3` | own dashboard + shared call queue |

Temporary passwords were given to you separately. Everyone is **forced to choose a new password at first sign-in**.
To use real names/logins and new temporary passwords: `node tools/make-seed.cjs "Aymen=owner" "Sara=sara" "Karim=karim" "Yacine=yacine"` (prints passwords once, rewrites `seed-users.json`) — do this **before the first deploy**. Seeding only happens while the users table is empty.

## Deploy (about 10 minutes)
1. **GitHub**: create a **private** repository and upload this folder (the seed file holds password hashes).
2. **Neon** (neon.tech, free): create a project, copy the connection string (`postgresql://…?sslmode=require`).
3. **Netlify**: Add new site → Import from GitHub → pick the repo. Build settings are read from `netlify.toml`.
   Site configuration → Environment variables → add `DATABASE_URL` = your Neon string. Deploy.
4. Open `https://YOUR-SITE.netlify.app/api/health` → should show `ok`.
5. Open `/app`, sign in as `owner`, set your password. Settings → Accounts: create a login for each merchant (they get their own dashboard, seeing only their data).

## Go-live checklist
- [ ] `/api/health` is ok
- [ ] Owner and 3 confirmers changed their passwords
- [ ] Add a real merchant, give them the login; place a test order from their side
- [ ] Merchant → Connections: paste Google Sheet link (share "anyone with link can view") or Shopify secret/webhook
- [ ] Carriers: owner → Merchants → Connections. Yalidine needs the merchant's API ID + token (from their Yalidine account → API). ZR Express needs the merchant's token + key (from their ZR/Procolis account). Then use **Test a carrier** with one real tracking number: it shows the carrier's answer and whether it is recognised as delivered/returned. Do this once per carrier before relying on automatic delivery checks.
- [ ] Custom domain (Netlify → Domain management); HTTPS is automatic

## Operations
- Scheduled jobs: Google Sheets every 5 min, carrier status every 10 min.
- Forgot a password: owner → Settings → Accounts → Reset (user must pick a new one).
- Tests: `npm install && npm test`; local preview with in-memory data: `node test/dev.cjs` (http://localhost:8888, owner@x.dz / ownerpass123).

## Capacity
Designed for 300 merchants. Measured with 45k orders: team first load ≈ 8 s, tabs under 0.7 s. Ceiling ≈ 3,000 orders/day before server-side aggregation is needed. Neon/Netlify free plans will be outgrown at that scale. The console lists the last 30 days plus open/unbilled orders.

## Carrier connections: what is verified
- Yalidine: `GET https://api.yalidine.app/v1/parcels/{tracking}`, headers `X-API-ID` / `X-API-TOKEN`, status from `data[0].last_status`.
- ZR Express (Procolis): `POST https://procolis.com/api_v1/lire`, headers `token` / `key`, body `{"Colis":[{"Tracking":"..."}]}`, record `Colis[0]`.
- Both request shapes match the open-source CourierDZ client (MIT). I could not open the carriers' own documentation, and the name of the ZR status field is not documented in what I found; the site looks for Situation / Statut / Etat. If "Test a carrier" shows "no status found", send me its field list and I will pin the right one.
- Other carriers: use the "custom URL" section (status URL with `{tracking}`, headers JSON, status field path).

## Customer confirmation link (WhatsApp one-tap)
In the call queue, once a call is started, **Send confirm link** opens WhatsApp with a private link (`/c/...`). The customer taps Confirm, Cancel or Call me; the order updates and the action is logged as "customer". The link works once the order is no longer open, and shows only store, product and amount. Links are signed with a secret generated on first use (kept in the database, never exposed).

## Other tools in Settings
- **Payment details** (CCP / RIP / BaridiMob) print on every statement.
- **Blocked phone numbers**: orders from these numbers get a red "Blocked number" flag. Only staff and the owner see this list; merchants never receive it.
- **Export all data** and **Anonymise old personal data** (the privacy policy promises anonymisation after 12 months: run it periodically).
- `/terms.html` and `/privacy.html` are drafts: have a local lawyer review them before relying on them.


## New in this version
- Merchants sign in at `/merchant`; the team signs in at `/app` (the server refuses the wrong door).
- Public order form per merchant (`/f/...`), generic store webhook (`/webhooks/generic/...`, works with WooCommerce, YouCan and plain JSON), CSV import, all linked from the merchant dashboard ("Order channels").
- Self signup on the landing page with free trial orders (default 20) and referral links. Owner grants referral bonus orders by hand.
- Risk badge on orders, response-time (SLA) card and capacity alert, upsell offer per merchant, weekly report per merchant, donut charts.
- Nightly backup (kept 7 days, in the database) + full download and restore from Settings.
- Testimonials and live numbers on the landing page appear only when real data exists (Settings > testimonials; 100+ delivered orders).

## Scale: 100,000+ orders a month, with full history
- Every order is kept forever in Postgres. Browsers only load a working set (open orders, in-transit, awaiting verification/billing, plus the last 2 days for confirmers, 3 for the owner, 14 for merchants). Older orders are found with "Search full history" (phone, reference, tracking, name start).
- Dashboards' long-range numbers come from `/api/stats` (computed in the database). Statements are built in the database by `/api/billing/statement` and cut into invoices of 500 lines.
- Tested on 300,000 orders (3x the target): confirmer first load ~2 s, merchant ~0.1 s, phone search ~4 ms, order creation with fraud flags ~3 ms. Issue invoices at least weekly to keep the owner's first load small.
- Needs a paid Neon plan once storage passes the free tier (about 1 KB per order, so ~1.2 GB a year at 100k/month) and Netlify Pro for heavier traffic.

## Languages, Search Console and Analytics
- Arabic is `/`, French `/fr/`, English `/en/` (real pages with hreflang). Optional Netlify variables: `SITE_URL` (custom domain), `GSC_TOKEN` (Search Console HTML-tag token), `GA_ID` (GA4 Measurement ID, loads only after the visitor accepts). Leave them unset to keep everything off.
- Agents can tag orders with 31 situations (call screen and order drawer); tags feed the risk level and can be filtered in Orders.
