# Deploying the Demo Host App to Render (free, no card)

Single Docker web service. **No application code changes** — only the deploy
files (`Dockerfile`, `.dockerignore`, `render.yaml`) are involved. There is no
database: all state (accounts, balances, ledger, receipts) lives in a JSON file
(`STATE_FILE`), which is ephemeral on the free tier — fine for a demo.

This app is the *counterparty* to the already-deployed PayTaq backend
(`DEPLOY_TO_RENDER.md` in `paytaq-backend/`): it plays the payer app, the
merchant POS, and the issuing bank ledger. Deploying it gives you a full
payment round-trip in the cloud with nothing running on your machine.

Architecture (all card-free):

| Piece | Where | Cost |
|---|---|---|
| Demo host (Node/Express) | Render free web service | free (spins down ~15 min idle) |
| PayTaq backend | already deployed (`paytaq-web` on Render) | free |
| State | `.state.json` inside the container | ephemeral (Render Disk optional) |

---

## 1. Push this folder to GitHub

Either as its **own repo** (simplest):
```bash
cd demo-host-app
git init
git add .
git commit -m "PayTaq demo host app"
git remote add origin git@github.com:1DLAMBA/paytaq-demo-host.git
git push -u origin main
```

…or as a **folder inside an existing repo** — then uncomment
`rootDir: demo-host-app` in `render.yaml` so Render builds from this directory.

## 2. Create the Render service from the Blueprint

1. Log in at https://render.com → **New +** → **Blueprint** → select the repo.
2. It reads `render.yaml` and proposes the `paytaq-demo-host` service.
3. When prompted, fill the `sync: false` env vars:
   - `PAYTAQ_BASE_URL` = `https://<your-paytaq-web>.onrender.com/api`
   - `PAYTAQ_DOCS_URL` = `https://<your-paytaq-web>.onrender.com`
   - `INSTITUTION_SECRET` = the Viitpay (institution 00) secret of the PayTaq deployment
     you're pointing at — i.e. whatever its `PAYTAQ_VIITPAY_SECRET` env var is set to.
     A fresh local install with no env override defaults to `viitpay-dev-secret`.
4. **Apply** → Render builds the Dockerfile and deploys. Health check hits
   `/health`. PORT is injected by Render — never set it.

## 3. Wire PayTaq back to this app (the step that makes money move)

PayTaq must know where Viitpay's (institution `00`) ledger lives so its
debit/credit/reversal calls land here. On the **paytaq-web** service in the
Render dashboard → **Environment** tab, add:

```
PAYTAQ_BANK_00_DRIVER=http
PAYTAQ_BANK_00_URL=https://<your-demo-host>.onrender.com/api/bank
PAYTAQ_BANK_00_AUTH=none
```

Save → paytaq-web redeploys. (These keys already exist in
`paytaq-backend/config/paytaq.php` — no code change.)

## 4. Verify

- `https://<your-demo-host>.onrender.com/health` → `{"status":"ok"}`
- `https://<your-demo-host>.onrender.com/` → the integrator docs page
- Run the README curl walkthrough against the hosted URL (swap
  `localhost:4000` for your Render URL): provision a merchant, provision a
  payer, charge ₦1,500, then check `/api/pos/state` — payer −₦1,500,
  merchant +₦1,500, with the debit/credit visible in the ledger.

First request after idle takes 30–60s (cold start). A full charge needs
**both** services awake — hit PayTaq's `/up` first to warm it, then charge.

---

## Known limitations (by design, for now)

- **Ephemeral state** — `.state.json` resets on every deploy/restart on the
  free plan. To persist, attach a **Render Disk** and set
  `STATE_FILE=/data/state.json` (the image pre-creates `/data` writable).
- **Spin-down** — cold starts after ~15 min idle, on both this app and
  paytaq-web; the first round-trip after a quiet spell may time out once —
  retry after warming both.
- **No auth on host endpoints** — dev-only demo; don't point real money at it.
