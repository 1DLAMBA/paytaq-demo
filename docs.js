// Self-contained developer docs page for the demo host app, served as HTML at `/`.
// No dependencies, no build step. `renderDocsPage(baseUrl)` injects the live base URL so every
// example is copy-paste-ready against whatever host the demo is deployed on.
import { config } from './config.js';

const groups = [
  {
    id: 'app',
    title: 'App (payer client)',
    blurb:
      'A real mobile-app-style flow. Onboard a customer step by step, then pay in-app as that customer. ' +
      'Face is uploaded at enrollment and again (live) at payment.',
    endpoints: [
      { m: 'POST', p: '/api/app/onboard/provision', body: '{ "name", "phone", "role"?, "openingNaira"? }', note: 'Step 1 — register the customer on the network. Returns paytaq_id. role defaults to "payer" ("merchant" just receives).' },
      { m: 'POST', p: '/api/app/onboard/pin', body: '{ "paytaqId", "pin" }', note: 'Step 2 — set the 6-digit PIN.' },
      { m: 'POST', p: '/api/app/onboard/face', body: 'multipart: paytaqId + selfie (file)  ·  or JSON { paytaqId, selfie_base64 }', note: 'Step 3a — enrol the reference face. Sets the account to face verification.' },
      { m: 'POST', p: '/api/app/onboard/security-question', body: '{ "paytaqId", "securityQuestionId", "securityAnswer" }', note: 'Step 3b — alternative factor. Send a blank/unknown id to get the question list back under available_questions.' },
      { m: 'GET', p: '/api/app/onboard/status?paytaqId=', note: 'Onboarding progress: security_method, has_pin, has_face.' },
      { m: 'GET', p: '/api/app/onboard/questions?paytaqId=', note: 'PayTaq security-question list (id + text).' },
      { m: 'POST', p: '/api/app/lookup', body: '{ "payerPaytaqId", "paytaqId" }', note: 'Look up a payee (masked name), performed as the payer.' },
      { m: 'POST', p: '/api/app/pay', body: 'multipart or JSON: { payerPaytaqId, receiverPaytaqId, amountNaira, reason?, pin, reference? } + selfie (face) OR securityAnswer (question)', note: 'In-app payment. Upload the live selfie for face accounts; send securityAnswer for question accounts.' },
    ],
  },
  {
    id: 'pos',
    title: 'POS / Admin (terminal)',
    blurb: 'The merchant terminal you drive, plus admin helpers. Terminal charges collect a live selfie for face accounts.',
    endpoints: [
      { m: 'GET', p: '/api/pos/terminal', note: 'Merchant / terminal / cashier identity (POS home data).' },
      { m: 'POST', p: '/api/pos/customers', body: 'JSON or multipart: { name, phone, role?, openingNaira?, pin, securityMethod: "question"|"face", securityQuestionId?, securityAnswer? } + selfie (face)', note: 'Convenience wrapper: provision + full setup in one call.' },
      { m: 'POST', p: '/api/pos/charge', body: 'multipart or JSON: { payerPaytaqId, amountNaira, reason?, pin, reference? } + selfie (face) OR securityAnswer (question)', note: 'Full terminal flow: session → lookup → pay. PayTaq then debits/credits back on /api/bank.' },
      { m: 'GET', p: '/api/pos/transactions', note: 'Local receipts.' },
      { m: 'GET', p: '/api/pos/accounts', note: 'Accounts + balances.' },
      { m: 'GET', p: '/api/pos/state', note: 'Everything: config, fail flags, accounts, ledger, receipts.' },
      { m: 'POST', p: '/api/pos/config/fail', body: '{ "debit"?, "credit"?, "reversal"? }', note: 'Toggle simulated bank failures (test the reversal path).' },
      { m: 'POST', p: '/api/pos/reset', note: 'Wipe all state (also deletes .state.json).' },
    ],
  },
  {
    id: 'bank',
    title: 'Bank Ledger (PayTaq calls these)',
    blurb:
      'The issuer/ledger contract. PayTaq calls these on the demo to move money — this is the half YOUR bank implements. ' +
      'Amounts are in KOBO (₦1 = 100). You can also call them directly to test the ledger standalone.',
    endpoints: [
      { m: 'POST', p: '/api/bank/debit', body: '{ "account", "amount" (kobo), "reference" }', note: 'Debit the payer. reference is the idempotency key. Success = 2xx { success, bank_reference }.' },
      { m: 'POST', p: '/api/bank/credit', body: '{ "account", "amount" (kobo), "reference" }', note: 'Credit the payee. Unknown payees are auto-created.' },
      { m: 'POST', p: '/api/bank/reversal', body: '{ "reference" }', note: 'Undo every posting for a reference (called automatically when a credit fails after a debit).' },
    ],
    exampleTitle: 'What YOUR endpoints look like in practice',
    exampleNote:
      'This is the contract your bank implements at its own base URL — the demo’s /api/bank/* above is a ' +
      'runnable reference implementation of exactly this. A customer provisioned as bank_reference_id ' +
      '"ACCT-100237" pays ₦1,500 (150000 kobo):',
    example: `# 1) PayTaq debits the payer on YOUR ledger
POST https://sandbox.yourbank.com/paytaq/debit
{ "account": "ACCT-100237", "amount": 150000, "reference": "bd9b0aff-853f-41bd-8198-f23979014e26" }
-> 200 { "success": true, "bank_reference": "YB-LEDGER-000123" }
# can't cover it? reply non-2xx and the payment fails cleanly:
-> 422 { "success": false, "message": "Insufficient funds" }

# 2) PayTaq credits the payee (same reference — one transaction, two postings)
POST https://sandbox.yourbank.com/paytaq/credit
{ "account": "ACCT-778001", "amount": 150000, "reference": "bd9b0aff-853f-41bd-8198-f23979014e26" }
-> 200 { "success": true, "bank_reference": "YB-LEDGER-000124" }

# 3) Only if the credit failed AFTER a successful debit — PayTaq auto-reverses:
POST https://sandbox.yourbank.com/paytaq/reversal
{ "reference": "bd9b0aff-853f-41bd-8198-f23979014e26" }
-> 200 { "success": true, "bank_reference": "YB-REV-000125" }
# undo every posting for that reference; unknown/already-reversed = success no-op`,
  },
];

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const badge = (m) => `<span class="m m-${m.toLowerCase()}">${m}</span>`;

const renderEndpoint = (baseUrl, e) => `
  <div class="ep">
    <div class="ep-head">${badge(e.m)}<code class="path">${esc(e.p)}</code></div>
    ${e.body ? `<div class="ep-row"><span class="lbl">Body</span><code>${esc(e.body)}</code></div>` : ''}
    <div class="ep-note">${esc(e.note)}</div>
  </div>`;

const renderGroup = (baseUrl, g) => `
  <section id="${g.id}">
    <h2>${esc(g.title)}</h2>
    <p class="blurb">${esc(g.blurb)}</p>
    ${g.endpoints.map((e) => renderEndpoint(baseUrl, e)).join('')}
    ${g.example ? `
    <h3>${esc(g.exampleTitle ?? 'Example')}</h3>
    ${g.exampleNote ? `<p class="blurb">${esc(g.exampleNote)}</p>` : ''}
    <pre><code>${esc(g.example)}</code></pre>` : ''}
  </section>`;

export function renderDocsPage(baseUrl) {
  const b = baseUrl.replace(/\/$/, '');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PayTaq Demo Host App — Developer Docs</title>
<style>
:root{--bg:#0d1117;--panel:#161b22;--border:#30363d;--text:#e6edf3;--muted:#9198a1;--link:#4493f8;--accent:#2f81f7;--code:#1b2129;--get:#3fb950;--post:#d29922}
@media (prefers-color-scheme:light){:root{--bg:#fff;--panel:#f6f8fa;--border:#d1d9e0;--text:#1f2328;--muted:#59636e;--link:#0969da;--accent:#0969da;--code:#f6f8fa;--get:#1a7f37;--post:#9a6700}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
header.top{position:sticky;top:0;z-index:10;background:var(--panel);border-bottom:1px solid var(--border);padding:12px 20px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
header.top .brand{font-weight:700}
header.top nav{margin-left:auto;display:flex;gap:16px;flex-wrap:wrap;font-size:14px}
main{max-width:920px;margin:0 auto;padding:28px 20px 90px}
.hero h1{margin:.2em 0}.hero p{color:var(--muted);max-width:70ch}
.base{display:flex;align-items:center;gap:10px;background:var(--panel);border:1px solid var(--border);border-radius:8px;padding:10px 14px;margin:18px 0;flex-wrap:wrap}
.base code{font-size:15px}
.pill{display:inline-block;border:1px solid var(--border);border-radius:999px;padding:2px 10px;font-size:12px;color:var(--muted)}
.cards{display:flex;gap:12px;flex-wrap:wrap;margin:18px 0}
.card{flex:1 1 240px;border:1px solid var(--border);border-radius:10px;padding:14px 16px;background:var(--panel)}
.card h3{margin:.1em 0 .3em}.card p{margin:0;color:var(--muted);font-size:14px}
.btnrow{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0}
.btn{display:inline-block;border:1px solid var(--border);background:var(--panel);border-radius:8px;padding:8px 14px;font-size:14px}
h2{margin-top:2em;padding-bottom:.3em;border-bottom:1px solid var(--border)}
.blurb{color:var(--muted);max-width:75ch}
pre{background:var(--code);border:1px solid var(--border);border-radius:8px;padding:14px;overflow:auto;font-size:13.5px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
p code,li code,.ep code{background:var(--code);border:1px solid var(--border);border-radius:6px;padding:.1em .4em;font-size:90%}
pre code{background:none;border:0;padding:0}
.ep{border:1px solid var(--border);border-radius:10px;padding:12px 14px;margin:10px 0;background:var(--panel)}
.ep-head{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.ep .path{background:none;border:0;font-size:15px;font-weight:600}
.ep-row{margin-top:8px;font-size:14px}.ep-row .lbl{color:var(--muted);margin-right:8px}
.ep-note{margin-top:8px;color:var(--muted);font-size:14px}
.m{font-size:12px;font-weight:700;border-radius:6px;padding:2px 8px;color:#fff}
.m-get{background:var(--get)}.m-post{background:var(--post)}
.note{border-left:4px solid var(--accent);background:color-mix(in srgb,var(--accent) 8%,transparent);padding:.5em 1em;border-radius:0 8px 8px 0;color:var(--muted)}
table{border-collapse:collapse;width:100%;margin:1em 0;display:block;overflow-x:auto}
th,td{border:1px solid var(--border);padding:8px 12px;text-align:left}th{background:var(--panel)}
</style>
</head>
<body>
<header class="top">
  <span class="brand">PayTaq</span><span style="color:var(--muted);font-size:14px">Demo Host App</span>
  <nav>
    <a href="#quickstart">Quick start</a>
    <a href="#app">App</a><a href="#pos">POS</a><a href="#bank">Bank</a>
    <a href="#integrate">Integrate your bank</a>
    <a href="/postman">Postman</a>
  </nav>
</header>
<main>
  <section class="hero">
    <h1>PayTaq Demo Host App</h1>
    <p>A runnable sandbox that shows a full PayTaq payment round-trip — account setup, face enrollment,
    and payments both in-app and at a POS terminal. Use it to understand how a bank/fintech integrates
    with PayTaq before you build your own.</p>
  </section>

  <div class="base">
    <span class="pill">Base URL</span><code>${esc(b)}</code>
    <span class="pill">Auth to the demo: none</span>
    <span class="pill">Amounts: NGN (kobo on /api/bank)</span>
  </div>

  <div class="cards">
    <div class="card"><h3>App (payer)</h3><p>Onboard + pay as the customer. In-app face payments.</p></div>
    <div class="card"><h3>POS (terminal)</h3><p>Merchant terminal charges, collecting a live selfie.</p></div>
    <div class="card"><h3>Bank ledger</h3><p>The debit/credit/reversal contract PayTaq calls back.</p></div>
  </div>

  <div class="note">You call this demo with <b>no auth</b> — it injects PayTaq's institution secret and
  each customer's token for you. To see the <b>real</b> headers your own backend must send, use the
  <b>PayTaq Direct</b> Postman collection below and the <a href="#integrate">Integrate your bank</a> section.</div>

  <section id="quickstart">
    <h2>Quick start — a face payment, end to end</h2>
    <p class="blurb">Bring your own front-facing face photo. Upload the same face at enrollment and payment to match.</p>
    <pre><code>FACE=/path/to/face.jpg

# 1) A merchant to receive
curl -s -X POST ${b}/api/app/onboard/provision \\
  -H 'Content-Type: application/json' \\
  -d '{"name":"Sterling Mart","phone":"08010000001","role":"merchant"}'   # note its paytaq_id

# 2) Onboard a payer: provision -> PIN -> enrol face
curl -s -X POST ${b}/api/app/onboard/provision \\
  -H 'Content-Type: application/json' \\
  -d '{"name":"Femi Okoro","phone":"08020000010","role":"payer","openingNaira":6000}'  # note PAYER id
curl -s -X POST ${b}/api/app/onboard/pin \\
  -H 'Content-Type: application/json' -d '{"paytaqId":"PAYER","pin":"123456"}'
curl -s -X POST ${b}/api/app/onboard/face -F "paytaqId=PAYER" -F "selfie=@$FACE"

# 3) Pay in-app with the live selfie (same face)
curl -s -X POST ${b}/api/app/pay \\
  -F "payerPaytaqId=PAYER" -F "receiverPaytaqId=MERCHANT" \\
  -F "amountNaira=1500" -F "pin=123456" -F "selfie=@$FACE"</code></pre>
    <p class="blurb">Prefer clicking? Import the Postman collections:</p>
    <div class="btnrow">
      <a class="btn" href="/postman/demo.json">⬇ Demo collection</a>
      <a class="btn" href="/postman/direct.json">⬇ PayTaq Direct collection</a>
      <a class="btn" href="/postman">About the collections</a>
    </div>
  </section>

  ${groups.map((g) => renderGroup(b, g)).join('')}

  <section id="face">
    <h2>How face verification works</h2>
    <p class="blurb">Face is the account's secondary factor (the alternative is a security question — an
    account is one or the other). You upload a real face photo at enrollment; at payment you upload a
    live selfie. The same face matches; a different face is declined with <code>SECURITY_CHECK_FAILED</code>
    and no money moves. The demo forwards your image to PayTaq, which runs the match — selfies are held
    in memory only, never stored or logged by the demo.</p>
  </section>

  <section id="integrate">
    <h2>Integrating this for your own bank</h2>
    <p class="blurb">This demo hides authentication. When you build your own integration you send it yourself.
    The model in one line:</p>
    <table>
      <tr><th>Call type</th><th>Auth you send to PayTaq</th></tr>
      <tr><td>Provision customer, privileged admin</td><td><code>X-Institution-Code</code> + <code>X-Institution-Secret</code></td></tr>
      <tr><td>Customer setup + in-app payments</td><td><code>Authorization: Bearer &lt;paytaq_token&gt;</code></td></tr>
      <tr><td>Terminal / POS</td><td>public (rate-limited)</td></tr>
    </table>
    <p class="blurb">The <b>PayTaq Direct</b> Postman collection hits PayTaq with these real headers, and the
    full guide covers credentials, the ledger callback contract, and going live:</p>
    <div class="btnrow">
      <a class="btn" href="/postman/direct.json">⬇ PayTaq Direct collection</a>
      <a class="btn" href="${esc(config.paytaqDocsUrl)}/integration">Integration guide</a>
      <a class="btn" href="${esc(config.paytaqDocsUrl)}/docs">PayTaq API reference</a>
    </div>
  </section>

  <section id="notes">
    <h2>Good to know</h2>
    <ul>
      <li><b>Sandbox only.</b> No real money. State persists to a local file and can be wiped via <code>POST /api/pos/reset</code>.</li>
      <li><b>Amounts</b> are in Naira on the App/POS APIs, and in <b>kobo</b> on the <code>/api/bank</code> ledger contract.</li>
      <li><b>Idempotency:</b> pass a <code>reference</code> (UUID) on payments; reusing it returns the same transaction.</li>
      <li><b>Health check:</b> <code>GET /health</code> → <code>{ "status": "ok" }</code>.</li>
    </ul>
  </section>
</main>
</body>
</html>`;
}

export function renderPostmanPage(baseUrl) {
  const b = baseUrl.replace(/\/$/, '');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>PayTaq Demo — Postman</title>
<style>body{margin:0;font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;background:#0d1117;color:#e6edf3}
@media(prefers-color-scheme:light){body{background:#fff;color:#1f2328}}
main{max-width:760px;margin:0 auto;padding:40px 20px}a{color:#4493f8}
.btn{display:inline-block;border:1px solid #30363d;border-radius:8px;padding:10px 16px;margin:6px 8px 6px 0;text-decoration:none;color:inherit}
code{background:#161b22;padding:.1em .4em;border-radius:6px}@media(prefers-color-scheme:light){code{background:#f6f8fa}}</style></head>
<body><main>
<h1>Postman collections</h1>
<p>Two importable collections. In Postman: <b>Import → File</b>, then Send requests.</p>
<h3>1 · PayTaq Demo Host App</h3>
<p>Drives <b>this demo</b> (${esc(b)}) — no auth needed. Onboarding, in-app + POS payments, and the bank ledger.</p>
<a class="btn" href="/postman/demo.json">⬇ Download demo collection</a>
<h3>2 · PayTaq Direct — Bank Integrator</h3>
<p>Hits <b>PayTaq itself</b> with the real <code>X-Institution-*</code> headers and Bearer-token flow — the starting point for your own bank integration.</p>
<a class="btn" href="/postman/direct.json">⬇ Download PayTaq Direct collection</a>
<p style="margin-top:30px"><a href="/">← Back to docs</a></p>
</main></body></html>`;
}
