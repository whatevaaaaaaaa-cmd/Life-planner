// Life Planner service.
// 1. Reminders: stores each device's push subscription with its chosen reminder time, then sends an
//    empty "reminder" push at that time. No planner entries are stored or sent here.
// 2. Meal estimates: sends a meal photo to Claude and returns estimated calories and macros.
//    Photos are passed straight through and never stored.
const enc = new TextEncoder();
const ALLOWED_ORIGINS = ["https://whatevaaaaaaaa-cmd.github.io"];
const DEFAULT_SUBJECT = "https://whatevaaaaaaaa-cmd.github.io/Life-planner/";
const MAX_IMAGE_CHARS = 1500000;

function b64u(buf) {
  let s = "";
  const b = new Uint8Array(buf);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function corsHeaders(origin) {
  const ok = ALLOWED_ORIGINS.includes(origin);
  return {
    "access-control-allow-origin": ok ? origin : ALLOWED_ORIGINS[0],
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    vary: "origin",
  };
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { "content-type": "application/json", ...corsHeaders(origin) },
  });
}

function parseTime(t) {
  const m = /^(\d{2}):(\d{2})$/.exec(t || "");
  if (!m) return null;
  const h = +m[1], mi = +m[2];
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

function localParts(ms, offsetMin) {
  const d = new Date(ms + offsetMin * 60000);
  return {
    date: d.toISOString().slice(0, 10),
    mins: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

function isSet(v) {
  return typeof v === "string" && v.length > 0 && !v.startsWith("REPLACE_WITH");
}

// The VAPID key pair proves reminders come from this service. If none was configured,
// the service makes one the first time it is needed and keeps it in its own storage.
async function vapidKeys(env) {
  if (isSet(env.VAPID_PUBLIC_KEY) && isSet(env.VAPID_PRIVATE_JWK)) {
    return { pub: env.VAPID_PUBLIC_KEY, jwk: env.VAPID_PRIVATE_JWK };
  }
  const saved = await env.SUBS.get("vapid");
  if (saved) return JSON.parse(saved);
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const keys = {
    pub: b64u(await crypto.subtle.exportKey("raw", pair.publicKey)),
    jwk: JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey)),
  };
  await env.SUBS.put("vapid", JSON.stringify(keys));
  return keys;
}

async function vapidAuth(endpoint, env, keys) {
  const aud = new URL(endpoint).origin;
  const subject = isSet(env.VAPID_SUBJECT) && !env.VAPID_SUBJECT.includes("example.com") ? env.VAPID_SUBJECT : DEFAULT_SUBJECT;
  const head = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u(enc.encode(JSON.stringify({
    aud,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject,
  })));
  const key = await crypto.subtle.importKey(
    "jwk", JSON.parse(keys.jwk), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(head + "." + body));
  return "vapid t=" + head + "." + body + "." + b64u(sig) + ", k=" + keys.pub;
}

async function subscribe(req, env, origin) {
  const body = await req.json().catch(() => null);
  const ep = body && body.subscription && body.subscription.endpoint;
  const mins = parseTime(body && body.time);
  const off = Number(body && body.offset);
  if (!ep || !/^https:\/\//.test(ep) || mins === null || !Number.isFinite(off) || Math.abs(off) > 900) {
    return json({ error: "bad request" }, 400, origin);
  }
  const key = "s:" + (await sha(ep));
  // Keep the day of the last reminder, so saving the same device again never sends a second one that day.
  const prev = await env.SUBS.get(key);
  const last = prev ? JSON.parse(prev).last || "" : "";
  await env.SUBS.put(key, JSON.stringify({ endpoint: ep, time: body.time, offset: Math.round(off), last }));
  return json({ ok: true }, 200, origin);
}

async function unsubscribe(req, env, origin) {
  const body = await req.json().catch(() => null);
  const ep = body && body.endpoint;
  if (!ep) return json({ error: "bad request" }, 400, origin);
  await env.SUBS.delete("s:" + (await sha(ep)));
  return json({ ok: true }, 200, origin);
}

async function sendDue(env, nowMs) {
  let cursor, keys = null;
  do {
    const page = await env.SUBS.list({ prefix: "s:", cursor });
    for (const k of page.keys) {
      const raw = await env.SUBS.get(k.name);
      if (!raw) continue;
      const s = JSON.parse(raw);
      const at = parseTime(s.time);
      if (at === null) continue;
      const now = localParts(nowMs, s.offset);
      const since = now.mins - at;
      if (since < 0 || since >= 60) continue; // send within the hour after the chosen time
      if (s.last === now.date) continue;       // at most once a day
      keys = keys || (await vapidKeys(env));
      const res = await fetch(s.endpoint, {
        method: "POST",
        headers: {
          Authorization: await vapidAuth(s.endpoint, env, keys),
          TTL: "86400",
          "Content-Length": "0",
        },
      });
      if (res.status === 404 || res.status === 410) {
        await env.SUBS.delete(k.name); // the device unsubscribed or reinstalled
        continue;
      }
      if (res.ok) {
        s.last = now.date;
        await env.SUBS.put(k.name, JSON.stringify(s));
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

// ---------- meal estimates ----------
const ESTIMATE_PROMPT =
  "You estimate the nutrition of a meal from a photo. Reply with JSON only, no other text, in this shape: " +
  '{"name": "short meal name", "kcal": number, "protein_g": number, "carbs_g": number, "fat_g": number, ' +
  '"confidence": "low" or "medium" or "high", "note": "one short sentence on the portion size you assumed"}. ' +
  "Estimate for the whole portion that is visible. Use plain everyday words. " +
  'If the photo does not show food or drink, reply {"error": "no food"}.';

function clampNum(v, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(max, Math.round(n * 10) / 10);
}

function cleanText(v, max) {
  return typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max) : "";
}

async function countUse(env, key, limit) {
  const n = Number((await env.SUBS.get(key)) || 0);
  if (n >= limit) return false;
  await env.SUBS.put(key, String(n + 1), { expirationTtl: 172800 });
  return true;
}

async function estimate(req, env, origin) {
  if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "not allowed" }, 403, origin);
  if (!isSet(env.ANTHROPIC_API_KEY)) return json({ error: "not configured" }, 503, origin);
  const body = await req.json().catch(() => null);
  const img = body && typeof body.image === "string" ? body.image : "";
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(img);
  if (!m || img.length > MAX_IMAGE_CHARS) return json({ error: "bad image" }, 400, origin);
  const note = cleanText(body.note, 120);

  const day = new Date().toISOString().slice(0, 10);
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  const perDevice = Number(env.ESTIMATE_DAILY_LIMIT) || 40;
  const overall = Number(env.ESTIMATE_GLOBAL_LIMIT) || 300;
  if (!(await countUse(env, "rl:all:" + day, overall))) return json({ error: "limit" }, 429, origin);
  if (!(await countUse(env, "rl:" + (await sha(ip)) + ":" + day, perDevice))) return json({ error: "limit" }, 429, origin);

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: isSet(env.ESTIMATE_MODEL) ? env.ESTIMATE_MODEL : "claude-haiku-5-5",
      max_tokens: 400,
      system: ESTIMATE_PROMPT,
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } },
          { type: "text", text: "Estimate this meal." + (note ? " The person calls it: " + note : "") },
        ],
      }],
    }),
  });
  if (!res.ok) return json({ error: "estimate failed" }, 502, origin);
  const out = await res.json().catch(() => null);
  const text = out && Array.isArray(out.content) ? out.content.filter((c) => c.type === "text").map((c) => c.text).join("") : "";
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  let e = null;
  try { e = a >= 0 && b > a ? JSON.parse(text.slice(a, b + 1)) : null; } catch (_) { e = null; }
  if (!e) return json({ error: "estimate failed" }, 502, origin);
  if (e.error) return json({ error: "no food" }, 200, origin);
  return json({
    name: cleanText(e.name, 80),
    kcal: clampNum(e.kcal, 5000),
    protein_g: clampNum(e.protein_g, 500),
    carbs_g: clampNum(e.carbs_g, 800),
    fat_g: clampNum(e.fat_g, 400),
    confidence: ["low", "medium", "high"].includes(e.confidence) ? e.confidence : "low",
    note: cleanText(e.note, 160),
  }, 200, origin);
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get("origin") || "";
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/vapid") return json({ publicKey: (await vapidKeys(env)).pub }, 200, origin);
    if (req.method === "GET" && path === "/") {
      return json({ ok: true, reminders: true, estimates: isSet(env.ANTHROPIC_API_KEY) }, 200, origin);
    }
    if (req.method === "POST" && path === "/subscribe") return subscribe(req, env, origin);
    if (req.method === "POST" && path === "/unsubscribe") return unsubscribe(req, env, origin);
    if (req.method === "POST" && path === "/estimate") return estimate(req, env, origin);
    return json({ error: "not found" }, 404, origin);
  },
  async scheduled(event, env) {
    await sendDue(env, event.scheduledTime || Date.now());
  },
};
