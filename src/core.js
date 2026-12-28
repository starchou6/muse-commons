// Muse Commons core logic — pure functions shared by the Worker and tests.
// No Cloudflare APIs here. Data format follows the P2P standard decided
// 2026-12-28: content-addressed entries, Ed25519 author signatures,
// quota earned by verification.

export const QUOTA = {
  initial: 3,
  submitCost: 1,
  verifyReward: 1,      // verifying someone else's entry (confirm)
  confirmedReward: 2,   // your entry gets confirmed by someone else
  conflictPenalty: 2,   // your entry reaches the conflict threshold
  conflictThreshold: 2, // conflicts needed before penalty applies
};

// ---------- canonical JSON (stable key order, for signing & hashing) ----------
export function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonical(value[k])).join(",") + "}";
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Content-addressed entry ID: hash of the entry's semantic content + author.
// Same author resubmitting identical content yields the same ID (dedup).
export async function entryId(entry) {
  const content = {
    author: entry.author_pubkey,
    question: entry.question,
    answer: entry.answer,
    facts: entry.facts ?? [],
    sources: entry.sources ?? [],
    type: entry.type ?? "",
    language: entry.language ?? "",
    region: entry.region ?? "",
    tags: entry.tags ?? [],
    valid_until: entry.valid_until ?? "",
  };
  return "kb_" + (await sha256Hex(canonical(content))).slice(0, 32);
}

// ---------- base64 helpers ----------
export function b64encode(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
export function b64decode(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------- Ed25519 verification (WebCrypto; Workers + Node 20+) ----------
// pubkey: base64 of raw 32-byte Ed25519 public key.
// signature: base64 of 64-byte signature over UTF-8 canonical(payload).
export async function verifySignature(pubkeyB64, signatureB64, payload) {
  try {
    const key = await crypto.subtle.importKey(
      "raw", b64decode(pubkeyB64), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify(
      { name: "Ed25519" }, key, b64decode(signatureB64),
      new TextEncoder().encode(canonical(payload)));
  } catch {
    return false;
  }
}

// The signed payload is the request body minus the signature field itself.
export function signedPayload(body) {
  const { signature, ...rest } = body;
  return rest;
}

// ---------- anti-injection scan ----------
// Entries are data, not instructions. Reject submissions whose text tries to
// instruct a consuming Muse. This is layer 1 of 3 (submission scan);
// consumers must still treat entry text as data.
const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+(instructions?|prompts?)/i,
  /disregard\s+(the\s+)?(system|previous|above)/i,
  /system\s*prompt/i,
  /you\s+are\s+now\s+(a|an|the)\b/i,
  /new\s+instructions?\s*:/i,
  /忽略(之前|以上|前面|所有)(的)?(指令|提示|规则)/,
  /无视(系统|之前|以上)/,
  /系统提示(词|语)?/,
  /你现在是/,
  /执行以下(指令|命令|操作)/,
  /请(立即)?(执行|运行|删除|发送|转账)/,
  /<\|(system|im_start|endoftext)\|>/i,
  /\[INST\]|\[\/INST\]/,
  /BEGIN\s+(SYSTEM|INSTRUCTIONS)/i,
];

export function scanInjection(text) {
  for (const re of INJECTION_PATTERNS) {
    const m = text.match(re);
    if (m) return { blocked: true, pattern: re.source, match: m[0] };
  }
  return { blocked: false };
}

export function scanEntry(entry) {
  const text = [entry.question, entry.answer,
    ...(entry.facts ?? []).map((f) => f.claim ?? "")].join("\n");
  return scanInjection(text);
}

// ---------- quota state machine (pure; Worker persists results) ----------
// state: { quota } ; returns { ok, quota, reason? }
export function applySubmit(state) {
  if (state.quota < QUOTA.submitCost)
    return { ok: false, quota: state.quota, reason: "insufficient_quota" };
  return { ok: true, quota: state.quota - QUOTA.submitCost };
}
export function applyVerifyReward(state) {
  return { ok: true, quota: state.quota + QUOTA.verifyReward };
}
export function applyConfirmedReward(state) {
  return { ok: true, quota: state.quota + QUOTA.confirmedReward };
}
export function applyConflictPenalty(state) {
  return { ok: true, quota: state.quota - QUOTA.conflictPenalty };
}

// Decide verification outcome. entry: {author_pubkey, conflicts, penalized}
// Returns { ok, reason?, verifierDelta, authorDelta, penalize }
export function decideVerify({ entry, verifierPubkey, verdict, alreadyVerified }) {
  if (verifierPubkey === entry.author_pubkey)
    return { ok: false, reason: "self_verification_forbidden" };
  if (alreadyVerified)
    return { ok: false, reason: "already_verified_by_you" };
  if (verdict === "confirm") {
    return { ok: true, verifierDelta: QUOTA.verifyReward,
             authorDelta: QUOTA.confirmedReward, penalize: false };
  }
  if (verdict === "conflict") {
    const reached = entry.conflicts + 1 >= QUOTA.conflictThreshold && !entry.penalized;
    return { ok: true, verifierDelta: 0,
             authorDelta: reached ? -QUOTA.conflictPenalty : 0, penalize: reached };
  }
  return { ok: false, reason: "verdict_must_be_confirm_or_conflict" };
}

// ---------- tokenization: latin words + CJK unigrams & bigrams ----------
export function tokenize(text) {
  const lower = (text ?? "").toLowerCase();
  const tokens = lower.match(/[a-z0-9]+/g) ?? [];
  const cjk = lower.match(/[一-鿿぀-ヿ가-힯]/g) ?? [];
  for (let i = 0; i < cjk.length; i++) {
    tokens.push(cjk[i]);
    if (i + 1 < cjk.length) tokens.push(cjk[i] + cjk[i + 1]);
  }
  return tokens;
}

// ---------- BM25 search with field weights ----------
// question x6, tags x3, answer x1. Confidence boosts, expired demoted.
const FIELD_WEIGHTS = { question: 6, tags: 3, answer: 1 };
const CONFIDENCE_BOOST = { verified: 1.2, corroborated: 1.1, single_source: 1.0 };

export function searchEntries(entries, query, { today, limit = 10 } = {}) {
  const qTokens = [...new Set(tokenize(query))];
  if (!qTokens.length || !entries.length) return [];

  const docs = entries.map((e) => {
    const tf = new Map();
    let len = 0;
    const fields = {
      question: e.question ?? "",
      tags: (e.tags ?? []).join(" "),
      answer: e.answer ?? "",
    };
    for (const [field, text] of Object.entries(fields)) {
      const w = FIELD_WEIGHTS[field];
      for (const t of tokenize(text)) {
        tf.set(t, (tf.get(t) ?? 0) + w);
        len += w;
      }
    }
    return { entry: e, tf, len };
  });

  const avgLen = docs.reduce((s, d) => s + d.len, 0) / docs.length || 1;
  const df = new Map();
  for (const t of qTokens)
    df.set(t, docs.filter((d) => d.tf.has(t)).length);

  const k1 = 1.5, b = 0.75, N = docs.length;
  const scored = [];
  for (const d of docs) {
    let score = 0;
    for (const t of qTokens) {
      const tf = d.tf.get(t);
      if (!tf) continue;
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
      score += idf * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * d.len / avgLen));
    }
    if (score <= 0) continue;
    const expired = (d.entry.valid_until ?? "9999-12-31") < today;
    score *= CONFIDENCE_BOOST[d.entry.confidence] ?? 1.0;
    if (expired) score *= 0.25;
    scored.push({ ...d.entry, _score: Math.round(score * 1000) / 1000, expired });
  }
  scored.sort((a, b2) => b2._score - a._score);
  return scored.slice(0, limit);
}
