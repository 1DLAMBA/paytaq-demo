# PayTaq Demo Host App

A **demo host backend** for the PayTaq network, built to look like a real client about to be
integrated with **Viitpay** (institution `00`). PayTaq itself is institution-agnostic and never
holds money — every payment needs a *host app* on each side. This one app plays **all three**
integration roles so you can watch a complete payment round-trip on your machine:

- **App / payer client:** a real mobile-app-style flow — stepwise onboarding (provision → PIN →
  enrol **face** or security question) and in-app payments where the payer is the authenticated
  user (`/api/app/*`). The face is uploaded at enrollment and collected again (live) at payment.
- **Acquirer / merchant POS (terminal):** the merchant + terminal + cashier identity; drives
  PayTaq's terminal endpoints to take a payment, collecting a live selfie for face accounts
  (`/api/pos/*`).
- **Issuer / bank (ledger):** owns customer accounts + balances and answers the
  `debit` / `credit` / `reversal` calls PayTaq makes (`/api/bank/*`).

Drive it with curl/Postman (import `paytaq-demo-host.postman_collection.json`). When running, it
also serves **developer docs at `/`** (the page you share with integrators — full endpoint reference,
quick start, and Postman downloads), a Postman index at `/postman`, and a health check at `/health`.
Models *Viitpay* (institution `00`) running a *Sterling Mart* POS terminal.

> **Building an integration for your own bank?** This demo hides the auth (it injects the
> institution secret and customer tokens for you). To see exactly what *your* backend must send,
> use these two resources:
> - **`paytaq-direct.postman_collection.json`** — a second Postman collection that hits PayTaq
>   directly (`:8000`) with the **real** `X-Institution-*` headers and Bearer-token flow.
> - **`../paytaq-backend/BANK_INTEGRATION.md`** — the full institution integration guide.

> Dev only: no auth on the host endpoints; the caller uploads its own selfie image (no camera).
> Face steps need the faceMatch service on `:8001`. State **persists** to `.state.json`, so
> restarts keep accounts (delete that file or `POST /api/pos/reset` to start clean). Nothing here
> touches `paytaq-backend/`.

---

## The contracts it speaks

**A — Provision + setup (host → PayTaq)** so payer/merchant exist on the network
- `POST /institution/provision-user` (`X-Institution-Code`, `X-Institution-Secret`) → `paytaq_id` + token
- with the token, enrol a **secondary factor**: either
  - **Face:** `POST /paytaq/setup/selfie` (multipart `selfie` image) — sets `security_method=face`, or
  - **Question:** `GET /paytaq/setup/questions` → `POST /paytaq/setup/security-question`
- and `POST /paytaq/setup/pin`. A profile is face **or** question (whichever was set last).

**B1 — In-app payment (payer = authenticated user → PayTaq)**
- `GET /paytaq/lookup?paytaq_id=` → masked payee name
- `POST /paytaq/pay` `{ receiver_paytaq_id, amount, pin, reason, reference, live_selfie_base64 | security_answer }`

**B2 — Terminal payment (POS → PayTaq)**
- `POST /paytaq/terminal/session` `{ receiver_paytaq_id (merchant), amount (NGN), reason }`
- `GET /paytaq/terminal/lookup?paytaq_id=` → masked payer name
- `POST /paytaq/terminal/pay` `{ session_token, sender_paytaq_id, pin, reference, live_selfie_base64 | security_answer }`

**C — Move money (PayTaq → this app's ledger)**
- `POST /api/bank/debit` `{ account, amount (kobo), reference }` → `{ success, bank_reference }`
- `POST /api/bank/credit` same shape · `POST /api/bank/reversal` `{ reference }`
- `account` is the `bank_reference_id` we set when provisioning.

The demo forwards uploaded selfies straight to PayTaq's existing endpoints: enrollment as a
multipart file to `setup/selfie`, and the live selfie at payment as `live_selfie_base64`.

---

## Run order

**1. Install + start this app** (default port `4000`)
```bash
cd demo-host-app
npm install
npm start
```

**2. Wire PayTaq to call this app for Viitpay (code 00) money movement.**
In `paytaq-backend/.env` add:
```
PAYTAQ_BANK_00_DRIVER=http
PAYTAQ_BANK_00_URL=http://localhost:4000/api/bank
PAYTAQ_BANK_00_AUTH=none
```
(These keys already exist in `config/paytaq.php`.)

**3. Start PayTaq** (seeded, so institution `00` exists), then restart it after the .env change:
```bash
cd paytaq-backend
php artisan migrate --seed   # first time only
php artisan serve            # http://localhost:8000
```

**4. Start the faceMatch service** (required for face enrollment/verification):
```bash
cd faceMatch && uvicorn main:app --reload --port 8001
```

Make sure this app and PayTaq agree on the institution: defaults are code `00` /
`viitpay-dev-secret` (a fresh PayTaq install; if the target PayTaq sets `PAYTAQ_VIITPAY_SECRET`,
use that value). Override with `INSTITUTION_CODE` / `INSTITUTION_SECRET` env vars if needed.

---

## Curl walkthrough (the full round-trip)

```bash
H='-H Content-Type:application/json'

# 1) Provision the MERCHANT (receives money) — provision only.
curl -s $H -X POST localhost:4000/api/pos/customers \
  -d '{"name":"Sterling Mart","phone":"08010000001","role":"merchant"}'

# 2) Provision + fully set up a PAYER (PIN + security answer), opening balance ₦5,000.
#    securityQuestionId is required — the payer must choose WHICH question their answer is for,
#    like a real enrollment. Omit it (or send an unknown id) to get the list back:
curl -s $H -X POST localhost:4000/api/pos/customers \
  -d '{"name":"Adaeze Nwosu","phone":"08020000002","role":"payer","openingNaira":5000,"pin":"123456","securityAnswer":"blue"}'
# → HTTP 422 { "paytaq_body": { "available_questions": [ { "id": 1, "question_text": "..." }, ... ] } }
#    Pick an id from that list and resend:
curl -s $H -X POST localhost:4000/api/pos/customers \
  -d '{"name":"Adaeze Nwosu","phone":"08020000002","role":"payer","openingNaira":5000,"pin":"123456","securityQuestionId":3,"securityAnswer":"blue"}'
# → note the returned paytaq_id, e.g. adaeze-k7-0002-PTQ (plus security_question_id + security_question_text)

# 3) Charge ₦1,500 from the payer at the terminal. Use the payer's paytaq_id from step 2.
curl -s $H -X POST localhost:4000/api/pos/charge \
  -d '{"payerPaytaqId":"adaeze-k7-0002-PTQ","amountNaira":1500,"reason":"goods","pin":"123456","securityAnswer":"blue"}'
# → { reference, status:"successful", amount_naira:1500, payer_masked:"Ad*** Nw***", ... }

# 4) See balances + ledger: payer −₦1,500, merchant +₦1,500.
curl -s localhost:4000/api/pos/state

# 5) Force a credit failure → PayTaq reverses; payer ends unchanged.
curl -s $H -X POST localhost:4000/api/pos/config/fail -d '{"credit":true}'
curl -s $H -X POST localhost:4000/api/pos/charge \
  -d '{"payerPaytaqId":"adaeze-k7-0002-PTQ","amountNaira":1500,"reason":"goods","pin":"123456","securityAnswer":"blue"}'
curl -s localhost:4000/api/pos/state   # ledger shows debit then reversal
curl -s $H -X POST localhost:4000/api/pos/config/fail -d '{"credit":false}'

# Reset everything (clears .state.json too):
curl -s -X POST localhost:4000/api/pos/reset
```

The `npm start` console prints every ledger call and POS action, so you can watch the debit and
credit land back on this app as PayTaq processes the charge.

### Real app flow with face (stepwise onboarding → app payment)

Uses `/api/app/*`. Bring your own face photo (any real, front-facing JPEG/PNG). Upload the **same**
face at enrollment and at payment to match; a **different** face is declined.

```bash
H='-H Content-Type:application/json'
FACE=/path/to/your/face.jpg          # a real face photo you provide

# 1) Register a merchant to receive.
curl -s $H -X POST localhost:4000/api/app/onboard/provision \
  -d '{"name":"Sterling Mart","phone":"08010000001","role":"merchant"}'   # note its paytaq_id

# 2) Onboard a payer, step by step (like a real app).
curl -s $H -X POST localhost:4000/api/app/onboard/provision \
  -d '{"name":"Femi Okoro","phone":"08020000010","role":"payer","openingNaira":6000}'  # note PAYER paytaq_id
curl -s $H -X POST localhost:4000/api/app/onboard/pin \
  -d '{"paytaqId":"PAYER","pin":"123456"}'

# 3) Enrol the reference face (upload). Sets security_method=face.
curl -s -X POST localhost:4000/api/app/onboard/face \
  -F "paytaqId=PAYER" -F "selfie=@$FACE;type=image/jpeg"

# 4) Check onboarding progress.
curl -s "localhost:4000/api/app/onboard/status?paytaqId=PAYER"   # has_pin, has_face, security_method

# 5) Pay in-app, collecting the LIVE selfie. Same face → successful.
curl -s -X POST localhost:4000/api/app/pay \
  -F "payerPaytaqId=PAYER" -F "receiverPaytaqId=MERCHANT" \
  -F "amountNaira=1500" -F "reason=transfer" -F "pin=123456" \
  -F "selfie=@$FACE;type=image/jpeg"
# A DIFFERENT face here → 422 SECURITY_CHECK_FAILED, no debit.

# 6) Same face works at the POS too (terminal collects the live selfie):
curl -s -X POST localhost:4000/api/pos/charge \
  -F "payerPaytaqId=PAYER" -F "amountNaira=800" -F "reason=goods" -F "pin=123456" \
  -F "selfie=@$FACE;type=image/jpeg"
```

> Selfies can also be sent as `selfie_base64` in a JSON body instead of a file field.
> Face accounts pay with a selfie; question accounts pay with `securityAnswer` — the demo enforces
> the account's method.

---

## Endpoint reference

**App / payer client (`/api/app/*`)**
| Method | Path | Purpose |
|---|---|---|
| POST | `/api/app/onboard/provision` | Register a `payer`/`merchant` on the network → `paytaq_id` |
| POST | `/api/app/onboard/pin` | Set the 6-digit PIN |
| POST | `/api/app/onboard/face` | Enrol face — upload `selfie` file or `selfie_base64` |
| POST | `/api/app/onboard/security-question` | Alternative factor (send blank id to list questions) |
| GET  | `/api/app/onboard/status` | `?paytaqId=` — has_pin / has_face / security_method |
| GET  | `/api/app/onboard/questions` | `?paytaqId=` — PayTaq's question list |
| POST | `/api/app/lookup` | `{ payerPaytaqId, paytaqId }` — masked payee name |
| POST | `/api/app/pay` | In-app payment; upload live `selfie` (face) or `securityAnswer` (question) |

**POS / admin (you drive)**
| Method | Path | Purpose |
|---|---|---|
| POST | `/api/pos/customers` | One-call wrapper: provision + setup a `payer` (`securityMethod` `question`|`face`, upload `selfie` for face) or `merchant` |
| POST | `/api/pos/charge` | Full terminal flow (session → lookup → pay); upload `selfie` for face accounts |
| GET  | `/api/pos/terminal` | Merchant/terminal/cashier identity (POS home data) |
| GET  | `/api/pos/transactions` | Local receipts |
| GET  | `/api/pos/accounts` | Accounts + balances |
| GET  | `/api/pos/state` | Everything (config, fail flags, accounts, ledger, receipts) |
| POST | `/api/pos/config/fail` | Toggle `{debit,credit,reversal}` failure simulation |
| POST | `/api/pos/reset` | Clear all state (also deletes `.state.json`) |

**Bank / ledger (PayTaq drives — you normally don't call these directly)**
| Method | Path | Purpose |
|---|---|---|
| POST | `/api/bank/debit` | Debit a payer account (kobo) |
| POST | `/api/bank/credit` | Credit a payee account (kobo) |
| POST | `/api/bank/reversal` | Reverse all postings for a reference |

## Config (env vars)
| Var | Default |
|---|---|
| `PORT` | `4000` (Render sets this automatically) |
| `PAYTAQ_BASE_URL` | `http://localhost:8000/api` |
| `PAYTAQ_DOCS_URL` | derived from `PAYTAQ_BASE_URL` (host minus `/api`) — PayTaq's `/docs` + `/integration` |
| `INSTITUTION_CODE` | `00` |
| `INSTITUTION_SECRET` | `viitpay-dev-secret` (must match the target PayTaq's `PAYTAQ_VIITPAY_SECRET`) |
| `MERCHANT_NAME` | `Sterling Mart Ltd.` |
| `TERMINAL_ID` | `A12` |
| `CASHIER` | `Tola Adeyemi` |
| `SANDBOX_OPENING_NAIRA` | `100000` (float for ledger accounts auto-opened on debit) |
| `STATE_FILE` | `./.state.json` (point at a mounted disk to persist across redeploys) |

---

## Run with Docker (compose)

```bash
cd demo-host-app
docker compose up -d --build     # app on http://localhost:4000
```

Runs the same image Render deploys. State persists in a named volume
(`STATE_FILE=/data/state.json`); `PAYTAQ_BASE_URL` defaults to the host's `:8000`
(artisan serve or the backend compose stack). If PayTaq itself runs in Docker, point its
Viitpay driver at `http://host.docker.internal:4000/api/bank` — see the comment block in
`docker-compose.yml`. For code iteration, prefer `npm run dev` on the host.

## Deploy to Render (Docker)

Docker-ready: `Dockerfile`, `.dockerignore`, and a `render.yaml` Blueprint are included. It
listens on `PORT` (Render injects it), trusts the proxy, and exposes `GET /health` for the
platform health check.

**Full step-by-step guide: [`DEPLOY_TO_RENDER.md`](DEPLOY_TO_RENDER.md)** — push to GitHub →
create the Blueprint → fill `PAYTAQ_BASE_URL` / `PAYTAQ_DOCS_URL` / `INSTITUTION_SECRET` →
wire paytaq-web's `PAYTAQ_BANK_00_*` vars back at this app → verify the round-trip.
