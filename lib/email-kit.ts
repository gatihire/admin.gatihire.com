/**
 * GatiHire email kit — one look for every email we send (admin + employer).
 *
 * KEEP IDENTICAL in admin.gatihire.com/lib/email-kit.ts and
 * employer.gatihire.com/lib/email-kit.ts (no shared package between repos).
 *
 * Truckinzy colour profile: navy header and buttons, blue for Google Meet and
 * links, orange only for "new"/attention. Table layout + inline styles so it
 * renders the same in Gmail, Outlook and phone mail apps.
 *
 * Helpers return HTML. Anything that came from a person (names, notes, job
 * titles) must go through esc() — the helpers that take plain text escape it
 * themselves (marked "text").
 */

export const BRAND = {
  navy: "#1E3A8A",
  blue: "#2563EB",
  blueSoft: "#EFF6FF",
  orange: "#F97316",
  orangeSoft: "#FFF7ED",
  ink: "#111827",
  ink2: "#4B5563",
  ink3: "#6B7280",
  line: "#E5E7EB",
  bg: "#F3F4F6",
  ok: "#16A34A",
  warn: "#D97706",
  bad: "#DC2626",
}
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"
const ASSETS = () => (process.env.EMAIL_ASSET_BASE || "https://employer.gatihire.com").replace(/\/$/, "")

export const esc = (s: unknown) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;")

export type Tone = "ok" | "warn" | "bad" | "info" | "new"
type Btn = { href: string; label: string; variant?: "primary" | "meet" | "outline" }

/** Paragraph. `html` is trusted markup; escape people's text before passing it. */
export const p = (html: string, o: { muted?: boolean; small?: boolean; tight?: boolean } = {}) =>
  `<p style="margin:0 0 ${o.tight ? 6 : 14}px;font-size:${o.small ? 13 : 15}px;line-height:1.55;color:${o.muted ? BRAND.ink2 : BRAND.ink}">${html}</p>`

/** Bold inline text (escaped). */
export const b = (text: unknown) => `<strong style="font-weight:600;color:${BRAND.ink}">${esc(text)}</strong>`

export function button({ href, label, variant = "primary" }: Btn, block = false) {
  const bg = variant === "meet" ? BRAND.blue : variant === "outline" ? "#FFFFFF" : BRAND.navy
  const fg = variant === "outline" ? BRAND.navy : "#FFFFFF"
  const border = variant === "outline" ? `1px solid ${BRAND.line}` : `1px solid ${bg}`
  return `<a href="${esc(href)}" style="display:${block ? "block" : "inline-block"};background:${bg};color:${fg};border:${border};text-decoration:none;font-weight:600;font-size:15px;line-height:20px;padding:12px 20px;border-radius:10px;${block ? "text-align:center;margin:0 0 8px;" : ""}">${esc(label)}</a>`
}

/** Quiet text link (text). */
export const link = (href: string, label: string) =>
  `<a href="${esc(href)}" style="color:${BRAND.blue};text-decoration:none;font-weight:500">${esc(label)}</a>`

/** One full-width button per option — the candidate's interview times. */
export const choices = (items: { href: string; label: string }[]) =>
  `<div style="margin:0 0 14px">${items.map((i) => button({ href: i.href, label: i.label, variant: "outline" }, true)).join("")}</div>`

/** Label/value facts (text). Empty values are skipped. */
export function details(rows: [string, unknown][]) {
  const r = rows.filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== "")
  if (!r.length) return ""
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px;border:1px solid ${BRAND.line};border-radius:10px;border-collapse:separate">
${r.map(([k, v], i) => `<tr><td style="padding:10px 14px;${i ? `border-top:1px solid ${BRAND.line};` : ""}font-size:13px;color:${BRAND.ink3};width:96px;vertical-align:top">${esc(k)}</td><td style="padding:10px 14px;${i ? `border-top:1px solid ${BRAND.line};` : ""}font-size:15px;color:${BRAND.ink};font-weight:500">${esc(v)}</td></tr>`).join("")}
</table>`
}

/** A quoted note from a person (text). */
export const note = (text: string, who?: string | null) =>
  `<div style="margin:0 0 16px;padding:12px 14px;background:${BRAND.bg};border-left:3px solid ${BRAND.navy};border-radius:6px;font-size:14px;line-height:1.5;color:${BRAND.ink}">“${esc(text)}”${who ? `<div style="margin-top:4px;font-size:12px;color:${BRAND.ink3}">${esc(who)}</div>` : ""}</div>`

/** Small status label (text). */
export function pill(text: string, tone: Tone = "info") {
  const c = { ok: [BRAND.ok, "#F0FDF4"], warn: [BRAND.warn, "#FFFBEB"], bad: [BRAND.bad, "#FEF2F2"], info: [BRAND.blue, BRAND.blueSoft], new: [BRAND.orange, BRAND.orangeSoft] }[tone]
  return `<span style="display:inline-block;padding:2px 8px;border-radius:999px;background:${c[1]};color:${c[0]};font-size:12px;font-weight:600">${esc(text)}</span>`
}

/** Big one-time code (text). */
export const code = (value: string) =>
  `<div style="margin:4px 0 18px;padding:16px;background:${BRAND.bg};border-radius:10px;text-align:center;font-size:30px;letter-spacing:8px;font-weight:700;color:${BRAND.ink};font-family:ui-monospace,Menlo,Consolas,monospace">${esc(value)}</div>`

/** Rows of people/items: title, optional subline and note (text). */
export const items = (list: { title: string; sub?: string | null; note?: string | null; tag?: string | null }[]) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 18px">${list
    .map((i, n) => `<tr><td style="padding:12px 0;${n ? `border-top:1px solid ${BRAND.line};` : ""}">
<div style="font-size:15px;font-weight:600;color:${BRAND.ink}">${esc(i.title)}${i.tag ? ` &nbsp;${pill(i.tag, "new")}` : ""}</div>
${i.sub ? `<div style="font-size:13px;color:${BRAND.ink2};margin-top:2px">${esc(i.sub)}</div>` : ""}
${i.note ? `<div style="font-size:13px;color:${BRAND.ink2};margin-top:6px;font-style:italic">“${esc(i.note)}”</div>` : ""}
</td></tr>`).join("")}</table>`

/** Google Meet: blue button + the raw link. */
export const meet = (href: string) =>
  `<div style="margin:0 0 18px">${button({ href, label: "Join Google Meet", variant: "meet" })}<div data-alt style="margin-top:8px;font-size:13px;color:${BRAND.ink3}">${esc(href.replace(/^https?:\/\//, ""))}</div></div>`

/** Plain bulleted list (text). */
export const bullets = (lines: string[]) =>
  `<ul style="margin:0 0 16px;padding-left:18px;color:${BRAND.ink2};font-size:14px;line-height:1.6">${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>`

export type Layout = {
  /** Inbox preview line (hidden in the body). */
  preheader?: string
  title: string
  /** First name for "Hi Ravi," — omit for HR/system mails. */
  greeting?: string | null
  body: string
  cta?: Btn
  secondary?: { href: string; label: string }
  /** One quiet line under the card. */
  footer?: string
  /** Small label above the title, e.g. "Action needed". */
  eyebrow?: { text: string; tone?: Tone }
}

export function layout(o: Layout) {
  const logo = `${ASSETS()}/brand/gatihire-email-white.png`
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(o.title)}</title></head>
<body style="margin:0;padding:0;background:${BRAND.bg};font-family:${FONT};-webkit-font-smoothing:antialiased">
${o.preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(o.preheader)}&#8199;&#65279;&#847;&#8199;&#65279;&#847;&#8199;&#65279;&#847;</div>` : ""}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${BRAND.bg}"><tr><td align="center" style="padding:28px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;background:#FFFFFF;border:1px solid ${BRAND.line};border-radius:14px;border-collapse:separate;overflow:hidden">
<tr><td style="background:${BRAND.navy};padding:18px 28px;border-radius:14px 14px 0 0"><img src="${esc(logo)}" width="120" height="20" alt="GatiHire" style="display:block;border:0;width:120px;height:auto"></td></tr>
<tr><td style="height:3px;line-height:3px;font-size:0;background:${BRAND.orange}">&nbsp;</td></tr>
<tr><td style="padding:28px 28px 8px">
${o.eyebrow ? `<div style="margin:0 0 10px">${pill(o.eyebrow.text, o.eyebrow.tone || "info")}</div>` : ""}
<h1 style="margin:0 0 16px;font-size:21px;line-height:1.3;font-weight:600;color:${BRAND.ink}">${esc(o.title)}</h1>
${o.greeting ? p(`Hi ${esc(o.greeting)},`) : ""}
${o.body}
</td></tr>
${o.cta || o.secondary ? `<tr><td style="padding:4px 28px 28px">${o.cta ? button(o.cta) : ""}${o.secondary ? `<div style="margin-top:14px;font-size:14px">${link(o.secondary.href, o.secondary.label)}</div>` : ""}</td></tr>` : `<tr><td style="padding:0 0 20px"></td></tr>`}
</table>
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="width:100%;max-width:560px"><tr><td style="padding:16px 28px;font-size:12px;line-height:1.6;color:${BRAND.ink3};text-align:center">
${o.footer ? `${esc(o.footer)}<br>` : ""}GatiHire by Truckinzy · <a href="mailto:hr@truckinzy.com" style="color:${BRAND.ink3}">hr@truckinzy.com</a>
</td></tr></table>
</td></tr></table></body></html>`
}

/** Plain-text twin of an email (for the text/plain part). */
export function textOf(html: string) {
  return html
    .replace(/<head[\s\S]*?<\/head>/i, "")
    .replace(/<div style="display:none[\s\S]*?<\/div>/i, "")
    .replace(/<div data-alt[\s\S]*?<\/div>/gi, "")
    .replace(/<a [^>]*href="mailto:[^"]+"[^>]*>([\s\S]*?)<\/a>/gi, "$1")
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, h, t) => `${t.replace(/<[^>]+>/g, "").trim()}: ${h.replace(/&amp;/g, "&")}`)
    .replace(/<\/td>\s*<td[^>]*>/gi, ": ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|tr|h\d|li|div)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/&#\d+;/g, "")
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
}
