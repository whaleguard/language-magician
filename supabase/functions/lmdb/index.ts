// Supabase Edge Function: lmdb  (gateway v2)
// 투명 프록시 + 서버 로그인검증. anon 직접접근은 RLS로 차단, 이 함수(service_role)만 DB 접근.
// 토큰 없으면 거부. 비관리자 조회는 pin 제거. 게스트는 본인+cfg+del만.
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SR  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const SIGN = Deno.env.get("LM_SIGN") || SR;
const REST = SB_URL.replace(/\/$/, "") + "/rest/v1/lm_kv";
const SRH: Record<string,string> = { apikey: SR, Authorization: "Bearer " + SR, "Content-Type": "application/json" };

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, prefer, x-lm-token",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
};
const j = (o: unknown, s = 200) =>
  new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function hmac(s: string) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(SIGN),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(s));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/=+$/, "");
}
const enc = (o: unknown) => btoa(unescape(encodeURIComponent(JSON.stringify(o)))).replace(/=+$/, "");
const dec = (s: string) => { try { return JSON.parse(decodeURIComponent(escape(atob(s)))); } catch { return null; } };
async function mkToken(p: Record<string, unknown>) {
  const body = enc({ ...p, exp: Date.now() + 1000 * 60 * 60 * 24 });
  return body + "." + (await hmac(body));
}
async function verToken(tok: string) {
  if (!tok || !tok.includes(".")) return null;
  const [body, sig] = tok.split(".");
  if ((await hmac(body)) !== sig) return null;
  const p = dec(body);
  if (!p || (p.exp && p.exp < Date.now())) return null;
  return p;
}
function stripPins(rows: any) {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row: any) => {
    if (row && typeof row.key === "string" && /^(user|team|org|staff):/.test(row.key) && row.data && typeof row.data === "object") {
      const d = { ...row.data }; if ("pin" in d) delete d.pin; return { ...row, data: d };
    }
    return row;
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const u = new URL(req.url);
  const path = u.pathname.replace(/^.*\/lmdb/, "") || "/";   // /login | /guest | /adminLogin | /lm_kv | /

  // ---------- 인증(토큰 발급) ----------
  if (path === "/login" || path === "/adminLogin" || path === "/guest" || path === "/" || path === "/diag") {
    let b: any = {}; try { b = await req.json(); } catch { /* */ }
    const action = b.action || path.slice(1);

    if (action === "diag") {
      const r = await fetch(REST + "?select=key&limit=1", { headers: SRH });
      return j({ urlSet: !!SB_URL, srLen: SR ? SR.length : 0, restStatus: r.status });
    }
    if (action === "guest") {
      const gid = String(b.gid || ("G-" + crypto.randomUUID().slice(0, 8)));
      return j({ ok: true, token: await mkToken({ uid: gid, role: "guest" }), gid });
    }
    if (action === "adminLogin") {
      const pin = String(b.pin ?? "").trim();
      const r = await fetch(REST + "?select=data&key=eq.cfg:admin&limit=1", { headers: SRH });
      const rows = await r.json();
      const want = (Array.isArray(rows) && rows[0] && rows[0].data && String(rows[0].data.pin ?? "").trim()) || "";
      if (!want || pin !== want) return j({ ok: false, error: "bad" });
      return j({ ok: true, token: await mkToken({ uid: "admin", role: "admin" }) });
    }
    if (action === "login") {
      const id = String(b.loginId ?? "").trim().toLowerCase();
      const pin = String(b.pin ?? "").trim();
      if (!id) return j({ ok: false, error: "no id" }, 400);
      const r = await fetch(REST + "?select=key,data&data->>loginId=ilike." + encodeURIComponent(id), { headers: SRH });
      const rows = await r.json();
      if (!Array.isArray(rows)) return j({ ok: false, error: "db", detail: rows }, 500);
      const cand = rows.filter((x: any) => x.data && String(x.data.loginId ?? "").trim().toLowerCase() === id);
      const hit = cand.find((x: any) => String(x.data.pin ?? "").trim() === pin);
      if (!hit) return j({ ok: false, error: cand.length ? "badpin" : "noid" });
      const kind = String(hit.key).split(":")[0];
      const role = kind === "team" ? "leader" : kind === "org" ? "org" : kind === "staff" ? "staff"
        : (hit.data.agent ? "agent" : "member");
      const safe = { ...hit.data }; delete safe.pin;
      return j({ ok: true, token: await mkToken({ uid: hit.data.id || id, role, loginId: id }), role, kind, key: hit.key, data: safe });
    }
    return j({ ok: false, error: "bad action" }, 400);
  }

  // ---------- 관리자 전용 RPC 패스스루 (allowlist) ----------
  if (path.startsWith("/rpc/")) {
    const who = await verToken(req.headers.get("x-lm-token") || "");
    if (!who || who.role !== "admin") return j({ ok: false, error: "unauthorized" }, 401);
    const fn = path.slice(5);
    const ALLOW = ["lm_set_secret", "lm_secret_status"];
    if (!ALLOW.includes(fn)) return j({ ok: false, error: "forbidden rpc" }, 403);
    let body = "{}"; try { body = JSON.stringify(await req.json()); } catch { body = "{}"; }
    const r = await fetch(SB_URL.replace(/\/$/, "") + "/rest/v1/rpc/" + fn, { method: "POST", headers: SRH, body });
    const txt = await r.text();
    const nb = r.status === 204 || r.status === 205 || r.status === 304;
    return new Response(nb ? null : (txt || null), { status: r.status, headers: { ...cors, "Content-Type": "application/json" } });
  }

  // ---------- 투명 프록시 (/lm_kv) ----------
  if (path === "/lm_kv") {
    const who = await verToken(req.headers.get("x-lm-token") || "");
    if (!who) return j({ ok: false, error: "unauthorized" }, 401);
    const isAdmin = who.role === "admin";
    const isGuest = who.role === "guest";
    const seesPins = ["leader", "org", "staff", "admin"].includes(String(who.role));

    if (req.method === "GET") {
      let qs = u.search || "";
      if (isGuest) {
        const uid = encodeURIComponent(String(who.uid));
        qs += (qs ? "&" : "?") + "or=(key.like.*" + uid + "*,key.like.cfg:*,key.like.del:*)";
      }
      const r = await fetch(REST + qs, { headers: SRH });
      let data: any; try { data = JSON.parse(await r.text()); } catch { data = []; }
      if (Array.isArray(data)) data = data.filter((row: any) => !(row && row.key === "cfg:admin")); // 관리자 PIN 행은 절대 클라이언트로 안 내보냄
      if (!seesPins) data = stripPins(data);
      return new Response(JSON.stringify(data), { status: r.status, headers: { ...cors, "Content-Type": "application/json" } });
    }
    if (req.method === "POST") {
      let body: any = []; try { body = await req.json(); } catch { body = []; }
      const arr = Array.isArray(body) ? body : [body];
      if (isGuest && arr.some((x) => !String(x.key || "").includes(String(who.uid))))
        return j({ ok: false, error: "scope" }, 403);
      const prefer = req.headers.get("prefer") || "resolution=merge-duplicates,return=minimal";
      const r = await fetch(REST, { method: "POST", headers: { ...SRH, Prefer: prefer }, body: JSON.stringify(arr) });
      const txt = await r.text();
      const nb1 = r.status === 204 || r.status === 205 || r.status === 304;
      return new Response(nb1 ? null : (txt || null), { status: r.status, headers: { ...cors, "Content-Type": "application/json" } });
    }
    if (req.method === "DELETE") {
      if (isGuest) return j({ ok: false, error: "forbidden" }, 403);
      const r = await fetch(REST + (u.search || "?key=eq.__none__"), { method: "DELETE", headers: SRH });
      const txt = await r.text();
      const nb2 = r.status === 204 || r.status === 205 || r.status === 304;
      return new Response(nb2 ? null : (txt || null), { status: r.status, headers: { ...cors, "Content-Type": "application/json" } });
    }
    return j({ ok: false, error: "method" }, 405);
  }

  return j({ ok: false, error: "not found", path }, 404);
});
