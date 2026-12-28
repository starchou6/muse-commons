#!/usr/bin/env node
// Muse Commons client: runs inside each user's Muse VM.
// Keypair + cache live in ~/.muse-commons/ ; private key never leaves this machine.
// Usage:
//   node commons.mjs search "<query>"          cache-first search
//   node commons.mjs submit <entry.json>       sign + submit entry (costs 1 quota)
//   node commons.mjs verify <entry_id> confirm|conflict [note]
//   node commons.mjs stats
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const API = process.env.MUSE_COMMONS_API || "https://muse-commons.starchou666.workers.dev";
const DIR = join(homedir(), ".muse-commons");
mkdirSync(DIR, { recursive: true });
const KEYS = join(DIR, "keys.json");
const CACHE = join(DIR, "cache.json");

function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
}
const b64 = buf => Buffer.from(buf).toString("base64");

async function loadKeys() {
  if (existsSync(KEYS)) return JSON.parse(readFileSync(KEYS, "utf8"));
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const pub = b64(await crypto.subtle.exportKey("raw", pair.publicKey));
  const privJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const keys = { pubkey: pub, private_jwk: privJwk, created_at: new Date().toISOString() };
  writeFileSync(KEYS, JSON.stringify(keys, null, 2));
  chmodSync(KEYS, 0o600);
  console.error("generated new Ed25519 keypair, pubkey:", pub);
  return keys;
}

async function sign(keys, payload) {
  const key = await crypto.subtle.importKey("jwk", keys.private_jwk, { name: "Ed25519" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, key,
    new TextEncoder().encode(canonical(payload)));
  return b64(sig);
}

function loadCache() {
  try { return JSON.parse(readFileSync(CACHE, "utf8")); } catch { return { entries: {} }; }
}
function saveCache(c) { writeFileSync(CACHE, JSON.stringify(c, null, 2)); }

function localSearch(cache, q) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  return Object.values(cache.entries)
    .map(e => {
      const hay = (e.question + " " + e.answer + " " + (e.tags || []).join(" ")).toLowerCase();
      const score = terms.reduce((s, t) => s + (hay.includes(t) ? 1 : 0), 0);
      return { ...e, _score: score, _cached: true };
    })
    .filter(e => e._score > 0 && !(e.valid_until && e.valid_until < new Date().toISOString().slice(0, 10)))
    .sort((a, b) => b._score - a._score)
    .slice(0, 5);
}

async function api(path, opts = {}) {
  const r = await fetch(API + path, opts);
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: r.status, data };
}

const [cmd, ...args] = process.argv.slice(2);

if (cmd === "search") {
  const q = args.join(" ");
  const cache = loadCache();
  const local = localSearch(cache, q);
  if (local.length && local[0]._score >= 2) {
    console.log(JSON.stringify({ source: "local_cache", results: local }, null, 2));
  } else {
    const { data } = await api("/api/v1/search?q=" + encodeURIComponent(q));
    for (const e of data.results || []) cache.entries[e.id] = e;
    saveCache(cache);
    console.log(JSON.stringify({ source: "server", ...data }, null, 2));
  }
} else if (cmd === "submit") {
  const entry = JSON.parse(readFileSync(args[0], "utf8"));
  const keys = await loadKeys();
  const body = { ...entry, pubkey: keys.pubkey };
  body.signature = await sign(keys, body);
  const { status, data } = await api("/api/v1/entries", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  console.log(status, JSON.stringify(data, null, 2));
  if (status === 200 || status === 201) {
    const cache = loadCache();
    if (data.entry?.id) { cache.entries[data.entry.id] = data.entry; saveCache(cache); }
  }
} else if (cmd === "verify") {
  const [id, verdict, ...note] = args;
  const keys = await loadKeys();
  const body = { entry_id: id, verdict, note: note.join(" "), pubkey: keys.pubkey };
  body.signature = await sign(keys, body);
  const { status, data } = await api(`/api/v1/entries/${id}/verify`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  console.log(status, JSON.stringify(data, null, 2));
} else if (cmd === "stats") {
  const { data } = await api("/api/v1/stats");
  const cache = loadCache();
  console.log(JSON.stringify({ server: data, cached_entries: Object.keys(cache.entries).length }, null, 2));
} else {
  console.error("usage: commons.mjs search|submit|verify|stats ...");
  process.exit(1);
}
