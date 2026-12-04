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
 *  - One fixed, plain template: no images, no tracking pixels, no click-tracking links.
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
}).strict();
type NotifyBody = z.infer<typeof Body>;

/** Plain, readable on any phone, light and dark safe. No images, no trackers. */
export function notifyEmail(appName: string, b: NotifyBody) {
  const text = [b.heading, "", ...b.paragraphs.flatMap((p) => [p, ""]), `${b.button.label}: ${b.button.url}`, "",
    b.footer ?? `You get this because you use ${appName}.`, `Stop these emails: ${b.unsubscribe_url}`].join("\n");
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${esc(b.subject)}</title></head>
<body style="margin:0;padding:0;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1d1d1f">
<div style="display:none;max-height:0;overflow:hidden">${esc(b.preheader ?? b.paragraphs[0])}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:18px">
<tr><td style="padding:28px 28px 8px;font-size:13px;font-weight:600;color:#6e6e73">${esc(appName)}</td></tr>
<tr><td style="padding:0 28px;font-size:22px;line-height:1.3;font-weight:700">${esc(b.heading)}</td></tr>
${b.paragraphs.map((p) => `<tr><td style="padding:12px 28px 0;font-size:16px;line-height:1.5">${esc(p)}</td></tr>`).join("\n")}
<tr><td style="padding:24px 28px 28px"><a href="${esc(b.button.url)}" style="display:inline-block;background:#0071e3;color:#ffffff;text-decoration:none;font-weight:600;font-size:16px;padding:12px 22px;border-radius:12px">${esc(b.button.label)}</a></td></tr>
</table>
<p style="max-width:480px;margin:16px auto 0;font-size:12px;line-height:1.5;color:#86868b">${esc(b.footer ?? `You get this because you use ${appName}.`)} <a href="${esc(b.unsubscribe_url)}" style="color:#86868b">Stop these emails</a></p>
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
  if (!okHost(b.button.url) || !okHost(b.unsubscribe_url)) return c.json({ error: "invalid_request", reason: "link_not_allowed" }, 400);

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
