import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { app } from "../src/app";
import { clearAuthCache } from "../src/auth";
import { newApiKey, randomString, sha256Hex } from "../src/crypto";

const live = { ...env, RESEND_API_KEY: "re_test", AHASEND_API_KEY: "aha", AHASEND_ACCOUNT_ID: "acc" };
let key: string, testKey: string, appId: string;
let sent: { url: string; body: any }[];

const body = (over: Record<string, unknown> = {}) => ({
  to: "Ama@Example.com", category: "streak_risk", subject: "Your 5-day streak ends tonight 🔥",
  heading: "Keep your streak going, Ama", paragraphs: ["Five minutes is enough."],
  button: { label: "Study now", url: "https://klausum.study/dashboard" },
  unsubscribe_url: "https://klausum.study/email-prefs?t=abc", ...over,
});
async function call(b: unknown, k = key) {
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request("https://otp.test/v1/email/notify", {
    method: "POST", headers: { Authorization: `Bearer ${k}`, "Content-Type": "application/json" }, body: JSON.stringify(b),
  }), live as any, ctx);
  await waitOnExecutionContext(ctx);
  return { status: res.status, json: (await res.json()) as any };
}
const setCfg = (apps: Record<string, number>, global = 60) =>
  env.DB.prepare("INSERT INTO settings (key,value,updated_at) VALUES ('notify',?,0) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .bind(JSON.stringify({ apps, global })).run();

beforeEach(async () => {
  clearAuthCache();
  await env.DB.exec("DELETE FROM settings; DELETE FROM stats_daily");
  appId = `app_${randomString(20)}`;
  key = newApiKey(); testKey = newApiKey("test");
  await env.DB.prepare("INSERT INTO apps (id,name,display_name,allowed_origins,api_key_hash,api_key_prefix,created_at) VALUES (?,?,?,?,?,?,0)")
    .bind(appId, `n-${randomString(6).toLowerCase()}`, "Klausum", JSON.stringify(["https://klausum.study"]), await sha256Hex(key), key.slice(0, 14)).run();
  await env.DB.prepare("INSERT INTO api_keys (id,app_id,key_hash,key_prefix,created_at) VALUES (?,?,?,?,0)")
    .bind(`key_${randomString(12)}`, appId, await sha256Hex(testKey), testKey.slice(0, 14)).run().catch(() => {});
  sent = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (u: any, init?: any) => {
    sent.push({ url: String(u), body: JSON.parse(init.body) });
    return new Response("{}", { status: 200 });
  });
});
afterEach(() => vi.restoreAllMocks());

describe("notification emails", () => {
  it("are off until the owner sets a cap for the app", async () => {
    expect((await call(body())).status).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it("send one plain email with one-click unsubscribe headers and no trackers", async () => {
    await setCfg({ [appId]: 10 });
    const r = await call(body());
    expect(r.status).toBe(202);
    expect(sent).toHaveLength(1);
    const m = sent[0].body;
    expect(m.to).toEqual(["ama@example.com"]);
    expect(m.subject).toBe("Your 5-day streak ends tonight 🔥");
    expect(m.headers).toEqual({ "List-Unsubscribe": "<https://klausum.study/email-prefs?t=abc>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
    expect(m.html).toContain("https://klausum.study/dashboard");
    expect(m.text).toContain("Stop these emails: https://klausum.study/email-prefs?t=abc");
  });

  it("escapes HTML in every field", async () => {
    await setCfg({ [appId]: 10 });
    await call(body({ heading: "<script>x</script>", paragraphs: ["a & b <b>"] }));
    expect(sent[0].body.html).not.toContain("<script>");
    expect(sent[0].body.html).toContain("a &amp; b &lt;b&gt;");
  });

  it("refuse links to other sites, http links and unknown fields", async () => {
    await setCfg({ [appId]: 10 });
    expect((await call(body({ button: { label: "x", url: "https://evil.example/" } }))).status).toBe(400);
    expect((await call(body({ unsubscribe_url: "http://klausum.study/x" }))).status).toBe(400);
    expect((await call({ ...body(), bcc: "x@y.z" })).status).toBe(400);
    expect((await call(body({ image: { url: "https://evil.example/x.png", alt: "x" } }))).status).toBe(400);
    expect(sent).toHaveLength(0);
  });

  it("show the app's own picture and stat tiles", async () => {
    await setCfg({ [appId]: 10 });
    await call(body({ image: { url: "https://klausum.study/email/sono-happy.png", alt: "Sono" }, stats: [{ value: "5", label: "Day streak" }] }));
    const h = sent[0].body.html;
    expect(h).toContain('src="https://klausum.study/email/sono-happy.png"');
    expect(h).toContain("Day streak");
    expect(sent[0].body.text).toContain("Day streak: 5");
  });

  it("stop at the app cap and at the global budget that protects login codes", async () => {
    await setCfg({ [appId]: 2 }, 60);
    expect((await call(body())).status).toBe(202);
    expect((await call(body())).status).toBe(202);
    expect((await call(body())).status).toBe(429);
    await env.DB.exec("DELETE FROM stats_daily");
    await setCfg({ [appId]: 10 }, 1);
    expect((await call(body())).status).toBe(202);
    expect((await call(body())).status).toBe(429);
  });
});
