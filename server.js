import express from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { config } from './config.js';
import { paytaq } from './paytaq.js';
import { store, toKobo, NGN } from './store.js';
import { renderDocsPage, renderPostmanPage } from './docs.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = express();
app.set('trust proxy', true); // correct req.protocol/host behind a deploy proxy (Render, etc.)
app.use(express.json({ limit: '12mb' })); // base64 selfies can be large

// Selfie uploads are kept in memory only — never written to disk or logged (spec rule).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

// Resolve an uploaded selfie to { buffer, base64 } from either a multipart `selfie` file or a
// `selfie_base64` body field (data: URI prefix tolerated). Returns null when none supplied.
function resolveSelfie(req) {
  if (req.file?.buffer) return { buffer: req.file.buffer, base64: req.file.buffer.toString('base64') };
  const b64 = req.body?.selfie_base64;
  if (b64) return { buffer: Buffer.from(b64.replace(/^data:image\/\w+;base64,/, ''), 'base64'), base64: b64 };
  return null;
}

// Tiny console log of every PayTaq->ledger call and POS action, so the round-trip is visible.
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const ok = (res, body) => res.json(body);
const fail = (res, status, message, extra = {}) => res.status(status).json({ success: false, message, ...extra });

// Wrap async handlers so thrown errors become clean JSON instead of crashing.
const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
  if (err instanceof paytaq.PaytaqError) {
    log('PayTaq error', err.status, err.message);
    // A 4xx means the caller's request was the problem (bad input, must pick a question,
    // profile already exists) — surface that status so it's fixable. Only genuine upstream
    // failures (5xx / network) are reported as 502 Bad Gateway.
    const status = err.status >= 400 && err.status < 500 ? err.status : 502;
    return res.status(status).json({ success: false, message: `PayTaq rejected the call: ${err.message}`, paytaq_status: err.status, paytaq_body: err.body });
  }
  log('Error', err.message);
  return res.status(500).json({ success: false, message: err.message });
});

// Deterministic per (role, phone) so a retry — e.g. after a "pick a security question" 422 —
// reuses the same bank reference and PayTaq provisioning stays idempotent (no orphan users).
const makeBankRef = (role, phone) => `VIIT-${role === 'merchant' ? 'M' : 'C'}-${String(phone).replace(/\D/g, '')}`;

// Sandbox float used when PayTaq debits an account this demo has never seen — e.g. a customer
// provisioned directly against PayTaq (via the "PayTaq Direct" Postman collection) rather than
// through this demo. A real issuer would never auto-fund; a sandbox ledger does so the flow settles.
const SANDBOX_OPENING_KOBO = toKobo(Number(process.env.SANDBOX_OPENING_NAIRA ?? 100000));

// ───────────────────────────────────────────────────────────────────────────
// ISSUER / LEDGER ROLE — endpoints PayTaq's HttpBankAdapter calls.
// Contract: POST {debit,credit} { account, amount(kobo), reference }; POST reversal { reference }
// Success = 2xx { success:true, bank_reference }; failure = non-2xx { message }.
// ───────────────────────────────────────────────────────────────────────────
const bank = express.Router();

bank.post('/debit', (req, res) => {
  const { account, amount, reference } = req.body ?? {};
  const prior = store.seen('debit', reference);
  if (prior) { log('debit (idempotent)', account, amount, reference); return ok(res, { success: true, bank_reference: prior }); }

  if (store.failFlags.get().debit) { log('debit FAIL(flag)', account, amount); return fail(res, 422, 'Simulated debit failure'); }

  let acct = store.getAccount(account);
  if (!acct) {
    // Not opened through this demo (e.g. provisioned directly on PayTaq) — auto-open with a sandbox
    // float so the payment can settle, mirroring how credit auto-creates unknown payees.
    acct = store.createAccount({ ref: account, name: '(sandbox auto-opened)', phone: null, role: 'external', openingKobo: SANDBOX_OPENING_KOBO });
    log('debit auto-opened sandbox account', account, `₦${NGN(SANDBOX_OPENING_KOBO)}`);
  }
  if (acct.balanceKobo < amount) { log('debit FAIL(funds)', account, acct.balanceKobo, '<', amount); return fail(res, 422, 'Insufficient funds'); }

  acct.balanceKobo -= amount;
  const bankReference = `VIIT-DR-${randomUUID()}`;
  store.post({ type: 'debit', ref: account, amountKobo: amount, reference, bankReference, note: acct.name });
  store.remember('debit', reference, bankReference);
  log('debit OK', account, `-₦${NGN(amount)}`, `bal ₦${NGN(acct.balanceKobo)}`);
  return ok(res, { success: true, bank_reference: bankReference });
});

bank.post('/credit', (req, res) => {
  const { account, amount, reference } = req.body ?? {};
  const prior = store.seen('credit', reference);
  if (prior) { log('credit (idempotent)', account, amount, reference); return ok(res, { success: true, bank_reference: prior }); }

  if (store.failFlags.get().credit) { log('credit FAIL(flag)', account, amount); return fail(res, 422, 'Simulated credit failure'); }

  const acct = store.ensureAccount(account); // payee may be unknown to us — create a passthrough
  acct.balanceKobo += amount;
  const bankReference = `VIIT-CR-${randomUUID()}`;
  store.post({ type: 'credit', ref: account, amountKobo: amount, reference, bankReference, note: acct.name });
  store.remember('credit', reference, bankReference);
  log('credit OK', account, `+₦${NGN(amount)}`, `bal ₦${NGN(acct.balanceKobo)}`);
  return ok(res, { success: true, bank_reference: bankReference });
});

bank.post('/reversal', (req, res) => {
  const { reference } = req.body ?? {};
  const prior = store.seen('reversal', reference);
  if (prior) { log('reversal (idempotent)', reference); return ok(res, { success: true, bank_reference: prior }); }

  if (store.failFlags.get().reversal) { log('reversal FAIL(flag)', reference); return fail(res, 422, 'Simulated reversal failure'); }

  // Undo every not-yet-reversed posting tied to this reference.
  let undone = 0;
  for (const p of store.postingsForRef(reference)) {
    if (p.reversed) continue;
    const acct = store.getAccount(p.account);
    if (!acct) continue;
    acct.balanceKobo += p.type === 'debit' ? p.amountKobo : -p.amountKobo; // debit back -> credit; credit back -> debit
    p.reversed = true;
    undone++;
    log('reversal', p.type, p.account, `→ bal ₦${NGN(acct.balanceKobo)}`);
  }
  const bankReference = `VIIT-RV-${randomUUID()}`;
  store.post({ type: 'reversal', ref: '-', amountKobo: 0, reference, bankReference, note: `${undone} posting(s) reversed` });
  store.remember('reversal', reference, bankReference);
  return ok(res, { success: true, bank_reference: bankReference });
});

app.use('/api/bank', bank);

// ───────────────────────────────────────────────────────────────────────────
// POS / ADMIN ROLE — endpoints we drive (curl/Postman). These call PayTaq.
// ───────────────────────────────────────────────────────────────────────────
const pos = express.Router();

// Merchant/terminal identity — the POS "home" data.
pos.get('/terminal', (_req, res) => {
  const merchant = store.accounts().find((a) => a.role === 'merchant') ?? null;
  ok(res, {
    merchant_name: config.merchantName,
    terminal_id: config.terminalId,
    cashier: config.cashier,
    institution_code: config.institutionCode,
    status: 'LIVE',
    merchant_account: merchant && { paytaq_id: merchant.paytaqId, bank_reference_id: merchant.ref, balance_naira: merchant.balanceNaira },
  });
});

// Convenience wrapper: provision + full setup in ONE call (for quick tests). For the realistic
// step-by-step flow use /api/app/onboard/* instead.
// role=merchant: provision only (it just receives).
// role=payer: provision + PIN + a secondary factor chosen by securityMethod:
//   - "question" (default): needs securityQuestionId + securityAnswer
//   - "face": needs an uploaded selfie ("selfie" file or "selfie_base64")
pos.post('/customers', upload.single('selfie'), wrap(async (req, res) => {
  const { name, phone, role = 'payer', openingNaira = 0, pin, securityAnswer, securityQuestionId, securityMethod = 'question' } = req.body ?? {};
  if (!name || !phone) return fail(res, 422, 'name and phone are required');
  if (!['payer', 'merchant'].includes(role)) return fail(res, 422, 'role must be "payer" or "merchant"');

  const ref = makeBankRef(role, phone);
  let paytaqId, paytaqToken, questionId = null, questionText = null, methodUsed = null;

  if (role === 'payer') {
    if (!pin) return fail(res, 422, 'payer requires a pin');
    if (securityMethod === 'face') {
      const selfie = resolveSelfie(req);
      if (!selfie) return fail(res, 422, 'securityMethod "face" requires a selfie ("selfie" file or "selfie_base64")');
      const prov = await paytaq.provisionUser({ name, phone, bankReferenceId: ref });
      paytaqId = prov.paytaq_id; paytaqToken = prov.paytaq_token;
      await paytaq.setPin(paytaqToken, pin);
      await paytaq.enrollFace(paytaqToken, selfie.buffer, req.file?.originalname);
      methodUsed = 'face';
    } else {
      if (!securityAnswer) return fail(res, 422, 'securityMethod "question" requires securityAnswer');
      // setupPayer 422s with `available_questions` if securityQuestionId is missing/unknown.
      const r = await paytaq.setupPayer({ name, phone, bankReferenceId: ref, pin, securityAnswer, securityQuestionId });
      ({ paytaqId, paytaqToken, questionId, questionText } = r);
      methodUsed = 'question';
    }
  } else {
    const r = await paytaq.provisionUser({ name, phone, bankReferenceId: ref });
    paytaqId = r.paytaq_id; paytaqToken = r.paytaq_token;
  }

  const acct = store.createAccount({ ref, name, phone, role, openingKobo: toKobo(openingNaira), paytaqId, paytaqToken, securityMethod: methodUsed });
  log('provisioned', role, name, '→', paytaqId, `(${ref}, ${methodUsed ?? 'n/a'}, ₦${NGN(acct.balanceKobo)})`);
  ok(res, {
    paytaq_id: paytaqId,
    bank_reference_id: ref,
    role,
    balance_naira: NGN(acct.balanceKobo),
    security_method: methodUsed,
    security_question_id: questionId,
    security_question_text: questionText,
  });
}));

// Run the full POS terminal charge against PayTaq, then PayTaq calls our ledger back.
// The terminal COLLECTS THE LIVE SELFIE here for face accounts: send a multipart "selfie" file (or
// "selfie_base64"). Question accounts send securityAnswer instead.
pos.post('/charge', upload.single('selfie'), wrap(async (req, res) => {
  const { payerPaytaqId, amountNaira, reason = 'goods', pin, securityAnswer, reference } = req.body ?? {};
  if (!payerPaytaqId || !amountNaira || !pin) {
    return fail(res, 422, 'payerPaytaqId, amountNaira and pin are required');
  }
  const merchant = store.accounts().find((a) => a.role === 'merchant');
  if (!merchant) return fail(res, 422, 'No merchant provisioned yet — create one with role:"merchant" first');

  const selfie = resolveSelfie(req);
  const payerAcct = store.getAccountByPaytaqId(payerPaytaqId);
  if (payerAcct?.securityMethod === 'face' && !selfie) return fail(res, 422, 'payer uses face — collect a live selfie ("selfie" file or "selfie_base64")');
  if (payerAcct?.securityMethod === 'question' && !securityAnswer) return fail(res, 422, 'payer uses a security question — provide securityAnswer');
  if (!selfie && !securityAnswer) return fail(res, 422, 'provide a live selfie (face account) or securityAnswer (question account)');

  const ref = reference ?? randomUUID();
  log('charge', payerPaytaqId, `₦${amountNaira}`, '→', merchant.paytaqId, selfie ? '(face)' : '(question)');

  // 1) open session (receiver = merchant)  2) verify payer  3) authorize
  const session = await paytaq.createSession({ receiverPaytaqId: merchant.paytaqId, amount: Number(amountNaira), reason });
  const lookup = await paytaq.lookup(payerPaytaqId);
  const result = await paytaq.terminalPay({
    sessionToken: session.session_token, senderPaytaqId: payerPaytaqId, pin,
    securityAnswer, liveSelfieBase64: selfie?.base64, reference: ref,
  });

  const receipt = store.addReceipt({
    reference: result.reference, status: result.status, amount_naira: Number(result.amount),
    payer_paytaq_id: payerPaytaqId, payer_masked: lookup.name,
    merchant_paytaq_id: merchant.paytaqId, terminal_id: config.terminalId, cashier: config.cashier, reason, channel: 'terminal',
  });
  log('charge result', result.status, result.reference);
  ok(res, receipt);
}));

pos.get('/transactions', (_req, res) => ok(res, { receipts: store.receipts() }));
pos.get('/accounts', (_req, res) => ok(res, { accounts: store.accounts() }));
pos.get('/state', (_req, res) => ok(res, {
  config: { paytaqBaseUrl: config.paytaqBaseUrl, institutionCode: config.institutionCode, merchantName: config.merchantName, terminalId: config.terminalId },
  failFlags: store.failFlags.get(),
  accounts: store.accounts(),
  ledger: store.ledger(),
  receipts: store.receipts(),
}));
pos.post('/config/fail', (req, res) => ok(res, { failFlags: store.failFlags.set(req.body ?? {}) }));
pos.post('/reset', (_req, res) => { store.reset(); log('state reset'); ok(res, { success: true }); });

app.use('/api/pos', pos);

// ───────────────────────────────────────────────────────────────────────────
// APP / PAYER-CLIENT ROLE — mirrors a real mobile app. Stepwise onboarding (provision → PIN →
// enrol face OR security question) then in-app payments where the payer IS the authenticated user.
// The demo holds each payer's Sanctum token and uses it as Bearer for these calls.
// ───────────────────────────────────────────────────────────────────────────
const appR = express.Router();

// Look up the locally-known account (and its token) for a paytaqId, or send a 404.
const findAcct = (res, paytaqId, label = 'paytaqId') => {
  const acct = store.getAccountByPaytaqId(paytaqId);
  if (!acct) { fail(res, 404, `Unknown ${label} ${paytaqId} — run onboard/provision first`); return null; }
  return acct;
};

// Step 1 — register the user on the network (institution server-to-server under the hood).
appR.post('/onboard/provision', wrap(async (req, res) => {
  const { name, phone, role = 'payer', openingNaira = 0 } = req.body ?? {};
  if (!name || !phone) return fail(res, 422, 'name and phone are required');
  if (!['payer', 'merchant'].includes(role)) return fail(res, 422, 'role must be "payer" or "merchant"');

  const ref = makeBankRef(role, phone);
  const r = await paytaq.provisionUser({ name, phone, bankReferenceId: ref });
  const acct = store.createAccount({ ref, name, phone, role, openingKobo: toKobo(openingNaira), paytaqId: r.paytaq_id, paytaqToken: r.paytaq_token });
  log('onboard/provision', role, name, '→', r.paytaq_id);
  ok(res, {
    paytaq_id: r.paytaq_id, bank_reference_id: ref, role, balance_naira: NGN(acct.balanceKobo),
    next: role === 'payer' ? 'POST /api/app/onboard/pin' : 'merchant ready (it only receives)',
  });
}));

// Step 2 — set the 4-digit PIN.
appR.post('/onboard/pin', wrap(async (req, res) => {
  const { paytaqId, pin } = req.body ?? {};
  const acct = findAcct(res, paytaqId); if (!acct) return;
  if (!pin) return fail(res, 422, 'pin is required');
  await paytaq.setPin(acct.paytaqToken, pin);
  log('onboard/pin', paytaqId);
  ok(res, { paytaq_id: paytaqId, has_pin: true, next: 'enrol a factor: POST /api/app/onboard/face OR /onboard/security-question' });
}));

// Step 3a — enrol face (collects the reference selfie). Upload "selfie" file or "selfie_base64".
appR.post('/onboard/face', upload.single('selfie'), wrap(async (req, res) => {
  const acct = findAcct(res, req.body?.paytaqId); if (!acct) return;
  const selfie = resolveSelfie(req);
  if (!selfie) return fail(res, 422, 'a selfie is required (multipart "selfie" file or "selfie_base64")');
  await paytaq.enrollFace(acct.paytaqToken, selfie.buffer, req.file?.originalname);
  store.updateAccount(acct.ref, { securityMethod: 'face' });
  log('onboard/face', acct.paytaqId, 'enrolled');
  ok(res, { paytaq_id: acct.paytaqId, security_method: 'face', has_face: true, next: 'pay: POST /api/app/pay (upload a live selfie)' });
}));

// Step 3b — alternative factor: security question.
appR.post('/onboard/security-question', wrap(async (req, res) => {
  const { paytaqId, securityQuestionId, securityAnswer } = req.body ?? {};
  const acct = findAcct(res, paytaqId); if (!acct) return;
  if (!securityAnswer) return fail(res, 422, 'securityAnswer is required');
  const { questions } = await paytaq.getQuestions(acct.paytaqToken);
  const chosen = questions.find((q) => String(q.id) === String(securityQuestionId));
  if (!chosen) return fail(res, 422, securityQuestionId ? `securityQuestionId ${securityQuestionId} is invalid — pick one from available_questions` : 'securityQuestionId is required — pick one from available_questions', { available_questions: questions });
  await paytaq.setSecurityQuestion(acct.paytaqToken, { questionId: chosen.id, answer: securityAnswer });
  store.updateAccount(acct.ref, { securityMethod: 'question' });
  log('onboard/security-question', paytaqId, 'q', chosen.id);
  ok(res, { paytaq_id: paytaqId, security_method: 'question', security_question_id: chosen.id, security_question_text: chosen.question_text });
}));

// Helpers to discover questions / inspect onboarding progress.
appR.get('/onboard/questions', wrap(async (req, res) => {
  const acct = findAcct(res, req.query.paytaqId); if (!acct) return;
  ok(res, await paytaq.getQuestions(acct.paytaqToken));
}));
appR.get('/onboard/status', wrap(async (req, res) => {
  const acct = findAcct(res, req.query.paytaqId); if (!acct) return;
  ok(res, await paytaq.setupStatus(acct.paytaqToken));
}));

// In-app lookup of a payee (masked name), performed as the payer.
appR.post('/lookup', wrap(async (req, res) => {
  const { payerPaytaqId, paytaqId } = req.body ?? {};
  const payer = findAcct(res, payerPaytaqId, 'payerPaytaqId'); if (!payer) return;
  if (!paytaqId) return fail(res, 422, 'paytaqId (the payee to look up) is required');
  ok(res, await paytaq.appLookup(payer.paytaqToken, paytaqId));
}));

// In-app payment — the payer authorises with PIN + their secondary factor (live selfie for face
// accounts, security answer for question accounts). Upload "selfie" file or "selfie_base64".
appR.post('/pay', upload.single('selfie'), wrap(async (req, res) => {
  const { payerPaytaqId, receiverPaytaqId, amountNaira, reason = 'transfer', pin, securityAnswer, reference } = req.body ?? {};
  const payer = findAcct(res, payerPaytaqId, 'payerPaytaqId'); if (!payer) return;
  if (!receiverPaytaqId || !amountNaira || !pin) return fail(res, 422, 'receiverPaytaqId, amountNaira and pin are required');

  const selfie = resolveSelfie(req);
  if (payer.securityMethod === 'face' && !selfie) return fail(res, 422, 'this account uses face — upload a live selfie ("selfie" file or "selfie_base64")');
  if (payer.securityMethod === 'question' && !securityAnswer) return fail(res, 422, 'this account uses a security question — provide securityAnswer');
  if (!selfie && !securityAnswer) return fail(res, 422, 'provide a live selfie (face account) or securityAnswer (question account)');

  const ref = reference ?? randomUUID();
  log('app pay', payerPaytaqId, `₦${amountNaira}`, '→', receiverPaytaqId, selfie ? '(face)' : '(question)');
  const result = await paytaq.appPay(payer.paytaqToken, {
    receiverPaytaqId, amountNaira: Number(amountNaira), reason, pin,
    liveSelfieBase64: selfie?.base64, securityAnswer, reference: ref,
  });

  const receipt = store.addReceipt({
    reference: result.reference, status: result.status, amount_naira: Number(result.amount),
    payer_paytaq_id: payerPaytaqId, payer_masked: null,
    merchant_paytaq_id: receiverPaytaqId, terminal_id: 'APP', cashier: payer.name, reason, channel: 'app',
  });
  log('app pay result', result.status, result.reference);
  ok(res, receipt);
}));

app.use('/api/app', appR);

// Turn multer/body errors (e.g. selfie too large) into clean JSON instead of a stack trace.
app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) return res.status(422).json({ success: false, message: `Upload error: ${err.message}` });
  log('Unhandled', err.message);
  return res.status(500).json({ success: false, message: err.message });
});

// Developer documentation (what you share with integrators). Base URL is detected from the request
// so every example matches the deployed host.
const baseUrlOf = (req) => `${req.protocol}://${req.get('host')}`;
app.get('/', (req, res) => res.type('html').send(renderDocsPage(baseUrlOf(req))));
app.get('/postman', (req, res) => res.type('html').send(renderPostmanPage(baseUrlOf(req))));
// Postman collections are patched at serve time so their baseUrl variables point at THIS
// deployment (and the configured PayTaq) instead of the localhost defaults in the repo files.
const serveCollection = (res, file, vars) => {
  const col = JSON.parse(readFileSync(join(__dirname, file), 'utf8'));
  for (const v of col.variable ?? []) if (vars[v.key] !== undefined) v.value = vars[v.key];
  res.set('Content-Disposition', `attachment; filename="${file}"`);
  res.type('application/json').send(JSON.stringify(col, null, 2));
};
app.get('/postman/demo.json', (req, res) =>
  serveCollection(res, 'paytaq-demo-host.postman_collection.json', {
    baseUrl: baseUrlOf(req),
  }));
app.get('/postman/direct.json', (req, res) =>
  serveCollection(res, 'paytaq-direct.postman_collection.json', {
    baseUrl: config.paytaqBaseUrl,
    yourBankBaseUrl: `${baseUrlOf(req)}/api/bank`,
  }));

// Machine-readable status + health check (was the old JSON root).
app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.get('/status', (_req, res) => res.json({
  name: 'paytaq-demo-host-app',
  roles: ['app/payer-client (/api/app)', 'acquirer/POS (/api/pos)', 'issuer/ledger (/api/bank)'],
  paytaq: config.paytaqBaseUrl,
  docs: '/',
}));

app.listen(config.port, () => {
  log(`demo host app on http://localhost:${config.port}`);
  log(`→ PayTaq at ${config.paytaqBaseUrl} as institution ${config.institutionCode} (${config.merchantName} / Terminal ${config.terminalId})`);
});
