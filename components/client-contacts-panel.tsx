"use client"

import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Loader2, Plus, Pencil, Trash2, AlertTriangle, Copy } from "lucide-react"
import { useToast } from "@/hooks/use-toast"

type Contact = { id: string; name: string; email: string; whatsapp: string | null; designation: string | null; is_primary: boolean; portal_access: boolean; last_login_at: string | null }
const EMPLOYER = process.env.NEXT_PUBLIC_EMPLOYER_PORTAL_URL || "https://employer.gatihire.com"

function when(iso: string | null) {
  if (!iso) return "Never signed in"
  return `Last sign-in ${new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" })}`
}

function Form({ initial, busy, error, onSave, onCancel }: { initial: Partial<Contact>; busy: boolean; error: { msg: string; field?: string } | null; onSave: (v: any) => void; onCancel: () => void }) {
  const [f, setF] = useState({ name: initial.name || "", email: initial.email || "", whatsapp: initial.whatsapp || "", designation: initial.designation || "" })
  const bad = (k: string) => (error?.field === k ? "border-red-400" : "")
  return (
    <div className="grid gap-2 rounded-lg border border-dashed p-3 sm:grid-cols-2">
      <Input placeholder="Name *" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} className={bad("name")} />
      <Input placeholder="Work email *" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} className={bad("email")} />
      <Input placeholder="WhatsApp (10 digits or +country)" value={f.whatsapp} onChange={(e) => setF({ ...f, whatsapp: e.target.value })} className={bad("whatsapp")} />
      <Input placeholder="Designation" value={f.designation} onChange={(e) => setF({ ...f, designation: e.target.value })} />
      {error ? <p className="text-xs text-red-600 sm:col-span-2">{error.msg}</p> : null}
      <div className="flex gap-2 sm:col-span-2">
        <Button size="sm" disabled={busy || !f.name || !f.email} onClick={() => onSave(f)}>{busy ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : null}Save</Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  )
}

export function ClientContactsPanel({ clientId }: { clientId: string }) {
  const { toast } = useToast()
  const [contacts, setContacts] = useState<Contact[] | null>(null)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | "new" | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<{ msg: string; field?: string } | null>(null)

  const load = () =>
    fetch(`/api/clients/${clientId}/contacts`).then(async (r) => {
      const j = await r.json().catch(() => ({}))
      if (!r.ok) setLoadErr(j.error || "Couldn't load contacts.")
      else setContacts(j.contacts)
    })
  useEffect(() => { void load() }, [clientId]) // eslint-disable-line react-hooks/exhaustive-deps

  const call = async (url: string, method: string, body?: any, success?: string) => {
    setBusy(true); setErr(null)
    try {
      const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setErr({ msg: j.error || "Couldn't save.", field: j.field }); toast({ title: "Not saved", description: j.error || "Couldn't save.", variant: "destructive" }); return false }
      toast({ title: success || "Saved ✓", description: j.signedOut ? "They were signed out of the portal." : undefined })
      await load()
      setEditing(null)
      return true
    } finally { setBusy(false) }
  }

  const ready = (contacts || []).filter((c) => c.portal_access)
  return (
    <div className="rounded-2xl border bg-white p-6 dark:bg-zinc-900 dark:border-zinc-800">
      <div className="flex items-center justify-between">
        <div>
          <div className="text-sm font-semibold">Client contacts</div>
          <div className="text-xs text-muted-foreground">People who review shortlisted candidates at {EMPLOYER.replace(/^https?:\/\//, "")}</div>
        </div>
        {editing !== "new" ? <Button size="sm" variant="outline" onClick={() => { setErr(null); setEditing("new") }}><Plus className="mr-1 h-3.5 w-3.5" />Add contact</Button> : null}
      </div>

      {loadErr ? <p className="mt-3 text-sm text-red-600">{loadErr}</p> : null}
      {contacts && !ready.length ? (
        <p className="mt-3 flex items-center gap-1.5 rounded-lg bg-amber-50 p-2.5 text-xs font-medium text-amber-800"><AlertTriangle className="h-4 w-4" />No one at this client can receive shortlists yet. Add a contact with a work email.</p>
      ) : null}
      {editing === "new" ? <div className="mt-3"><Form initial={{}} busy={busy} error={err} onCancel={() => setEditing(null)} onSave={(v) => call(`/api/clients/${clientId}/contacts`, "POST", v, "Contact added ✓")} /></div> : null}

      <ul className="mt-3 divide-y">
        {contacts === null && !loadErr ? <li className="py-3 text-sm text-muted-foreground"><Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" />Loading…</li> : null}
        {(contacts || []).map((c) =>
          editing === c.id ? (
            <li key={c.id} className="py-3"><Form initial={c} busy={busy} error={err} onCancel={() => setEditing(null)} onSave={(v) => call(`/api/clients/${clientId}/contacts/${c.id}`, "PATCH", v)} /></li>
          ) : (
            <li key={c.id} className="flex flex-wrap items-center gap-3 py-3">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">{c.name}{c.designation ? <span className="font-normal text-muted-foreground"> · {c.designation}</span> : null}{c.is_primary ? <span className="ml-1.5 rounded bg-zinc-100 px-1.5 text-[10px] uppercase text-zinc-600 dark:bg-zinc-800">primary</span> : null}</p>
                <p className="text-xs text-muted-foreground">{c.email} · {c.whatsapp ? `WhatsApp ${c.whatsapp}` : <span className="text-amber-700">no WhatsApp</span>} · {when(c.last_login_at)}</p>
              </div>
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground" title="Off signs them out and stops shortlist emails">
                <Switch checked={c.portal_access} disabled={busy} onCheckedChange={(v) => call(`/api/clients/${clientId}/contacts/${c.id}`, "PATCH", { portal_access: v }, v ? "Portal access on ✓" : "Portal access off")} />
                Portal access
              </label>
              <Button size="icon" variant="ghost" className="h-7 w-7" title="Copy sign-in link" onClick={async () => { await navigator.clipboard.writeText(`${EMPLOYER}/login?email=${encodeURIComponent(c.email)}`).catch(() => {}); toast({ title: "Sign-in link copied" }) }}><Copy className="h-3.5 w-3.5" /></Button>
              <Button size="icon" variant="ghost" className="h-7 w-7" title="Edit" onClick={() => { setErr(null); setEditing(c.id) }}><Pencil className="h-3.5 w-3.5" /></Button>
              <Button size="icon" variant="ghost" className="h-7 w-7 text-red-600" title="Remove" disabled={busy} onClick={() => { if (confirm(`Remove ${c.name}? They'll be signed out of the portal and stop getting shortlists.`)) void call(`/api/clients/${clientId}/contacts/${c.id}`, "DELETE", undefined, "Contact removed") }}><Trash2 className="h-3.5 w-3.5" /></Button>
            </li>
          )
        )}
      </ul>
    </div>
  )
}
