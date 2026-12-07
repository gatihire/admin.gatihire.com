"use client"

import Link from "next/link"
import { useCallback, useEffect, useMemo, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useToast } from "@/hooks/use-toast"
import { CheckCircle2, Copy, Loader2, RefreshCw, CalendarClock, AlertTriangle, Mail, UserX, Video, Briefcase, MessageCircle } from "lucide-react"
import type { ActivityRow, UpdateItem } from "@/lib/client-updates"

type Data = { needs: UpdateItem[]; upcoming: UpdateItem[]; inflight?: UpdateItem[]; activity: ActivityRow[]; counts: { needsAction: number; upcoming: number; unseen: number }; me: string | null; meet?: { on: boolean; organizer: string | null } }
type Tab = "needs" | "interviews" | "upcoming" | "activity"

const IST = "Asia/Kolkata"
const fmt = (iso: string) => new Date(iso).toLocaleString("en-IN", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: IST })
function ago(iso: string) {
  const m = Math.max(1, Math.round((Date.now() - Date.parse(iso)) / 60000))
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} d ago`
}
/** "2026-12-08" + "15:30" in IST → ISO. */
const istIso = (date: string, time: string) => (date && time ? new Date(`${date}T${time}:00+05:30`).toISOString() : "")
const istToday = (plus = 0) => new Date(Date.now() + 330 * 60_000 + plus * 86400_000).toISOString().slice(0, 10)

const KIND_ICON: Record<string, any> = {
  interview_request: CalendarClock, reschedule_request: CalendarClock, offer_times: CalendarClock,
  candidate_no_show: UserX, client_no_show: UserX, interview_cancelled: AlertTriangle,
  feedback_overdue: AlertTriangle, offer_response: CheckCircle2, email_failed: Mail, review_overdue: AlertTriangle, invite_failed: Video, candidate_not_interested: UserX, candidate_no_response: AlertTriangle, role_request: Briefcase, whatsapp_failed: MessageCircle, role_state: Briefcase,
}

function candidateMessage(i: UpdateItem): string {
  const first = String(i.candidate || "").split(" ")[0] || "there"
  const iv = i.interview
  const rn = iv && iv.round >= 2 ? "second interview" : "interview"
  const how = iv?.mode ? ({ video: "video call", phone: "phone call", in_person: "in-person meeting" } as Record<string, string>)[iv.mode] || iv.mode : "interview"
  switch (i.kind) {
    case "interview_request":
    case "reschedule_request":
      return `Hi ${first}, good news — ${i.clientName} would like a ${rn} with you for the ${i.jobTitle} role (${how}). Which of these times works for you?\n${(iv?.proposed || []).map((s, n) => `${n + 1}. ${fmt(s.start)}`).join("\n")}\nReply with the number, or tell us a better time. — GatiHire`
    case "offer_times":
      return `Hi ${first}, good news — ${i.clientName} would like a ${rn} with you for the ${i.jobTitle} role (${how}). Which days and times this week work for you? — GatiHire`
    case "interview_cancelled":
      return `Hi ${first}, ${i.clientName} has cancelled the ${rn} for ${i.jobTitle}${iv?.chosen ? ` on ${fmt(iv.chosen)}` : ""}. Sorry for the change — we'll update you soon. — GatiHire`
    case "candidate_no_show":
      return `Hi ${first}, we missed you at the ${rn} with ${i.clientName}${iv?.chosen ? ` (${fmt(iv.chosen)})` : ""}. Is everything okay? Are you still interested in the ${i.jobTitle} role? — GatiHire`
    case "client_no_show":
      return `Hi ${first}, apologies — ${i.clientName} couldn't make the ${rn}${iv?.chosen ? ` at ${fmt(iv.chosen)}` : ""}. They'll send new times shortly. — GatiHire`
    default:
      return ""
  }
}

type PostResult = { emails?: { name: string; email: string; ok: boolean; reason: string | null }[]; invite?: { state: string; meetLink?: string | null; reason?: string; warning?: string | null }; candidate?: { email: string; ok: boolean; reason: string | null } | null }

/** One line on the Google invite + candidate email, for the toast. */
function inviteSummary(j: PostResult): { text: string; bad: boolean } | null {
  const inv = j.invite
  if (!inv || inv.state === "skipped" || inv.state === "nothing") return null
  const cand = j.candidate ? (j.candidate.ok ? ` Candidate emailed (${j.candidate.email}).` : ` Candidate email failed: ${j.candidate.reason}.`) : ""
  if (inv.state === "sent") return { text: `Google Meet invite sent${inv.meetLink ? ` — ${inv.meetLink}` : ""}.${inv.warning ? ` ⚠ ${inv.warning}` : ""}${cand}`, bad: !!inv.warning || (!!j.candidate && !j.candidate.ok) }
  if (inv.state === "failed") return { text: `Meet invite NOT sent: ${inv.reason}. Client got a calendar file instead — use Retry in Needs action.${cand}`, bad: true }
  return null
}

function emailSummary(emails: { name: string; email: string; ok: boolean; reason: string | null }[]) {
  if (!emails?.length) return { text: "No client contact has portal access — tell them yourself.", bad: true }
  const ok = emails.filter((e) => e.ok), bad = emails.filter((e) => !e.ok)
  if (!bad.length) return { text: `Client emailed: ${ok.map((e) => e.name.split(" ")[0]).join(", ")} ✓`, bad: false }
  return { text: `${ok.length ? `Emailed ${ok.map((e) => e.name.split(" ")[0]).join(", ")}. ` : ""}Failed: ${bad.map((e) => `${e.email} — ${e.reason}`).join("; ")}`, bad: true }
}

function Row({ item, onDone, meetOn }: { item: UpdateItem; onDone: (key: string, text: string) => void; meetOn: boolean }) {
  const { toast } = useToast()
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [pick, setPick] = useState<string>(item.interview?.proposed?.[0]?.start || "")
  const [other, setOther] = useState({ date: istToday(1), time: "11:00" })
  const [useOther, setUseOther] = useState(!(item.interview?.proposed?.length))
  const [reason, setReason] = useState("")
  const [showUnavail, setShowUnavail] = useState(false)
  const [candEmail, setCandEmail] = useState(item.interview?.candidateEmail || "")
  const gatiMeet = item.interview?.mode === "video" && item.interview?.host !== "own"
  const [offer, setOffer] = useState([{ date: istToday(1), time: "11:00" }, { date: istToday(2), time: "15:00" }])
  const Icon = KIND_ICON[item.kind] || AlertTriangle
  const msg = candidateMessage(item)

  const post = async (url: string, body: any, done: string) => {
    setBusy(true); setErr(null)
    try {
      const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) { setErr(j.error || "Couldn't save."); toast({ title: "Not saved", description: j.error || "Couldn't save.", variant: "destructive" }); return }
      const e = j.emails ? emailSummary(j.emails) : null
      const inv = inviteSummary(j)
      const text = [e?.text, inv?.text].filter(Boolean).join(" ")
      toast({ title: `${done} ✓`, description: text || undefined, variant: e?.bad || inv?.bad ? "destructive" : undefined })
      onDone(item.key, `${done}${text ? ` · ${text}` : ""}`)
    } catch { setErr("Network problem — nothing was saved.") } finally { setBusy(false) }
  }
  const ivUrl = (a: string) => `/api/client-interviews/${item.interviewId}/${a}`
  /** Resend / resume, optionally copying the candidate's link for WhatsApp. */
  const linkAction = async (a: "resend-link" | "resume", copyOnly = false) => {
    setBusy(true); setErr(null)
    try {
      const r = await fetch(ivUrl(a), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) { setErr(j.error || "Couldn't do that."); return }
      if (copyOnly && j.link) {
        const first = String(item.candidate || "").split(" ")[0] || "there"
        await navigator.clipboard.writeText(`Hi ${first}, ${item.clientName} would like to interview you for ${item.jobTitle}. Please pick a time here: ${j.link} — GatiHire`).catch(() => {})
        toast({ title: "Message with link copied", description: "Paste it into WhatsApp. (The email was re-sent too.)" })
      } else {
        toast({ title: a === "resume" ? "Resumed. Times re-sent" : "Times re-sent by email and WhatsApp", description: j.candidate?.ok === false ? `Email failed: ${j.candidate.reason}` : undefined, variant: j.candidate?.ok === false ? "destructive" : undefined })
      }
      if (!copyOnly) onDone(item.key, a === "resume" ? "Resumed" : "Link re-sent")
    } catch { setErr("Network problem — nothing was sent.") } finally { setBusy(false) }
  }
  const copy = async () => { await navigator.clipboard.writeText(msg).catch(() => {}); toast({ title: "Message copied", description: "Paste it into WhatsApp for the candidate." }) }

  return (
    <li className={`rounded-xl border bg-white p-4 dark:bg-zinc-900 ${item.tone === "urgent" ? "border-l-4 border-l-rose-500" : item.tone === "action" ? "border-l-4 border-l-amber-500" : ""}`}>
      <div className="flex flex-wrap items-start gap-3">
        <Icon className={`mt-0.5 h-5 w-5 shrink-0 ${item.tone === "urgent" ? "text-rose-600" : item.tone === "action" ? "text-amber-600" : "text-zinc-400"}`} />
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-zinc-900 dark:text-zinc-100">{item.title}</p>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">{item.detail}</p>
          <p className="mt-1 text-xs text-zinc-400">{item.jobTitle}{item.jobId ? <> · <Link className="underline" href={`/jobs/${item.jobId}`}>open job</Link></> : null} · {ago(item.at)}</p>
        </div>
        {msg ? <Button variant="outline" size="sm" className="h-8 text-xs" onClick={copy}><Copy className="mr-1 h-3.5 w-3.5" />Copy message for candidate</Button> : null}
      </div>

      {/* inline actions */}
      {(item.kind === "interview_request" || item.kind === "reschedule_request") && item.interviewId ? (
        <div className="mt-3 space-y-2 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-800/50">
          <p className="text-xs font-medium text-zinc-500">Which time did {String(item.candidate).split(" ")[0]} agree to?</p>
          <div className="flex flex-wrap gap-2">
            {(item.interview?.proposed || []).map((s) => (
              <label key={s.start} className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 text-sm ${!useOther && pick === s.start ? "border-emerald-600 bg-emerald-50 dark:bg-emerald-950/30" : "bg-white dark:bg-zinc-900"}`}>
                <input type="radio" name={`p-${item.key}`} checked={!useOther && pick === s.start} onChange={() => { setUseOther(false); setPick(s.start) }} />{fmt(s.start)}
              </label>
            ))}
            <label className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 text-sm ${useOther ? "border-emerald-600 bg-emerald-50 dark:bg-emerald-950/30" : "bg-white dark:bg-zinc-900"}`}>
              <input type="radio" name={`p-${item.key}`} checked={useOther} onChange={() => setUseOther(true)} />Another time (agreed with client)
            </label>
          </div>
          {useOther ? (
            <div className="flex flex-wrap items-center gap-2">
              <Input type="date" className="h-8 w-40" value={other.date} min={istToday(0)} onChange={(e) => setOther({ ...other, date: e.target.value })} />
              <Input type="time" step={1800} className="h-8 w-28" value={other.time} onChange={(e) => setOther({ ...other, time: e.target.value })} />
              <span className="text-xs text-zinc-500">IST</span>
            </div>
          ) : null}
          {meetOn ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400">
              <span>Candidate email for the invite</span>
              <Input type="email" className="h-8 w-64" value={candEmail} onChange={(e) => setCandEmail(e.target.value)} placeholder="name@example.com" />
              <span>{gatiMeet ? "We'll create a Google Meet and invite the candidate, the client's contacts and you." : "We'll send a calendar invite to the candidate, the client's contacts and you."}</span>
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" className="h-8 bg-emerald-700 text-xs text-white hover:bg-emerald-800" disabled={busy} onClick={() => post(ivUrl("confirm"), { start: useOther ? istIso(other.date, other.time) : pick, candidateEmail: meetOn ? candEmail.trim() : undefined }, meetOn ? "Interview confirmed" : "Interview confirmed — client emailed with calendar invite")}>
              {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}Confirm {useOther ? "this time" : pick ? fmt(pick) : ""}
            </Button>
            <Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy} onClick={() => setShowUnavail((v) => !v)}>Candidate can&apos;t make any</Button>
          </div>
          {showUnavail ? (
            <div className="flex flex-wrap items-center gap-2">
              <Input className="h-8 max-w-md" placeholder="Reason for the client (optional) e.g. travelling till Friday" value={reason} onChange={(e) => setReason(e.target.value)} />
              <Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy} onClick={() => post(ivUrl("unavailable"), { reason }, "Client asked for new times")}>Ask client for new times</Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {item.kind === "offer_times" && item.interviewId ? (
        <div className="mt-3 space-y-2 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-800/50">
          <p className="text-xs font-medium text-zinc-500">Times {String(item.candidate).split(" ")[0]} can do (IST) — the client picks one:</p>
          {offer.map((o, n) => (
            <div key={n} className="flex items-center gap-2">
              <Input type="date" className="h-8 w-40" value={o.date} min={istToday(0)} onChange={(e) => setOffer(offer.map((x, i) => (i === n ? { ...x, date: e.target.value } : x)))} />
              <Input type="time" step={1800} className="h-8 w-28" value={o.time} onChange={(e) => setOffer(offer.map((x, i) => (i === n ? { ...x, time: e.target.value } : x)))} />
              {offer.length > 1 ? <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={() => setOffer(offer.filter((_, i) => i !== n))}>Remove</Button> : null}
            </div>
          ))}
          <div className="flex gap-2">
            {offer.length < 3 ? <Button variant="ghost" size="sm" className="h-8 text-xs" onClick={() => setOffer([...offer, { date: istToday(offer.length + 1), time: "11:00" }])}>+ Add time</Button> : null}
            <Button size="sm" className="h-8 bg-emerald-700 text-xs text-white hover:bg-emerald-800" disabled={busy} onClick={() => post(ivUrl("offer-times"), { slots: offer.map((o) => ({ start: istIso(o.date, o.time) })) }, "Times sent to the client")}>
              {busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}Send times to client
            </Button>
          </div>
        </div>
      ) : null}

      {(item.kind === "candidate_no_response" || item.kind === "candidate_not_interested") && item.interviewId ? (
        <div className="mt-3 space-y-2 rounded-lg bg-zinc-50 p-3 dark:bg-zinc-800/50">
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-600 dark:text-zinc-400">
            <span>Candidate email</span>
            <Input type="email" className="h-8 w-64" value={candEmail} onChange={(e) => setCandEmail(e.target.value)} />
            {candEmail !== (item.interview?.candidateEmail || "") ? <Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy} onClick={() => post(ivUrl("set-email"), { email: candEmail }, "Email updated")}>Save email</Button> : null}
          </div>
          <div className="flex flex-wrap gap-2">
            {item.kind === "candidate_not_interested"
              ? <Button size="sm" className="h-8 bg-emerald-700 text-xs text-white hover:bg-emerald-800" disabled={busy} onClick={() => linkAction("resume")}>Still interested — resume (re-send times)</Button>
              : <Button size="sm" className="h-8 bg-emerald-700 text-xs text-white hover:bg-emerald-800" disabled={busy} onClick={() => linkAction("resend-link")}>Resend times (email + WhatsApp)</Button>}
            <Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy} onClick={() => linkAction("resend-link", true)}>Copy link for WhatsApp</Button>
            <Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy} onClick={() => post(ivUrl("pause"), {}, "You're handling this one — automatic messages paused")}>I&apos;ll handle it (pause automation)</Button>
            {item.jobId ? <Link className="inline-flex h-8 items-center rounded-md border px-3 text-xs" href={`/jobs/${item.jobId}`}>Pull back on the job page</Link> : null}
          </div>
          {(item.interview?.proposed || []).length ? <p className="text-xs text-zinc-500">Agreed a time on the phone? Use Confirm below on the request, or confirm from the job page.</p> : null}
        </div>
      ) : null}
      {item.kind === "invite_failed" && item.interviewId && item.interview?.inviteStatus === "failed" ? (
        <div className="mt-3"><Button size="sm" className="h-8 bg-emerald-700 text-xs text-white hover:bg-emerald-800" disabled={busy} onClick={() => post(ivUrl("retry-invite"), {}, "Meet invite sent")}>{busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}Retry sending the invite</Button></div>
      ) : null}
      {(item.kind === "candidate_no_show" || item.kind === "client_no_show" || item.kind === "interview_cancelled") && item.interviewId ? (
        <div className="mt-3"><Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy} onClick={() => post(ivUrl("done"), {}, "Marked done")}>{busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}I&apos;ve told the candidate — done</Button></div>
      ) : null}
      {item.kind === "offer_response" && item.eventId ? (
        <div className="mt-3"><Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy} onClick={() => post("/api/client-updates/seen", { ids: [item.eventId] }, "Marked done")}>Done</Button></div>
      ) : null}
      {item.kind === "role_state" && item.eventId ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {item.jobId ? <Link className="inline-flex h-8 items-center rounded-md border px-3 text-xs" href={`/jobs/${item.jobId}`}>Open job</Link> : null}
          <Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy} onClick={() => post("/api/client-updates/seen", { ids: [item.eventId] }, "Marked done")}>Done</Button>
        </div>
      ) : null}
      {item.kind === "role_request" && item.eventId ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {item.jobId ? <Link className="inline-flex h-8 items-center rounded-md bg-emerald-700 px-3 text-xs font-medium text-white hover:bg-emerald-800" href={`/jobs/${item.jobId}`}>Open draft job</Link> : null}
          <Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy} onClick={() => post("/api/client-updates/seen", { ids: [item.eventId] }, "Marked done")}>Done</Button>
        </div>
      ) : null}
      {item.kind === "whatsapp_failed" && item.eventId ? (
        <div className="mt-3"><Button size="sm" variant="outline" className="h-8 text-xs" disabled={busy} onClick={() => post("/api/client-updates/seen", { ids: [item.eventId] }, "Marked done")}>Done</Button></div>
      ) : null}
      {err ? <p className="mt-2 text-sm text-rose-600">{err}</p> : null}
    </li>
  )
}

const WAIT: Record<string, { label: string; cls: string }> = {
  candidate: { label: "Waiting on candidate", cls: "bg-sky-50 text-sky-800" },
  client: { label: "Waiting on client", cls: "bg-amber-50 text-amber-800" },
  gatihire: { label: "Needs HR", cls: "bg-rose-50 text-rose-700" },
  nobody: { label: "On track", cls: "bg-emerald-50 text-emerald-800" },
}

/** One interview in flight: plain state + who it waits on + expandable timeline. */
function InterviewRow({ u }: { u: UpdateItem }) {
  const [open, setOpen] = useState(false)
  const w = WAIT[u.waitingOn || "nobody"]
  return (
    <li className="p-4">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="font-semibold">{u.candidate} · {u.clientName} <span className="font-normal text-zinc-500">· {u.jobTitle}</span></p>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">{u.state}</p>
        </div>
        <span className={`rounded-md px-2 py-0.5 text-xs font-medium ${w.cls}`}>{w.label}</span>
        {u.interview?.meetLink ? <a href={u.interview.meetLink} target="_blank" rel="noreferrer" className="text-xs font-semibold text-[#1a73e8] underline">Meet</a> : null}
        <button className="text-xs text-zinc-500 underline" onClick={() => setOpen((v) => !v)}>{open ? "Hide" : "Timeline"}{u.timeline?.length ? ` (${u.timeline.length})` : ""}</button>
      </div>
      {open ? (
        <ol className="mt-3 space-y-1 border-l pl-4 text-sm">
          {(u.timeline || []).map((t, i) => <li key={i} className="text-zinc-600 dark:text-zinc-400"><span className="mr-2 text-xs text-zinc-400">{fmt(t.at)}</span>{t.text}</li>)}
          {!u.timeline?.length ? <li className="text-zinc-400">No events recorded yet.</li> : null}
        </ol>
      ) : null}
    </li>
  )
}

export function ClientUpdatesView() {
  const [data, setData] = useState<Data | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>("needs")
  const [mine, setMine] = useState(false)
  const [client, setClient] = useState("all")
  const [done, setDone] = useState<Record<string, string>>({})
  const [sel, setSel] = useState(0)
  const { toast } = useToast()

  const load = useCallback(async () => {
    setErr(null)
    try {
      const r = await fetch("/api/client-updates", { cache: "no-store" })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error || "Couldn't load.")
      setData(j)
      try { sessionStorage.removeItem("client-updates-count") } catch {}
    } catch (e: any) { setErr(e.message) }
  }, [])
  useEffect(() => { void load() }, [load])

  const clients = useMemo(() => [...new Set([...(data?.needs || []), ...(data?.upcoming || [])].map((n) => n.clientName))].sort(), [data])
  const keep = (n: { recruiterEmail?: string | null; clientName: string }) => (!mine || !data?.me || n.recruiterEmail === data.me) && (client === "all" || n.clientName === client)
  const needs = (data?.needs || []).filter(keep)
  const upcoming = (data?.upcoming || []).filter(keep)
  const inflight = (data?.inflight || []).filter(keep)
  const activity = (data?.activity || []).filter((a) => client === "all" || a.clientName === client)

  // J/K moves through the queue (not while typing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (tab !== "needs" || (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT"))) return
      if (e.key === "j") setSel((x) => Math.min(x + 1, Math.max(0, needs.length - 1)))
      if (e.key === "k") setSel((x) => Math.max(0, x - 1))
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [tab, needs.length])

  const markAllSeen = async () => {
    const r = await fetch("/api/client-updates/seen", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ all: true }) })
    toast({ title: r.ok ? "All activity marked as seen" : "Couldn't mark as seen", variant: r.ok ? undefined : "destructive" })
    if (r.ok) void load()
  }

  return (
    <div className="mx-auto w-full max-w-7xl">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Client desk</h1>
          <p className="text-sm text-muted-foreground">What clients and candidates did, and what needs you next.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select className="h-9 rounded-md border bg-white px-2 text-sm dark:bg-zinc-900" value={client} onChange={(e) => setClient(e.target.value)} aria-label="Client">
            <option value="all">All clients</option>
            {clients.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <div className="inline-flex overflow-hidden rounded-md border text-sm">
            <button className={`px-3 py-1.5 ${!mine ? "bg-zinc-900 text-white" : "bg-white dark:bg-zinc-900"}`} onClick={() => setMine(false)}>Everyone</button>
            <button className={`px-3 py-1.5 ${mine ? "bg-zinc-900 text-white" : "bg-white dark:bg-zinc-900"}`} onClick={() => setMine(true)}>My jobs</button>
          </div>
          <Button variant="outline" size="sm" onClick={() => void load()}><RefreshCw className="mr-1 h-3.5 w-3.5" />Refresh</Button>
        </div>
      </div>

      <div className="mb-4 flex gap-1 border-b">
        {([["needs", `My actions`, needs.filter((n) => !done[n.key]).length], ["interviews", "Scheduling", inflight.length], ["upcoming", "Upcoming", upcoming.length], ["activity", "Activity", data?.counts.unseen || 0]] as [Tab, string, number][]).map(([id, label, n]) => (
          <button key={id} onClick={() => setTab(id)} className={`-mb-px border-b-2 px-3 py-2 text-sm ${tab === id ? "border-zinc-900 font-semibold text-zinc-900 dark:border-white dark:text-white" : "border-transparent text-zinc-500"}`}>
            {label} <span className={`ml-1 rounded px-1.5 text-xs ${id === "needs" && n ? "bg-amber-100 text-amber-800" : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800"}`}>{n}</span>
          </button>
        ))}
      </div>

      {err ? <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{err}</p> : null}
      {!data && !err ? <div className="flex items-center gap-2 py-10 text-sm text-zinc-500"><Loader2 className="h-4 w-4 animate-spin" />Loading client updates…</div> : null}

      {data && tab === "needs" ? (
        needs.length ? (
          <div className="grid gap-4 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)]">
            <ul className="max-h-[calc(100vh-240px)] overflow-y-auto rounded-xl border bg-white dark:bg-zinc-900" role="listbox" aria-label="Queue">
              {needs.map((n, i) => (
                <li key={n.key} role="option" aria-selected={sel === i}>
                  <button onClick={() => setSel(i)} className={`flex w-full items-start gap-3 border-b px-4 py-3 text-left last:border-b-0 ${sel === i ? "bg-sky-50 dark:bg-sky-950/30" : "hover:bg-zinc-50 dark:hover:bg-zinc-800/50"}`}>
                    <span className={`mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${done[n.key] ? "bg-emerald-500" : n.tone === "urgent" ? "bg-rose-500" : n.tone === "action" ? "bg-amber-500" : "bg-zinc-300"}`} aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className={`block text-sm font-medium ${done[n.key] ? "text-zinc-400 line-through" : "text-zinc-900 dark:text-zinc-100"}`}>{n.title}</span>
                      <span className="block truncate text-xs text-zinc-500">{n.clientName} · {n.jobTitle} · {ago(n.at)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="min-w-0">
              {(() => {
                const n = needs[Math.min(sel, needs.length - 1)]
                if (!n) return null
                const tl = n.interviewId ? (data.inflight || []).find((x) => x.interviewId === n.interviewId)?.timeline || [] : []
                return (
                  <div className="space-y-3">
                    {done[n.key] ? <p className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800 dark:bg-emerald-950/30"><CheckCircle2 className="h-4 w-4" /><span><b>{n.title}</b> · {done[n.key]}</span></p>
                      : <ul><Row key={n.key} item={n} meetOn={!!data.meet?.on} onDone={(k, t) => { setDone((d) => ({ ...d, [k]: t })); setSel((x) => Math.min(x + 1, needs.length - 1)) }} /></ul>}
                    {tl.length ? (
                      <div className="rounded-xl border bg-white p-4 dark:bg-zinc-900">
                        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">Timeline</p>
                        <ol className="space-y-1 border-l pl-4 text-sm">{tl.map((t, i) => <li key={i} className="text-zinc-600 dark:text-zinc-400"><span className="mr-2 text-xs text-zinc-400">{fmt(t.at)}</span>{t.text}</li>)}</ol>
                      </div>
                    ) : null}
                    <p className="text-xs text-zinc-400">J / K to move through the queue</p>
                  </div>
                )
              })()}
            </div>
          </div>
        ) : <p className="rounded-xl border border-dashed p-10 text-center text-sm text-zinc-500">Nothing needs you right now. New client actions appear here and in Today.</p>
      ) : null}

      {data && tab === "interviews" ? (
        inflight.length ? (
          <ul className="divide-y rounded-xl border bg-white dark:bg-zinc-900">
            {inflight.map((u) => <InterviewRow key={u.key} u={u} />)}
          </ul>
        ) : <p className="rounded-xl border border-dashed p-10 text-center text-sm text-zinc-500">No interviews in progress.</p>
      ) : null}

      {data && tab === "upcoming" ? (
        upcoming.length ? (
          <ul className="divide-y rounded-xl border bg-white dark:bg-zinc-900">
            {upcoming.map((u) => (
              <li key={u.key} className="flex flex-wrap items-center gap-3 p-4">
                <CalendarClock className="h-5 w-5 text-emerald-700" />
                <div className="min-w-0 flex-1"><p className="font-semibold">{u.title}</p><p className="text-sm text-zinc-500">{u.detail}{u.interview?.location && !u.interview?.meetLink ? ` · ${u.interview.location}` : ""} · {u.jobTitle}</p></div>
                {u.interview?.meetLink ? <a href={u.interview.meetLink} target="_blank" rel="noreferrer" className="inline-flex h-8 items-center rounded-md bg-[#1a73e8] px-3 text-xs font-semibold text-white"><Video className="mr-1 h-3.5 w-3.5" />Join Meet</a> : null}
                <Button variant="outline" size="sm" className="h-8 text-xs" onClick={async () => { await navigator.clipboard.writeText(`Hi ${String(u.candidate).split(" ")[0]}, reminder: your interview with ${u.clientName} for ${u.jobTitle} is on ${fmt(u.interview!.chosen!)}${u.interview?.meetLink ? `. Join here: ${u.interview.meetLink} (join 5 min early)` : u.interview?.location ? ` — ${u.interview.location}` : ""}. All the best! — GatiHire`).catch(() => {}); toast({ title: "Reminder copied", description: "Paste it into WhatsApp for the candidate." }) }}><Copy className="mr-1 h-3.5 w-3.5" />Copy reminder for candidate</Button>
              </li>
            ))}
          </ul>
        ) : <p className="rounded-xl border border-dashed p-10 text-center text-sm text-zinc-500">No interviews booked in the next 14 days.</p>
      ) : null}

      {data && tab === "activity" ? (
        <>
          <div className="mb-2 flex justify-end"><Button variant="ghost" size="sm" onClick={markAllSeen}>Mark all as seen</Button></div>
          <ul className="divide-y rounded-xl border bg-white text-sm dark:bg-zinc-900">
            {activity.map((a) => (
              <li key={a.id} className={`flex flex-wrap items-baseline gap-2 px-4 py-2.5 ${a.seen ? "" : "bg-amber-50/50 dark:bg-amber-950/10"}`}>
                {!a.seen ? <span className="h-2 w-2 rounded-full bg-amber-500" aria-label="new" /> : null}
                <span className="font-medium">{a.clientName}</span>
                <span className="text-zinc-600 dark:text-zinc-400">· {a.who} {a.text}</span>
                {a.jobTitle ? <span className="text-zinc-400">· {a.jobId ? <Link className="hover:underline" href={`/jobs/${a.jobId}`}>{a.jobTitle}</Link> : a.jobTitle}</span> : null}
                <span className="ml-auto text-xs text-zinc-400">{ago(a.at)}</span>
              </li>
            ))}
            {!activity.length ? <li className="p-10 text-center text-zinc-500">No client activity yet.</li> : null}
          </ul>
        </>
      ) : null}
    </div>
  )
}
