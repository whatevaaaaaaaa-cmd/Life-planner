// Local test: runs the Worker logic with a fake key-value store and a fake push service.
import assert from "node:assert/strict";
import worker from "../src/index.js";

const b64uBytes = (s) => Uint8Array.from(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
const kv = new Map();
const SUBS = {
  async put(k, v) { kv.set(k, v); },
  async get(k) { return kv.has(k) ? kv.get(k) : null; },
  async delete(k) { kv.delete(k); },
  async list({ prefix }) {
    return { keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
  },
};
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const pubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
const env = {
  SUBS,
  VAPID_SUBJECT: "mailto:test@example.com",
  VAPID_PUBLIC_KEY: Buffer.from(pubRaw).toString("base64url"),
  VAPID_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey)),
};
const ORIGIN = "https://whatevaaaaaaaa-cmd.github.io";
const EP = "https://push.example.com/device-1";

let pushes = [];
let pushStatus = 201;
globalThis.fetch = async (url, opts) => {
  pushes.push({ url, opts });
  return new Response(null, { status: pushStatus });
};

const post = (path, body) => worker.fetch(new Request("https://worker.test" + path, {
  method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify(body),
}), env);

// 1. Subscribe: 07:30 reminder, South Africa is UTC+2 (offset 120)
let r = await post("/subscribe", { subscription: { endpoint: EP }, time: "07:30", offset: 120 });
assert.equal(r.status, 200, "subscribe should succeed");
assert.equal(r.headers.get("access-control-allow-origin"), ORIGIN);

// 2. Bad input is refused
r = await post("/subscribe", { subscription: { endpoint: "http://insecure" }, time: "07:30", offset: 120 });
assert.equal(r.status, 400, "non-https endpoint refused");
r = await post("/subscribe", { subscription: { endpoint: EP }, time: "25:00", offset: 120 });
assert.equal(r.status, 400, "bad time refused");

// 3. Outside the window nothing is sent (09:00 local)
await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 19, 7, 0) }, env);
assert.equal(pushes.length, 0, "no push at 09:00 local");

// 4. At 07:40 local (05:40 UTC) one push is sent
await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 19, 5, 40) }, env);
assert.equal(pushes.length, 1, "one push at 07:40 local");
assert.equal(pushes[0].url, EP);
const auth = pushes[0].opts.headers.Authorization;
assert.ok(auth.startsWith("vapid t="), "uses VAPID authorization");
assert.ok(auth.includes(", k=" + env.VAPID_PUBLIC_KEY), "carries the public key");
const [head, body, sig] = auth.slice("vapid t=".length).split(", k=")[0].split(".");
const payload = JSON.parse(Buffer.from(body, "base64url").toString());
assert.equal(payload.aud, "https://push.example.com", "audience is the push service origin");
const pubKey = await crypto.subtle.importKey("raw", pubRaw, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pubKey, b64uBytes(sig),
  enc(head + "." + body));
assert.ok(valid, "VAPID signature verifies with the public key");

// 5. Same day again: no second push
await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 19, 5, 45) }, env);
assert.equal(pushes.length, 1, "no repeat the same day");

// 6. Next day sends again
await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 5, 40) }, env);
assert.equal(pushes.length, 2, "next day sends");

// 6b. Saving the same device again the same day does not resend
await post("/subscribe", { subscription: { endpoint: EP }, time: "07:30", offset: 120 });
await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 20, 5, 50) }, env);
assert.equal(pushes.length, 2, "re-saving the same day does not resend");

// 7. A gone device (410) is removed
pushStatus = 410;
await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 21, 5, 40) }, env);
assert.equal(kv.size, 0, "410 removes the subscription");

// 8. Unsubscribe works
pushStatus = 201;
await post("/subscribe", { subscription: { endpoint: EP }, time: "07:30", offset: 120 });
assert.equal(kv.size, 1);
r = await post("/unsubscribe", { endpoint: EP });
assert.equal(r.status, 200);
assert.equal(kv.size, 0, "unsubscribe removes it");

// 9. With no keys configured, the service makes its own reminder keys once and keeps them
const kv2 = new Map();
const SUBS2 = {
  async put(k, v) { kv2.set(k, v); },
  async get(k) { return kv2.has(k) ? kv2.get(k) : null; },
  async delete(k) { kv2.delete(k); },
  async list({ prefix }) {
    return { keys: [...kv2.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
  },
};
const env2 = { SUBS: SUBS2, VAPID_SUBJECT: "https://whatevaaaaaaaa-cmd.github.io/Life-planner/" };
const getKey = async () => (await (await worker.fetch(new Request("https://worker.test/vapid", { headers: { origin: ORIGIN } }), env2)).json()).publicKey;
const k1 = await getKey();
assert.ok(typeof k1 === "string" && k1.length > 80, "a public key is returned");
assert.equal(await getKey(), k1, "the same key is kept");
pushes = [];
await worker.fetch(new Request("https://worker.test/subscribe", {
  method: "POST", headers: { "content-type": "application/json", origin: ORIGIN },
  body: JSON.stringify({ subscription: { endpoint: EP }, time: "07:30", offset: 120 }),
}), env2);
await worker.scheduled({ scheduledTime: Date.UTC(2026, 10, 22, 5, 40) }, env2);
assert.equal(pushes.length, 1, "push sent with the service's own key");
const auth2 = pushes[0].opts.headers.Authorization;
assert.ok(auth2.endsWith(", k=" + k1), "push carries the service's own public key");
const [h2, b2, s2] = auth2.slice("vapid t=".length).split(", k=")[0].split(".");
const pub2 = await crypto.subtle.importKey("raw", b64uBytes(k1), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub2, b64uBytes(s2), enc(h2 + "." + b2)), "signature verifies");

// 10. Meal estimates
const IMG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==";
let aiText = "", aiStatus = 200, aiCalls = [];
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith("https://api.anthropic.com/")) {
    aiCalls.push({ headers: opts.headers, body: JSON.parse(opts.body) });
    return new Response(JSON.stringify({ content: [{ type: "text", text: aiText }] }), { status: aiStatus });
  }
  pushes.push({ url, opts });
  return new Response(null, { status: pushStatus });
};
const est = (env, body, origin, ip) => worker.fetch(new Request("https://worker.test/estimate", {
  method: "POST",
  headers: { "content-type": "application/json", origin: origin || ORIGIN, "cf-connecting-ip": ip || "1.2.3.4" },
  body: JSON.stringify(body),
}), env);

r = await est(env2, { image: IMG });
assert.equal(r.status, 503, "estimates are off until an API key is saved");

const env3 = { SUBS: SUBS2, ANTHROPIC_API_KEY: "test-key", ESTIMATE_DAILY_LIMIT: "2" };
r = await est(env3, { image: "not an image" });
assert.equal(r.status, 400, "bad image refused");
r = await est(env3, { image: IMG }, "https://someone-else.example");
assert.equal(r.status, 403, "other websites refused");

aiText = 'Here it is: {"name":"Chicken salad","kcal":452.44,"protein_g":35,"carbs_g":"20","fat_g":22,"confidence":"medium","note":"About one large bowl."}';
r = await est(env3, { image: IMG, note: "lunch salad" });
assert.equal(r.status, 200);
let e = await r.json();
assert.deepEqual(e, { name: "Chicken salad", kcal: 452.4, protein_g: 35, carbs_g: 20, fat_g: 22, confidence: "medium", note: "About one large bowl." });
assert.equal(aiCalls[0].headers["x-api-key"], "test-key", "API key sent to Anthropic only in the header");
assert.equal(aiCalls[0].body.model, "claude-haiku-5-5");
assert.equal(aiCalls[0].body.messages[0].content[0].source.data, "/9j/4AAQSkZJRgABAQ==", "photo passed through");
assert.ok(aiCalls[0].body.messages[0].content[1].text.includes("lunch salad"), "the meal name is passed as a hint");

aiText = '{"error":"no food"}';
r = await est(env3, { image: IMG });
assert.deepEqual(await r.json(), { error: "no food" }, "no food is reported");

r = await est(env3, { image: IMG });
assert.equal(r.status, 429, "daily limit per device");

aiStatus = 500;
r = await est(env3, { image: IMG }, ORIGIN, "5.6.7.8");
assert.equal(r.status, 502, "an Anthropic error is reported gently");

aiStatus = 200; aiText = '{"name":"Huge","kcal":99999,"protein_g":-5,"carbs_g":"x","fat_g":12,"confidence":"sure"}';
r = await est(env3, { image: IMG }, ORIGIN, "9.9.9.9");
e = await r.json();
assert.equal(e.kcal, 5000, "calories capped"); assert.equal(e.protein_g, 0); assert.equal(e.carbs_g, 0); assert.equal(e.confidence, "low");

console.log("All reminder and meal estimate tests passed.");

function enc(s) { return new TextEncoder().encode(s); }
