/**
 * Notification emails (study reminders, weekly reports) for apps we run — NOT bulk mail.
 *
 *  POST /v1/email/notify  (app API key)
 *  { to, category, subject, preheader?, heading, paragraphs[], button:{label,url}, unsubscribe_url }
 *
 * Rules, all enforced here:
 *  - Off for every app until the owner sets a cap in settings key "notify":
 *      {"apps": {"<app_id>": 40}, "global": 60}
 *    "global" protects the free email quota for login codes (Resend: 100/day).
 *  - One fixed template. An optional picture and up to 3 stat tiles, served from the app's own site
 *    (same image for everyone, so it can't track opens). No tracking pixels, no click-tracking links.
 *  - Every email carries List-Unsubscribe + List-Unsubscribe-Post (one-click, RFC 8058).
 *  - Button and unsubscribe links must be https on one of the app's allowed origins.
 *  - Test keys (kotp_test_) run every check and send nothing.
 */
import { Hono } from "hono";
import { z } from "zod";
import type { Env } from "./index";
import { preflight, requireApiKey, type Vars } from "./auth";
import { tryProviders, type Attempt } from "./delivery";
import { EMAIL_PROVIDERS } from "./email";
import { statStmt, utcDay } from "./stats";

export type NotifySettings = { apps: Record<string, number>; global: number };
export const DEFAULT_NOTIFY: NotifySettings = { apps: {}, global: 60 };

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
const Url = z.string().url().max(500).refine((u) => u.startsWith("https://"), "https only");

const Body = z.object({
  to: z.string().trim().toLowerCase().email().max(254),
  category: z.string().regex(/^[a-z_]{2,30}$/),
  subject: z.string().min(3).max(90),
  preheader: z.string().max(140).optional(),
  heading: z.string().min(1).max(90),
  paragraphs: z.array(z.string().min(1).max(500)).min(1).max(5),
  button: z.object({ label: z.string().min(1).max(40), url: Url }),
  unsubscribe_url: Url,
  footer: z.string().max(200).optional(),
  image: z.object({ url: Url, alt: z.string().max(80) }).strict().optional(),
  stats: z.array(z.object({ value: z.string().min(1).max(12), label: z.string().min(1).max(20), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional() }).strict()).max(3).optional(),
  logo: Url.optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
}).strict();
type NotifyBody = z.infer<typeof Body>;

/** Big, friendly, centred layout that works on any phone, light or dark. No trackers. */
export function notifyEmail(appName: string, b: NotifyBody) {
  const accent = b.color ?? "#1cb0f6";
  const stats = b.stats ?? [];
  const text = [b.heading, "", ...stats.map((x) => `${x.label}: ${x.value}`), ...(stats.length ? [""] : []), ...b.paragraphs.flatMap((p) => [p, ""]),
    `${b.button.label}: ${b.button.url}`, "", b.footer ?? `You get this because you use ${appName}.`, `Stop these emails: ${b.unsubscribe_url}`].join("\n");
  const statRow = stats.length ? `<tr><td style="padding:8px 20px 4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${stats.map((x) =>
    `<td align="center" width="${Math.floor(100 / stats.length)}%" style="padding:8px 4px"><div style="font-size:34px;line-height:1.1;font-weight:800;color:${x.color ?? "#ff9600"}">${esc(x.value)}</div><div style="font-size:15px;color:#777777;padding-top:4px">${esc(x.label)}</div></td>`).join("")}</tr></table></td></tr>` : "";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${esc(b.subject)}</title></head>
<body style="margin:0;padding:0;background:#f7f7f7;font-family:'Nunito','Segoe UI',-apple-system,BlinkMacSystemFont,Roboto,Arial,sans-serif;color:#3c3c3c">
<div style="display:none;max-height:0;overflow:hidden">${esc(b.preheader ?? b.paragraphs[0])}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:24px">
${b.logo ? `<tr><td align="center" style="padding:28px 24px 0"><img src="${esc(b.logo)}" width="56" height="56" alt="" style="display:block;width:56px;height:56px;border:0;border-radius:14px"></td></tr>` : ""}
<tr><td align="center" style="padding:${b.logo ? 8 : 28}px 24px 4px;font-size:26px;font-weight:800;letter-spacing:-0.5px;color:${accent}">${esc(appName.toLowerCase())}</td></tr>
${b.image ? `<tr><td align="center" style="padding:12px 24px 0"><img src="${esc(b.image.url)}" width="180" height="180" alt="${esc(b.image.alt)}" style="display:block;width:180px;height:180px;border:0"></td></tr>` : ""}
<tr><td align="center" style="padding:16px 28px 0;font-size:28px;line-height:1.2;font-weight:800;color:#3c3c3c">${esc(b.heading)}</td></tr>
${statRow}
${b.paragraphs.map((p) => `<tr><td align="center" style="padding:12px 32px 0;font-size:17px;line-height:1.5;color:#4b4b4b">${esc(p)}</td></tr>`).join("\n")}
<tr><td align="center" style="padding:28px 28px 32px"><a href="${esc(b.button.url)}" style="display:block;max-width:320px;background:${accent};color:#ffffff;text-decoration:none;font-weight:800;font-size:17px;letter-spacing:0.8px;text-transform:uppercase;padding:15px 20px;border-radius:16px;border-bottom:4px solid rgba(0,0,0,0.2)">${esc(b.button.label)}</a></td></tr>
</table>
<p style="max-width:440px;margin:18px auto 0;font-size:13px;line-height:1.5;color:#8a8a8a;text-align:center">${esc(b.footer ?? `You get this because you use ${appName}.`)}<br><a href="${esc(b.unsubscribe_url)}" style="color:#8a8a8a">Unsubscribe</a></p>
</td></tr></table></body></html>`;
  return { subject: b.subject, text, html, headers: { "List-Unsubscribe": `<${b.unsubscribe_url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } };
}

export const notify = new Hono<{ Bindings: Env; Variables: Vars }>();
notify.use("*", preflight);
notify.use("*", requireApiKey);

notify.post("/notify", async (c) => {
  const parsed = Body.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
  const b = parsed.data;
  const app = c.get("app");

  // Links only to the app's own sites.
  const okHost = (u: string) => app.allowed_origins.some((o) => { try { return new URL(u).origin === new URL(o).origin; } catch { return false; } });
  if (!okHost(b.button.url) || !okHost(b.unsubscribe_url) || (b.image && !okHost(b.image.url)) || (b.logo && !okHost(b.logo))) return c.json({ error: "invalid_request", reason: "link_not_allowed" }, 400);

  const day = utcDay();
  const { results } = await c.env.DB.prepare(
    "SELECT key, value FROM settings WHERE key='notify' UNION ALL SELECT key, CAST(count AS TEXT) FROM stats_daily WHERE day=? AND key IN ('notify:sent', ?)",
  ).bind(day, `notify:sent:${app.id}`).all<{ key: string; value: string }>();
  const cfg: NotifySettings = JSON.parse(results.find((r) => r.key === "notify")?.value ?? "null") ?? DEFAULT_NOTIFY;
  const appCap = cfg.apps[app.id] ?? 0;
  if (appCap <= 0) return c.json({ error: "notify_disabled" }, 403);
  const sentAll = Number(results.find((r) => r.key === "notify:sent")?.value ?? 0);
  const sentApp = Number(results.find((r) => r.key === `notify:sent:${app.id}`)?.value ?? 0);
  if (sentApp >= appCap || sentAll >= cfg.global) return c.json({ error: "daily_budget_used", retry_after: 3600 }, 429, { "Retry-After": "3600" });

  if (c.get("testMode")) return c.json({ sent: false, test: true, preview: notifyEmail(app.display_name || app.name, b) }, 202);

  const mail = { to: b.to, ...notifyEmail(app.display_name || app.name, b) };
  const attempts: Attempt[] = [];
  const provider = await tryProviders(c.env, (["resend", "ahasend"] as const).map((name) => ({ name, send: () => EMAIL_PROVIDERS[name](c.env, mail) })), attempts);
  await c.env.DB.batch([
    statStmt(c.env.DB, `notify:${provider ? "sent" : "failed"}`),
    ...(provider ? [statStmt(c.env.DB, `notify:sent:${app.id}`), statStmt(c.env.DB, `notify:cat:${b.category}`)] : []),
  ]);
  if (!provider) {
    console.error("notify failed:", attempts.map((a) => a.error).join(" | "));
    return c.json({ error: "delivery_failed" }, 502);
  }
  return c.json({ sent: true, provider }, 202);
});
