# klausum-otp

The login-code service behind [Klausum](https://klausum.study). It sends 6-digit codes by email or SMS, checks
authenticator-app codes, and can confirm a phone number through Telegram or WhatsApp without sending an SMS at all.

I built it because every OTP provider I looked at either charged per message or wasn't usable from Ghana. This one
runs on Cloudflare Workers and D1, sends email through Resend (with AhaSend as a backup), and sends SMS from an
old Android phone. All of that fits in free plans. MIT licensed.

Running at https://otp.klausum.study ([health check](https://otp.klausum.study/health)).

## What it does

- Codes come from `crypto.getRandomValues`, are stored only as HMAC hashes, expire after 5 minutes, work once,
  and lock after 5 wrong tries
- Rate limits per person, per IP and per app
- Turns away throwaway email addresses (a list of 10,000+ temp-mail domains) and domains with no mail server
- SMS goes out through [SMSGate](https://sms-gate.app) on an Android phone, encrypted end to end. If the phone is
  offline the code goes by email instead
- Phone checks without SMS: the user shares their contact with a Telegram bot, or sends a code to a WhatsApp number.
  Details in [docs/PHONE-CHECK.md](docs/PHONE-CHECK.md)
- Authenticator (TOTP) setup with a QR code. Secrets are encrypted and a code can't be reused
- Android SMS Retriever format, so Android apps can fill the code in by themselves
- An admin page at `/admin` for keys, logs, providers and blocklists. It works on a phone
- Tests for every security rule (`npm test`). What they cover is in [docs/SECURITY.md](docs/SECURITY.md)

From Accra, send and verify both come back in about 150 ms. Most of that is the trip to the database in Europe,
since Cloudflare has no free database region in Africa yet.

## Using it

You need an API key. `kotp_live_…` keys really send. `kotp_test_…` keys do everything except send, which is what
you want while building. Call it from your server only, never from a browser or app, because the key is a secret.

```ts
// client in packages/sdk, no dependencies
import { createOtpClient } from "@klausum/otp";

const otp = createOtpClient({ apiKey: process.env.KLAUSUM_OTP_KEY! });

const { requestId, resendAfter } = await otp.sendOtp({
  channel: "email",
  to: "ama@example.com",
  endUserIp: req.headers["cf-connecting-ip"], // so the per-IP limit is per user, not per server
});

const result = await otp.verifyOtp({ requestId, code: "482913" });
if (result.valid) {
  // log them in
}
```

Or with curl:

```bash
curl -X POST https://otp.klausum.study/v1/otp/send   -H "Authorization: Bearer kotp_test_YOUR_KEY" -H "Content-Type: application/json"   -d '{"channel":"email","to":"ama@example.com"}'
```

Keep `requestId` on your server, tied to the email it was sent to. Otherwise someone could get a code for their
own address and use it to sign in as someone else. Klausum does this in `src/routes/api/auth-code.ts`.

For the code screen, use `<input autocomplete="one-time-code" inputmode="numeric">` so phones offer to paste the
code, and show a 30-second countdown from `resendAfter` before allowing "send again".

## How it's put together

```
your backend ──HTTPS──▶ Cloudflare Worker (Hono, Web Crypto)
                          ├─ D1: hashed codes, encrypted recipients, rate counters, logs
                          ├─ email: Resend, falls back to AhaSend
                          ├─ SMS: SMSGate phone, falls back to email
                          ├─ phone checks: Telegram bot, WhatsApp webhook
                          └─ cron: cleanup 03:17 UTC, self-check every 15 min, daily summary 08:00 UTC
```

`/send` saves the request in one D1 batch, answers `202` straight away and delivers in the background.
`/verify` is one D1 batch too.

| Path | What's in it |
|---|---|
| `src/routes.ts` | `/v1/otp/*` send, verify, resend, status |
| `src/totp-routes.ts`, `src/totp.ts` | `/v1/totp/*` enroll, verify |
| `src/delivery.ts`, `src/email.ts`, `src/sms.ts` | providers, fallback, templates |
| `src/email-check.ts`, `src/disposable-domains.ts` | throwaway-email and MX checks |
| `src/ratelimit.ts` | rate limit counters |
| `src/phone.ts` | Telegram/WhatsApp phone checks and their webhooks |
| `src/admin.ts`, `src/stats.ts`, `src/monitor.ts` | admin API, stats, alerts |
| `src/assistant*.ts`, `src/handbook.ts` | the optional helper in the admin page |
| `web/` | website and admin page (React + Vite) |
| `packages/sdk` | the `@klausum/otp` client |
| `migrations/` | D1 schema |

## API reference

All `/v1` requests: `Authorization: Bearer <api key>`, JSON body. Unknown fields → `400`.

### `POST /v1/otp/send`
```json
{ "channel": "email" | "sms", "to": "ama@example.com", "purpose": "login", "locale": "en", "fallback_email": "(sms only) ama@example.com" }
```
Optional header `X-End-User-IP: <your user's IP>`.
`202` → `{ "request_id": "otp_…", "channel": "email", "expires_in": 300, "resend_after": 30 }`
Errors: `400 invalid_request` · `400 email_not_allowed` (`reason`: `disposable` | `no_mailbox`) · `401 unauthorized` · `403 origin_not_allowed` · `429 rate_limited` (+ `Retry-After`).
Phones: local Ghana numbers are fine (`0241234567` → `+233241234567`).

### `POST /v1/otp/verify`
```json
{ "request_id": "otp_…", "code": "482913" }
```
`200` → `{ "valid": true }` or `{ "valid": false, "reason": "invalid_code" | "expired" | "too_many_attempts", "attempts_left": 3 }`. `429` after 10 tries per person per 10 minutes.

### `POST /v1/otp/resend`
`{ "request_id": "otp_…" }` → same as send (new `request_id`; the old code stops working).

### `GET /v1/otp/status/:request_id`
`{ "request_id", "channel", "status": "queued" | "sent" | "delivered" | "failed", "provider" }`

### `POST /v1/totp/enroll`
`{ "user_ref": "user-123", "issuer": "Klausum" }` → `201 { "secret", "otpauth_url", "qr_svg" }`. A user who has already confirmed an authenticator gets `409 already_enrolled`.

### `POST /v1/totp/verify`
`{ "user_ref": "user-123", "code": "123456" }` → `{ "valid": true }` / `{ "valid": false, "reason": "invalid_code" }`. ±30 s drift; a code can't be used twice.

### `POST /v1/phone/start`
`{ "method": "telegram" | "whatsapp" }` → `201 { "request_id": "pc_…", "method", "link", "expires_in": 600 }`; WhatsApp also returns `"code"` and `"message"`.
Open `link` for the user. Errors: `400 method_unavailable` (that method isn't set up) · `429 rate_limited`.

### `GET /v1/phone/status/:request_id`
`{ "status": "pending" | "expired" }` or `{ "status": "verified", "phone": "+233241234567" }`. Poll every few seconds.

### `POST /v1/email/notify`
Sends one plain notification email (for example a study reminder), with one-click unsubscribe. Body: `{to, category, subject, preheader?, heading, paragraphs[1-5], button:{label,url}, unsubscribe_url, footer?}`. Links must be `https` and on the app's allowed origins. No images and no tracking. Off by default. The owner turns it on per app with a daily cap (see RUNBOOK §11). Returns `202`, `403 notify_disabled` or `429 daily_budget_used`. Test keys return a preview and send nothing.

### Admin (`Authorization: Bearer <ADMIN_TOKEN>`)
`POST /admin/apps` `{ "name": "my-app", "display_name": "My App", "allowed_origins": ["https://my.app"], "daily_cap": 300, "otp_ttl_seconds": 300, "sms_app_hash": "FA+9qCX9VSu", "mode": "live" | "test" }` → the key, **shown once**. `GET /admin/apps`, `GET /admin/stats`.

### Other
`GET /health` → `{ "ok": true }` · `GET /admin` → control room (email code + authenticator) · `/dashboard` redirects there.

---

## Running your own copy

You need: Node.js 20+, a free Cloudflare account, a domain on Cloudflare DNS, and a free Resend account.

```bash
git clone <this repo> && cd klausum-otp && npm ci && npm --prefix web ci && npm run build:web
npx wrangler login
npx wrangler d1 create klausum-otp            # paste the database_id into wrangler.jsonc
npx wrangler d1 migrations apply klausum-otp --remote
```

Edit `wrangler.jsonc`: your domain in `routes`, your sender in `vars.EMAIL_FROM`. Then set secrets
(generate random ones with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`):

```bash
npx wrangler secret put OTP_PEPPER
npx wrangler secret put TOTP_KEY
npx wrangler secret put ADMIN_TOKEN
npx wrangler secret put RESEND_API_KEY      # resend.com → add your sending domain → API key (sending access)
# optional: AHASEND_API_KEY (+ AHASEND_ACCOUNT_ID in vars)
# optional SMS: SMSGATE_USER, SMSGATE_PASS, SMSGATE_PASSPHRASE (or TEXTBEE_API_KEY, TEXTBEE_DEVICE_ID)
# optional control room: ADMIN_EMAIL, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, GEMINI_API_KEY
# optional phone checks: TELEGRAM_WEBHOOK_SECRET (+ TELEGRAM_BOT_USERNAME in vars),
#   WHATSAPP_APP_SECRET, WHATSAPP_VERIFY_TOKEN (+ WHATSAPP_NUMBER in vars), see docs/PHONE-CHECK.md
npx wrangler deploy
```

Create your first app and key:

```bash
curl -X POST https://YOUR-DOMAIN/admin/apps -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" -d '{"name":"my-app","display_name":"My App"}'
```

Everything stays on free tiers: Workers 100 000 requests/day, D1 100 000 row writes/day, Resend 100 emails/day
(3 000/month), AhaSend 1 000/month, Gemini free tier for the assistant. Telegram and incoming WhatsApp messages are free. These limits change, so I re-check them monthly in `docs/RESEARCH.md`.

## Development

```bash
npm test                    # all tests (local D1, no network)
npm run typecheck
npm run bench               # latency benchmark with a kotp_test_ key (sends nothing)
npm run update:disposable   # refresh the throwaway-email list (monthly)
```

Secrets for local dev go in `.dev.vars` (git-ignored). Never commit keys.

## Docs
Operations: [RUNBOOK](docs/RUNBOOK.md) · [MAINTENANCE](docs/MAINTENANCE.md) · [ROTATION](docs/ROTATION.md) · [RESTORE](docs/RESTORE.md) · [SMS phone](docs/SMS-PHONE.md) · [Phone check](docs/PHONE-CHECK.md)
Reference: [SECURITY](docs/SECURITY.md) · [RESEARCH](docs/RESEARCH.md)
Policies: [TERMS](TERMS.md) · [PRIVACY](PRIVACY.md) · [ABUSE](ABUSE.md) · [LICENSE](LICENSE) (MIT)

## Admin page

`https://<your domain>/admin`. You sign in with an email code sent to `ADMIN_EMAIL` and your authenticator app.
Set the authenticator up once with `POST /admin/owner-totp/enroll` (Bearer `ADMIN_TOKEN`).

It shows today's codes and delivery rate, how much of each free quota is left, the last 30 days of delivery logs
(without recipients), and lets you create and rotate keys, pause apps, reorder email providers and block phones,
emails, domains or IPs.

There's an optional helper on the page that uses a free Gemini key (`GEMINI_API_KEY`). It reads stats and the
handbook to explain problems. It only does harmless things by itself, like running the self-check or blocking an
abuser. Anything bigger waits for you to approve it. Emails, phone numbers and keys are stripped out before
anything is sent to Gemini.

There's also a CLI: `npm run admin -- help`.
