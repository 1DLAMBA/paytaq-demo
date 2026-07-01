// Thin client over the PayTaq backend. Wraps exactly the endpoints this demo needs and
// surfaces PayTaq's own error bodies so callers see why something failed.
import { config } from './config.js';

class PaytaqError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'PaytaqError';
    this.status = status;
    this.body = body;
  }
}

async function call(method, path, { headers = {}, json, query } = {}) {
  let url = `${config.paytaqBaseUrl}${path}`;
  if (query) url += '?' + new URLSearchParams(query).toString();

  let res;
  try {
    res = await fetch(url, {
      method,
      headers: { Accept: 'application/json', ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: json ? JSON.stringify(json) : undefined,
    });
  } catch (e) {
    // Network-level failure (PayTaq not running / wrong URL) — make it obvious.
    throw new PaytaqError(`Could not reach PayTaq at ${config.paytaqBaseUrl} (is \`php artisan serve\` running?) — ${e.message}`, 503, {});
  }

  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }

  if (!res.ok) {
    const msg = body?.message || body?.error || `PayTaq ${method} ${path} → HTTP ${res.status}`;
    throw new PaytaqError(msg, res.status, body);
  }
  return body;
}

// Same as call() but sends multipart/form-data (used for the face-enroll upload, which PayTaq's
// setup/selfie endpoint requires as a real `selfie` image file — base64 is rejected there).
// Content-Type is intentionally left unset so fetch adds the multipart boundary itself.
async function callForm(method, path, { headers = {}, form } = {}) {
  const url = `${config.paytaqBaseUrl}${path}`;
  let res;
  try {
    res = await fetch(url, { method, headers: { Accept: 'application/json', ...headers }, body: form });
  } catch (e) {
    throw new PaytaqError(`Could not reach PayTaq at ${config.paytaqBaseUrl} — ${e.message}`, 503, {});
  }
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = { raw: text }; }
  if (!res.ok) {
    const msg = body?.message || body?.error || `PayTaq ${method} ${path} → HTTP ${res.status}`;
    throw new PaytaqError(msg, res.status, body);
  }
  return body;
}

const institutionHeaders = () => ({
  'X-Institution-Code': config.institutionCode,
  'X-Institution-Secret': config.institutionSecret,
});

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

export const paytaq = {
  PaytaqError,

  // --- Contract A: provision + setup (so payer/merchant exist on the network) ---

  // Server-to-server. Idempotent on bank_reference_id. Returns { paytaq_id, paytaq_token }.
  provisionUser({ name, phone, bankReferenceId, email }) {
    return call('POST', '/institution/provision-user', {
      headers: institutionHeaders(),
      json: { name, phone, bank_reference_id: bankReferenceId, email },
    });
  },

  listSecurityQuestions(token) {
    return call('GET', '/paytaq/setup/questions', { headers: { Authorization: `Bearer ${token}` } });
  },

  setSecurityQuestion(token, { questionId, answer }) {
    return call('POST', '/paytaq/setup/security-question', {
      headers: { Authorization: `Bearer ${token}` },
      json: { question_id: questionId, answer },
    });
  },

  setPin(token, pin) {
    return call('POST', '/paytaq/setup/pin', {
      headers: bearer(token),
      json: { pin },
    });
  },

  // Enrol the reference face. PayTaq's setup/selfie takes a real `selfie` image file (multipart),
  // so we forward the uploaded bytes as-is. Sets the profile's security method to `face`.
  enrollFace(token, imageBuffer, filename = 'selfie.jpg') {
    const form = new FormData();
    form.append('selfie', new Blob([imageBuffer]), filename);
    return callForm('POST', '/paytaq/setup/selfie', { headers: bearer(token), form });
  },

  setupStatus(token) {
    return call('GET', '/paytaq/setup/status', { headers: bearer(token) });
  },

  getQuestions(token) {
    return call('GET', '/paytaq/setup/questions', { headers: bearer(token) });
  },

  // --- Contract C: in-app payment (payer = authenticated user, Bearer token) ---

  appLookup(token, paytaqId) {
    return call('GET', '/paytaq/lookup', { headers: bearer(token), query: { paytaq_id: paytaqId } });
  },

  appPay(token, { receiverPaytaqId, amountNaira, reason, pin, liveSelfieBase64, securityAnswer, reference }) {
    return call('POST', '/paytaq/pay', {
      headers: bearer(token),
      json: {
        receiver_paytaq_id: receiverPaytaqId,
        amount: amountNaira,
        reason,
        pin,
        reference,
        live_selfie_base64: liveSelfieBase64,
        security_answer: securityAnswer,
      },
    });
  },

  // Provision a payer and complete setup (security-question factor + PIN) in one go.
  // Mirrors a real enrollment: the caller must pick ONE of PayTaq's security questions by id.
  // Omit (or pass an unknown) securityQuestionId and PayTaq's live question list comes back in
  // the 422 body under `available_questions` so the caller can choose one and retry.
  async setupPayer({ name, phone, bankReferenceId, email, pin, securityAnswer, securityQuestionId }) {
    const { paytaq_id, paytaq_token } = await this.provisionUser({ name, phone, bankReferenceId, email });
    const { questions } = await this.listSecurityQuestions(paytaq_token);
    if (!questions?.length) throw new PaytaqError('PayTaq returned no security questions to choose from', 500, {});

    const chosen = questions.find((q) => String(q.id) === String(securityQuestionId));
    if (!chosen) {
      throw new PaytaqError(
        securityQuestionId
          ? `securityQuestionId ${securityQuestionId} is not a valid PayTaq security question — pick one from available_questions`
          : 'securityQuestionId is required — pick one from available_questions',
        422,
        { available_questions: questions },
      );
    }

    await this.setSecurityQuestion(paytaq_token, { questionId: chosen.id, answer: securityAnswer });
    await this.setPin(paytaq_token, pin);
    return { paytaqId: paytaq_id, paytaqToken: paytaq_token, questionId: chosen.id, questionText: chosen.question_text ?? null };
  },

  // --- Contract B: terminal payment (POS backend → PayTaq) ---

  createSession({ receiverPaytaqId, amount, reason }) {
    return call('POST', '/paytaq/terminal/session', {
      json: { receiver_paytaq_id: receiverPaytaqId, amount, reason },
    });
  },

  lookup(paytaqId) {
    return call('GET', '/paytaq/terminal/lookup', { query: { paytaq_id: paytaqId } });
  },

  terminalPay({ sessionToken, senderPaytaqId, pin, securityAnswer, liveSelfieBase64, reference }) {
    return call('POST', '/paytaq/terminal/pay', {
      json: {
        session_token: sessionToken,
        sender_paytaq_id: senderPaytaqId,
        pin,
        security_answer: securityAnswer,
        live_selfie_base64: liveSelfieBase64,
        reference,
      },
    });
  },
};
