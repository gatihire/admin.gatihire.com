"use client"

import { useEffect, useMemo, useState } from "react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { CheckCircle2, XCircle, AlertTriangle, Loader2, Copy, RotateCw, Plus, Mail } from "lucide-react"
import { useToast } from "@/hooks/use-toast"

type Contact = { id: string; name: string; email: string; whatsapp: string | null; designation: string | null; portal_access: boolean; is_primary: boolean }
type Missing = { key: string; label: string; placeholder: string }
type Proof = { cv: boolean; whatsapp: boolean; call: boolean; needsNote: boolean; missing?: Missing[] }
type Cand = { applicationId: string; candidateId: string; name: string; role: string | null; status: string; blocked: string | null; proof: Proof | null }
type Prep = { job: { id: string; title: string }; client: { id: string; name: string } | null; contacts: Contact[]; candidates: Cand[]; preview: { subject: string; html: string } }
type Result = { contactId: string; name: string; email: string; ok: boolean; reason: string | null; at: string; signInLink: string | null }
type Outcome = { shareId: string; shared: number; results: Result[]; skipped: { name: string; reason: string }[] }

function Step({ n, title, children, tone }: { n: number; title: string; children: React.ReactNode; tone?: "bad" }) {
  return (
    <section className={`rounded-xl border p-4 ${tone === "bad" ? "border-red-200 bg-red-50/60" : "bg-white dark:bg-zinc-900"}`}>
      <div className="mb-3 flex items-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-zinc-900 text-xs font-bold text-white dark:bg-white dark:text-zinc-900">{n}</span>
        <h3 className="text-sm font-semibold">{title}</h3>
      </div>
      {children}
    </section>
  )
}

function ProofChips({ p }: { p: Proof }) {
  const chip = (ok: boolean, label: string) => (
    <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${ok ? "bg-emerald-50 text-emerald-700" : "bg-zinc-100 text-zinc-400 line-through"}`}>{label}</span>
  )
  return <div className="flex gap-1">{chip(p.cv, "CV match")}{chip(p.whatsapp, "WhatsApp answers")}{chip(p.call, "AI call")}</div>
}

/** Details the client always needs, missing on this candidate: fill them here before sharing. */
function MissingFacts({ jobId, candidateId, missing, onSaved }: { jobId: string; candidateId: string; missing: Missing[]; onSaved: (keys: string[]) => void }) {
  const [vals, setVals] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const filled = Object.values(vals).some((v) => v.trim())
  const save = async () => {
    setBusy(true); setErr(null)
    try {
      const res = await fetch(`/api/jobs/${jobId}/client-share/facts`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ candidateId, values: vals }) })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(j.error || "Couldn't save."); return }
      onSaved(j.saved || []); setVals({})
    } catch { setErr("Couldn't save. Check your connection.") } finally { setBusy(false) }
  }
  return (
    <div className="mt-2 rounded-md border border-amber-300 bg-amber-50 p-2.5 dark:border-amber-700 dark:bg-amber-950/30">
      <p className="flex items-center gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-300"><AlertTriangle className="h-3.5 w-3.5" />Missing for the client: {missing.map((m) => m.label.replace(" (years)", "")).join(", ")}</p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        {missing.map((m) => (
          <label key={m.key} className="text-[11px] text-zinc-600 dark:text-zinc-400">{m.label}
            <Input className="mt-0.5 h-8 bg-white text-sm dark:bg-zinc-900" value={vals[m.key] || ""} maxLength={80} placeholder={m.placeholder} onChange={(e) => setVals((v) => ({ ...v, [m.key]: e.target.value }))} />
          </label>
        ))}
      </div>
      <div className="mt-2 flex items-center gap-2">
        <Button size="sm" variant="outline" className="h-7 bg-white text-xs" disabled={!filled || busy} onClick={save}>{busy ? "Saving…" : "Save to profile"}</Button>
        <span className="text-[11px] text-amber-800/80 dark:text-amber-300/80">Ask the candidate if you don&apos;t know. The client sees these on the profile.</span>
      </div>
      {err ? <p className="mt-1 text-xs text-red-600">{err}</p> : null}
    </div>
  )
}

function AddContact({ clientId, onAdded }: { clientId: string; onAdded: (c: Contact) => void }) {
  const [f, setF] = useState({ name: "", email: "", whatsapp: "", designation: "" })
  const [err, setErr] = useState<{ msg: string; field?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const save = async () => {
    setBusy(true); setErr(null)
    try {
      const res = await fetch(`/api/clients/${clientId}/contacts`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(f) })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setErr({ msg: j.error || "Couldn't add the contact.", field: j.field }); return }
      onAdded(j.contact); setF({ name: "", email: "", whatsapp: "", designation: "" })
    } finally { setBusy(false) }
  }
  const bad = (k: string) => (err?.field === k ? "border-red-400" : "")
  return (
    <div className="mt-2 grid gap-2 rounded-lg border border-dashed p-3 sm:grid-cols-2">
      <Input placeholder="Name *" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} className={bad("name")} />
      <Input placeholder="Work email *" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} className={bad("email")} />
      <Input placeholder="WhatsApp (10 digits or +country)" value={f.whatsapp} onChange={(e) => setF({ ...f, whatsapp: e.target.value })} className={bad("whatsapp")} />
      <Input placeholder="Designation" value={f.designation} onChange={(e) => setF({ ...f, designation: e.target.value })} />
      {err ? <p className="text-xs text-red-600 sm:col-span-2">{err.msg}</p> : null}
      <div className="sm:col-span-2"><Button size="sm" onClick={save} disabled={busy || !f.name || !f.email}>{busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Plus className="mr-1 h-3.5 w-3.5" />}Add contact</Button></div>
    </div>
  )
}

export function ShareWithClientDialog({ open, onOpenChange, jobId, applicationIds, onShared }: {
  open: boolean
  onOpenChange: (v: boolean) => void
  jobId: string
  applicationIds: string[]
  onShared?: () => void
}) {
  const { toast } = useToast()
  const [prep, setPrep] = useState<Prep | null>(null)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [adding, setAdding] = useState(false)
  const [sending, setSending] = useState(false)
  const [sendErr, setSendErr] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [showPreview, setShowPreview] = useState(false)
  const [ackMissing, setAckMissing] = useState(false)

  useEffect(() => {
    if (!open) return
    setPrep(null); setLoadErr(null); setOutcome(null); setSendErr(null); setNotes({}); setAdding(false)
    fetch(`/api/jobs/${jobId}/client-share?applicationIds=${applicationIds.join(",")}`)
      .then(async (r) => {
        const j = await r.json().catch(() => ({}))
        if (!r.ok) throw new Error(j.error || "Couldn't load.")
        setPrep(j)
        setPicked(new Set((j.contacts as Contact[]).filter((c) => c.portal_access).map((c) => c.id)))
      })
      .catch((e) => setLoadErr(e.message))
    // Only when the window opens: the parent clears its selection after a
    // share, and that must not reload (and wipe) the result panel.
  }, [open, jobId]) // eslint-disable-line react-hooks/exhaustive-deps

  const shareable = prep?.candidates.filter((c) => !c.blocked) || []
  const blocked = prep?.candidates.filter((c) => c.blocked) || []
  const needNote = shareable.filter((c) => c.proof?.needsNote && !(notes[c.candidateId] || "").trim())
  const incomplete = shareable.filter((c) => (c.proof?.missing || []).length)
  const markSaved = (candidateId: string, keys: string[]) =>
    setPrep((p) => p && { ...p, candidates: p.candidates.map((c) => c.candidateId === candidateId && c.proof ? { ...c, proof: { ...c.proof, missing: (c.proof.missing || []).filter((m) => !keys.includes(m.key)) } } : c) })
  const contacts = prep?.contacts || []
  const usable = contacts.filter((c) => c.portal_access)

  // Why Send is disabled, in words.
  const blocker = useMemo(() => {
    if (!prep) return "Loading…"
    if (!prep.client) return "This job isn't linked to a client."
    if (!usable.length) return "Add a client contact with an email first (step 1)."
    if (!picked.size) return "Pick who should get the email (step 1)."
    if (!shareable.length) return "None of the selected candidates can be shared (see step 2)."
    if (needNote.length) return `Write a one-line note for ${needNote.map((c) => c.name.split(" ")[0]).join(", ")} (step 2).`
    if (incomplete.length && !ackMissing) return `Fill the missing details for ${incomplete.map((c) => c.name.split(" ")[0]).join(", ")}, or confirm sharing without them (step 2).`
    return null
  }, [prep, usable.length, picked.size, shareable.length, needNote, incomplete, ackMissing])

  const send = async (retry?: { shareId: string; contactIds: string[] }) => {
    setSending(true); setSendErr(null)
    try {
      const body = retry
        ? { retryShareId: retry.shareId, contactIds: retry.contactIds }
        : { applicationIds: shareable.map((c) => c.applicationId), contactIds: [...picked], notes }
      const res = await fetch(`/api/jobs/${jobId}/client-share`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setSendErr(j.error || "Couldn't share. Nothing was sent."); return }
      // Retry: merge new results over the old ones per contact.
      const merged: Outcome = retry && outcome
        ? { ...outcome, results: outcome.results.map((r) => j.results.find((x: Result) => x.contactId === r.contactId) || r) }
        : j
      setOutcome(merged)
      const ok = merged.results.filter((r) => r.ok), bad = merged.results.filter((r) => !r.ok)
      toast({
        title: bad.length === 0 ? `Shared ✓ Email sent to ${ok.map((r) => r.name.split(" ")[0]).join(", ")}` : ok.length ? `Shared — ${bad.length} email${bad.length > 1 ? "s" : ""} failed` : "Shared, but no email was sent",
        description: bad.length ? bad.map((r) => `${r.email || r.name}: ${r.reason}`).join(" · ") : `${merged.shared} candidate${merged.shared === 1 ? "" : "s"} are now in the client's portal.`,
        variant: bad.length && !ok.length ? "destructive" : undefined,
      })
      if (!retry) onShared?.()
    } catch {
      setSendErr("Network problem — check your connection. Nothing was sent.")
    } finally { setSending(false) }
  }

  const copy = async (link: string | null) => {
    if (!link) return
    await navigator.clipboard.writeText(link).catch(() => {})
    toast({ title: "Sign-in link copied", description: "Send it to the contact on WhatsApp or email. They'll get a 6-digit code to sign in." })
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!sending) onOpenChange(v) }}>
      <DialogContent className="max-h-[92vh] max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Share with client{prep?.client ? ` — ${prep.client.name}` : ""}</DialogTitle>
          <DialogDescription>
            {prep ? <>Candidates appear in the client&apos;s portal (employer.gatihire.com) for <b>{prep.job.title}</b>, and each contact gets an email with their own sign-in link.</> : "Preparing…"}
          </DialogDescription>
        </DialogHeader>

        {loadErr ? <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{loadErr}</p> : null}
        {!prep && !loadErr ? <div className="flex items-center gap-2 py-10 text-sm text-zinc-500"><Loader2 className="h-4 w-4 animate-spin" />Checking candidates and building their profiles…</div> : null}

        {/* ── Result (stays until closed) ── */}
        {outcome ? (
          <div className="space-y-3">
            {(() => {
              const ok = outcome.results.filter((r) => r.ok), bad = outcome.results.filter((r) => !r.ok)
              const tone = bad.length === 0 ? "border-emerald-200 bg-emerald-50" : ok.length ? "border-amber-200 bg-amber-50" : "border-red-200 bg-red-50"
              return (
                <div className={`rounded-xl border p-4 ${tone}`} role="status">
                  <p className="font-semibold">
                    {bad.length === 0 ? "Shared and emailed ✓" : ok.length ? "Shared — some emails failed" : "Shared, but no email went out"}
                  </p>
                  <p className="mt-1 text-sm text-zinc-700">
                    {outcome.shared} candidate{outcome.shared === 1 ? " is" : "s are"} now in the client&apos;s portal{bad.length ? ". The client won't know until an email reaches them — retry, or copy the sign-in link and send it on WhatsApp." : "."}
                  </p>
                </div>
              )
            })()}
            <ul className="divide-y rounded-xl border">
              {outcome.results.map((r) => (
                <li key={r.contactId} className="flex flex-wrap items-start gap-3 p-3">
                  {r.ok ? <CheckCircle2 className="mt-0.5 h-5 w-5 text-emerald-600" /> : <XCircle className="mt-0.5 h-5 w-5 text-red-600" />}
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">{r.name} <span className="font-normal text-zinc-500">{r.email}</span></p>
                    <p className={`text-xs ${r.ok ? "text-emerald-700" : "text-red-700"}`}>
                      {r.ok ? `Email sent ${new Date(r.at).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" })}` : `Failed: ${r.reason}`}
                    </p>
                  </div>
                  <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => copy(r.signInLink)}><Copy className="mr-1 h-3 w-3" />Copy sign-in link</Button>
                </li>
              ))}
            </ul>
            {outcome.skipped.length ? <p className="text-xs text-zinc-500">Not shared: {outcome.skipped.map((s) => `${s.name} (${s.reason})`).join(", ")}</p> : null}
            {sendErr ? <p className="text-sm text-red-700">{sendErr}</p> : null}
            <div className="flex justify-end gap-2">
              {outcome.results.some((r) => !r.ok) ? (
                <Button variant="outline" disabled={sending} onClick={() => send({ shareId: outcome.shareId, contactIds: outcome.results.filter((r) => !r.ok).map((r) => r.contactId) })}>
                  {sending ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <RotateCw className="mr-1 h-4 w-4" />}Retry failed
                </Button>
              ) : null}
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </div>
          </div>
        ) : prep ? (
          <div className="space-y-3">
            {/* 1. Who gets it */}
            <Step n={1} title="Who gets the email" tone={!usable.length ? "bad" : undefined}>
              {!prep.client ? (
                <p className="text-sm text-red-700">This job isn&apos;t linked to a client. Set the client on the job, then share.</p>
              ) : !contacts.length ? (
                <p className="flex items-center gap-1.5 text-sm font-medium text-red-700"><AlertTriangle className="h-4 w-4" />{prep.client.name} has no contact yet. Add one below — you won&apos;t lose your selection.</p>
              ) : (
                <ul className="space-y-1.5">
                  {contacts.map((c) => (
                    <li key={c.id}>
                      <label className={`flex items-start gap-2.5 rounded-lg p-2 ${c.portal_access ? "cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800" : "opacity-50"}`}>
                        <input type="checkbox" className="mt-1" disabled={!c.portal_access} checked={picked.has(c.id)} onChange={() => setPicked((s) => { const n = new Set(s); n.has(c.id) ? n.delete(c.id) : n.add(c.id); return n })} />
                        <span className="text-sm">
                          <b>{c.name}</b>{c.designation ? <span className="text-zinc-500"> · {c.designation}</span> : null}{c.is_primary ? <span className="ml-1 rounded bg-zinc-100 px-1.5 text-[10px] uppercase text-zinc-600">primary</span> : null}
                          <span className="block text-xs text-zinc-500">{c.email}{c.whatsapp ? ` · WhatsApp ${c.whatsapp}` : " · no WhatsApp"}{!c.portal_access ? " · portal access off" : ""}</span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
              {prep.client ? (
                adding || !contacts.length ? (
                  <AddContact clientId={prep.client.id} onAdded={(c) => { setPrep((p) => p && { ...p, contacts: [...p.contacts, c] }); setPicked((s) => new Set(s).add(c.id)); setAdding(false) }} />
                ) : (
                  <Button variant="ghost" size="sm" className="mt-1 h-7 text-xs" onClick={() => setAdding(true)}><Plus className="mr-1 h-3 w-3" />Add another contact</Button>
                )
              ) : null}
            </Step>

            {/* 2. Candidates + proof */}
            <Step n={2} title={`Candidates (${shareable.length})`}>
              <ul className="space-y-2.5">
                {shareable.map((c) => {
                  const required = !!c.proof?.needsNote
                  const empty = required && !(notes[c.candidateId] || "").trim()
                  return (
                    <li key={c.candidateId} className="rounded-lg border p-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm"><b>{c.name}</b>{c.role ? <span className="text-zinc-500"> · {c.role}</span> : null}</span>
                        {c.proof ? <ProofChips p={c.proof} /> : null}
                      </div>
                      <Input
                        className={`mt-2 h-8 text-sm ${empty ? "border-red-400 bg-red-50/50" : ""}`}
                        maxLength={400}
                        placeholder={required ? "Required: why are we recommending them? (one line)" : "Optional: why we picked them (one line)"}
                        value={notes[c.candidateId] || ""}
                        onChange={(e) => setNotes((n) => ({ ...n, [c.candidateId]: e.target.value }))}
                      />
                      {empty ? <p className="mt-1 text-xs text-red-600">No CV match, WhatsApp answers or AI call to show — the client needs your reason.</p> : null}
                      {c.proof?.missing?.length ? <MissingFacts jobId={jobId} candidateId={c.candidateId} missing={c.proof.missing} onSaved={(keys) => markSaved(c.candidateId, keys)} /> : null}
                    </li>
                  )
                })}
              </ul>
              {incomplete.length ? (
                <label className="mt-3 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50/60 p-2.5 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/30 dark:text-amber-200">
                  <input type="checkbox" className="mt-0.5" checked={ackMissing} onChange={(e) => setAckMissing(e.target.checked)} />
                  <span>{incomplete.length === 1 ? "1 candidate is" : `${incomplete.length} candidates are`} missing details the client expects. Share anyway: the profile will show these as &quot;Not shared&quot;.</span>
                </label>
              ) : null}
              {blocked.length ? (
                <div className="mt-3 rounded-lg bg-zinc-50 p-2.5 text-xs text-zinc-600 dark:bg-zinc-800">
                  <p className="mb-1 font-medium">Won&apos;t be shared:</p>
                  {blocked.map((c) => <p key={c.candidateId}>{c.name} — {c.blocked}</p>)}
                </div>
              ) : null}
            </Step>

            {/* 3. Preview */}
            <Step n={3} title="What the client receives">
              <p className="text-sm"><Mail className="mr-1 inline h-4 w-4 text-zinc-400" /><b>{prep.preview.subject}</b></p>
              <p className="mt-1 text-xs text-zinc-500">One email per contact, each with their own sign-in link. No phone numbers or CVs in the email. Recruiter and account manager are copied.</p>
              <Button variant="ghost" size="sm" className="mt-1 h-7 px-2 text-xs" onClick={() => setShowPreview((v) => !v)}>{showPreview ? "Hide preview" : "Show email preview"}</Button>
              {showPreview ? <iframe title="Email preview" sandbox="" className="mt-2 h-[420px] w-full rounded-lg border" srcDoc={prep.preview.html} /> : null}
            </Step>

            {sendErr ? <p className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{sendErr}</p> : null}
            <div className="flex flex-wrap items-center justify-end gap-3 border-t pt-3">
              {blocker ? <p className="mr-auto text-xs text-amber-700"><AlertTriangle className="mr-1 inline h-3.5 w-3.5" />{blocker}</p> : <p className="mr-auto text-xs text-zinc-500">Sends to {picked.size} contact{picked.size === 1 ? "" : "s"} · moves {shareable.length} to Client review</p>}
              <Button variant="outline" onClick={() => onOpenChange(false)} disabled={sending}>Cancel</Button>
              <Button onClick={() => send()} disabled={!!blocker || sending}>
                {sending ? <><Loader2 className="mr-1 h-4 w-4 animate-spin" />Sharing and sending…</> : `Share ${shareable.length} & send email`}
              </Button>
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}
