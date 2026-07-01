// State for the issuer/ledger role. Balances are held in KOBO (integer) to match what PayTaq sends
// to the bank adapter; the API converts to/from Naira at the edges.
//
// Persistence: state is mirrored to `.state.json` next to this file and reloaded on boot, so a
// `--watch` reload or a reboot no longer wipes provisioned accounts. POST /api/pos/reset clears both
// the in-memory state and the file. Never commit `.state.json` (it holds Sanctum tokens) — gitignored.

import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Defaults next to this file; override with STATE_FILE to point at a mounted persistent disk
// (e.g. a Render disk) so state survives restarts/redeploys.
const STATE_FILE = process.env.STATE_FILE || join(dirname(fileURLToPath(import.meta.url)), '.state.json');

function freshState() {
  return {
    accounts: new Map(),      // bank_reference_id -> account
    ledger: [],               // append-only postings (newest pushed last)
    receipts: [],             // POS-side charge results
    postingsByRef: new Map(), // paytaq reference -> [posting, ...]  (so reversal can undo)
    processed: new Map(),     // "op:reference" -> bank_reference   (idempotency)
    failFlags: { debit: false, credit: false, reversal: false },
  };
}

// --- (de)serialization: Maps <-> plain arrays for JSON ---
function serialize(s) {
  return JSON.stringify({
    accounts: [...s.accounts.entries()],
    ledger: s.ledger,
    receipts: s.receipts,
    postingsByRef: [...s.postingsByRef.entries()],
    processed: [...s.processed.entries()],
    failFlags: s.failFlags,
  });
}

function deserialize(json) {
  const raw = JSON.parse(json);
  const s = freshState();
  s.accounts = new Map(raw.accounts ?? []);
  s.ledger = raw.ledger ?? [];
  s.receipts = raw.receipts ?? [];
  s.postingsByRef = new Map(raw.postingsByRef ?? []);
  s.processed = new Map(raw.processed ?? []);
  s.failFlags = { debit: false, credit: false, reversal: false, ...(raw.failFlags ?? {}) };
  return s;
}

function loadState() {
  if (!existsSync(STATE_FILE)) return freshState();
  try {
    return deserialize(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return freshState(); // corrupt/old file — start clean rather than crash
  }
}

let state = loadState();

// Debounced write so a burst of mutations produces one disk write.
let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { writeFileSync(STATE_FILE, serialize(state)); } catch { /* best-effort */ }
  }, 50);
}

export const NGN = (kobo) => Math.round(kobo) / 100;
export const toKobo = (naira) => Math.round(Number(naira) * 100);

export const store = {
  get state() { return state; },
  reset() {
    state = freshState();
    try { if (existsSync(STATE_FILE)) writeFileSync(STATE_FILE, serialize(state)); } catch { /* ignore */ }
  },

  failFlags: {
    get() { return { ...state.failFlags }; },
    set(patch) {
      for (const k of ['debit', 'credit', 'reversal']) {
        if (k in patch) state.failFlags[k] = Boolean(patch[k]);
      }
      save();
      return this.get();
    },
  },

  // --- accounts ---
  createAccount({ ref, name, phone, role, openingKobo = 0, paytaqId = null, paytaqToken = null, securityMethod = null }) {
    const account = { ref, name, phone, role, balanceKobo: openingKobo, paytaqId, paytaqToken, securityMethod, createdAt: new Date().toISOString() };
    state.accounts.set(ref, account);
    save();
    return account;
  },
  getAccount(ref) { return state.accounts.get(ref) ?? null; },
  getAccountByPaytaqId(paytaqId) {
    return [...state.accounts.values()].find((a) => a.paytaqId === paytaqId) ?? null;
  },
  // Persist a partial patch onto an existing account (e.g. token, securityMethod).
  updateAccount(ref, patch) {
    const acct = state.accounts.get(ref);
    if (!acct) return null;
    Object.assign(acct, patch);
    save();
    return acct;
  },
  // Used by credit when PayTaq names an account we don't know (e.g. a payee at another institution).
  ensureAccount(ref) {
    return state.accounts.get(ref) ?? this.createAccount({ ref, name: '(external)', phone: null, role: 'external' });
  },
  accounts() {
    return [...state.accounts.values()].map((a) => ({ ...a, balanceNaira: NGN(a.balanceKobo) }));
  },

  // --- ledger ---
  post({ type, ref, amountKobo, reference, bankReference, note }) {
    const entry = { id: randomUUID(), at: new Date().toISOString(), type, account: ref, amountKobo, reference, bankReference, note, reversed: false };
    state.ledger.push(entry);
    if (!state.postingsByRef.has(reference)) state.postingsByRef.set(reference, []);
    state.postingsByRef.get(reference).push(entry);
    save();
    return entry;
  },
  postingsForRef(reference) { return state.postingsByRef.get(reference) ?? []; },
  ledger() {
    return state.ledger.map((e) => ({ ...e, amountNaira: NGN(e.amountKobo) }));
  },

  // --- receipts (POS side) ---
  addReceipt(r) { state.receipts.unshift({ id: randomUUID(), at: new Date().toISOString(), ...r }); save(); return state.receipts[0]; },
  receipts() { return state.receipts; },

  // --- idempotency ---
  seen(op, reference) { return state.processed.get(`${op}:${reference}`) ?? null; },
  remember(op, reference, bankReference) { state.processed.set(`${op}:${reference}`, bankReference); save(); },
};
