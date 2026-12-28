#!/usr/bin/env python3
"""Deploy Muse Commons to Cloudflare via REST API using custom.cloudflare surrogate."""
import json, sys, urllib.request, urllib.error, uuid, pathlib
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

BASE = "https://api.cloudflare.com/client/v4"
ROOT = pathlib.Path(__file__).resolve().parent.parent

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")

opener = urllib.request.build_opener(NoRedirect())

def call(method, path, body=None, content_type="application/json"):
    data = None
    headers = {}
    if body is not None:
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        headers["Content-Type"] = content_type
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=headers)
    add_surrogate_to_request(req, "custom.cloudflare", allowed_hosts=["api.cloudflare.com"])
    try:
        with opener.open(req, timeout=60) as resp:
            return resp.status, read_json_response(resp)
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode())
        except Exception:
            return e.code, {"raw": "unparseable"}

def fail(step, status, resp):
    print(f"FAIL {step}: HTTP {status} {json.dumps(resp, ensure_ascii=False)[:800]}")
    sys.exit(1)

# 1 verify + accounts
s, r = call("GET", "/user/tokens/verify")
print("token verify:", s, r.get("result", {}).get("status"))
if s != 200: fail("verify", s, r)
s, r = call("GET", "/accounts")
if s != 200 or not r.get("result"): fail("accounts", s, r)
acct = r["result"][0]["id"]
print("account:", acct, r["result"][0].get("name"), "count:", len(r["result"]))

# 2 D1 create or find
s, r = call("POST", f"/accounts/{acct}/d1/database", {"name": "muse-commons"})
if s == 200 and r.get("result"):
    dbid = r["result"]["uuid"]; print("D1 created:", dbid)
else:
    print("D1 create returned", s, json.dumps(r)[:300], "- listing")
    s, r = call("GET", f"/accounts/{acct}/d1/database?name=muse-commons")
    if s != 200 or not r.get("result"): fail("d1 list", s, r)
    dbid = r["result"][0]["uuid"]; print("D1 existing:", dbid)

# 3 import schema + seed (split statements respecting single quotes)
def split_sql(text):
    text = '\n'.join(l for l in text.splitlines() if not l.strip().startswith('--'))
    stmts, buf, in_q = [], [], False
    i = 0
    while i < len(text):
        c = text[i]
        if in_q:
            buf.append(c)
            if c == "'":
                if i + 1 < len(text) and text[i+1] == "'":
                    buf.append("'"); i += 1
                else:
                    in_q = False
        elif c == "'":
            in_q = True; buf.append(c)
        elif c == ";":
            stmt = "".join(buf).strip()
            # strip leading comment lines
            lines = [l for l in stmt.splitlines() if not l.strip().startswith("--")]
            stmt = "\n".join(lines).strip()
            if stmt: stmts.append(stmt)
            buf = []
        else:
            buf.append(c)
        i += 1
    tail = "".join(buf).strip()
    if tail: stmts.append(tail)
    return stmts

for fname in ["schema.sql", "seed.sql"]:
    stmts = split_sql((ROOT / fname).read_text(encoding="utf-8"))
    print(fname, len(stmts), "statements")
    for n, stmt in enumerate(stmts):
        s, r = call("POST", f"/accounts/{acct}/d1/database/{dbid}/query", {"sql": stmt})
        if s != 200 or not r.get("success"):
            # seed re-run duplicates: report but continue if unique constraint
            msg = json.dumps(r, ensure_ascii=False)
            if "UNIQUE constraint" in msg or "already exists" in msg:
                print(f"  stmt {n}: already exists, skip")
                continue
            fail(f"{fname} stmt {n}", s, r)
    print(fname, "imported")

# 4 upload worker multipart
metadata = {
    "main_module": "index.js",
    "compatibility_date": "2026-12-01",
    "bindings": [{"type": "d1", "name": "DB", "id": dbid}],
}
boundary = "----musecommons" + uuid.uuid4().hex
parts = []
def part(name, filename, ctype, content):
    head = f"--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\""
    if filename: head += f"; filename=\"{filename}\""
    head += f"\r\nContent-Type: {ctype}\r\n\r\n"
    return head.encode() + content + b"\r\n"
parts.append(part("metadata", None, "application/json", json.dumps(metadata).encode()))
parts.append(part("index.js", "index.js", "application/javascript+module", (ROOT/"src/index.js").read_bytes()))
parts.append(part("core.js", "core.js", "application/javascript+module", (ROOT/"src/core.js").read_bytes()))
body = b"".join(parts) + f"--{boundary}--\r\n".encode()
s, r = call("PUT", f"/accounts/{acct}/workers/scripts/muse-commons", body,
            f"multipart/form-data; boundary={boundary}")
print("worker upload:", s)
if s != 200 or not r.get("success"): fail("worker upload", s, r)

# 5 subdomain
s, r = call("GET", f"/accounts/{acct}/workers/subdomain")
sub = (r.get("result") or {}).get("subdomain") if s == 200 else None
print("existing subdomain:", sub)
if not sub:
    for cand in ["muse-commons", "starchou666"]:
        s, r = call("PUT", f"/accounts/{acct}/workers/subdomain", {"subdomain": cand})
        print("set subdomain", cand, s)
        if s == 200 and r.get("success"):
            sub = cand; break
    if not sub: fail("subdomain", s, r)
s, r = call("POST", f"/accounts/{acct}/workers/scripts/muse-commons/subdomain", {"enabled": True})
print("enable workers.dev:", s)
if s != 200 or not r.get("success"): fail("enable subdomain", s, r)

print("RESULT account", acct)
print("RESULT dbid", dbid)
print("RESULT url", f"https://muse-commons.{sub}.workers.dev")
