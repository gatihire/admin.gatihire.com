"use client"

import { useState } from "react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Loader2, MoreHorizontal, RefreshCw, Undo2 } from "lucide-react"
import { useToast } from "@/hooks/use-toast"
import { clientShareLabel, type ClientShareInfo } from "@/lib/client-share-status"

const TONE = {
  neutral: "bg-zinc-100 text-zinc-600 border-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700",
  info: "bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-900",
  good: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900",
  warn: "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900",
  bad: "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-900",
} as const

function shortDate(iso: string | null) {
  if (!iso) return ""
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" })
}

/** Ask the pipeline to reload (job-candidates-tab listens). */
export function requestPipelineRefresh() {
  window.dispatchEvent(new CustomEvent("pipeline:refresh"))
}

/** Client-share label + Notify update / Pull back for one card. */
export function ClientShareRow({ jobId, name, share }: { jobId: string; name: string; share: ClientShareInfo | null }) {
  const { toast } = useToast()
  const [menu, setMenu] = useState(false)
  const [dialog, setDialog] = useState<"update" | "withdraw" | null>(null)
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const l = clientShareLabel(share)
  const active = !!share && share.status !== "withdrawn"
  const stop = (e: React.SyntheticEvent) => e.stopPropagation()

  const run = async () => {
    if (!share || !dialog) return
    setBusy(true); setErr(null)
    try {
      const res = await fetch(`/api/jobs/${jobId}/client-share/${share.shareCandidateId}/${dialog}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(dialog === "update" ? { note: text } : { reason: text }),
      })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) { setErr(j.error || "Couldn't save."); return }
      if (dialog === "update") {
        const bad = (j.results || []).filter((r: any) => !r.ok)
        const ok = (j.results || []).filter((r: any) => r.ok)
        toast({
          title: bad.length ? (ok.length ? "Updated — some emails failed" : "Updated, but no email was sent") : `Updated ✓ ${ok.length ? `Emailed ${ok.map((r: any) => r.name.split(" ")[0]).join(", ")}` : "No portal contacts to email"}`,
          description: bad.length ? bad.map((r: any) => `${r.email}: ${r.reason}`).join(" · ") : "The client sees an “Updated” tag on the profile.",
          variant: bad.length && !ok.length ? "destructive" : undefined,
        })
      } else {
        toast({ title: `Pulled back ✓ ${name.split(" ")[0]}`, description: "The client now sees “No longer available”. Back in Shortlist." })
      }
      setDialog(null); setText("")
      requestPipelineRefresh()
    } catch {
      setErr("Network problem — nothing was changed.")
    } finally { setBusy(false) }
  }

  return (
    <div className="mt-2 flex items-center gap-1.5" onClick={stop} onPointerDown={stop} onKeyDown={stop}>
      <span className={`inline-flex max-w-full items-center rounded border px-1.5 py-0.5 text-[10px] font-medium ${TONE[l.tone]}`} title={l.detail}>
        <span className="truncate">{l.label}</span>
      </span>
      {l.at ? <span className="text-[10px] tabular-nums text-zinc-400">{shortDate(l.at)}</span> : null}
      {active ? (
        <div className="relative ml-auto">
          <button type="button" aria-label={`Client share actions for ${name}`} className="rounded p-0.5 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800" onClick={() => setMenu((v) => !v)}>
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
          {menu ? (
            <div className="absolute right-0 top-5 z-40 w-48 rounded-lg border bg-white p-1 text-xs shadow-lg dark:bg-zinc-900" onMouseLeave={() => setMenu(false)}>
              <button type="button" className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-zinc-50 dark:hover:bg-zinc-800" onClick={() => { setMenu(false); setErr(null); setDialog("update") }}><RefreshCw className="h-3.5 w-3.5" />Notify client of update</button>
              <button type="button" className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40" onClick={() => { setMenu(false); setErr(null); setDialog("withdraw") }}><Undo2 className="h-3.5 w-3.5" />Pull back from client</button>
            </div>
          ) : null}
        </div>
      ) : null}

      <Dialog open={!!dialog} onOpenChange={(v) => { if (!busy && !v) setDialog(null) }}>
        <DialogContent className="max-w-md" onClick={stop}>
          <DialogHeader>
            <DialogTitle>{dialog === "update" ? `Notify client: ${name} updated` : `Pull back ${name}?`}</DialogTitle>
            <DialogDescription>
              {dialog === "update"
                ? "We rebuild the profile from today's data (latest call, WhatsApp answers, CV), tag it “Updated” in the portal and email the client's contacts."
                : "The client will see “No longer available”. Pending interview requests are cancelled and the candidate goes back to Shortlist."}
            </DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            maxLength={dialog === "update" ? 400 : 300}
            placeholder={dialog === "update" ? "What changed? e.g. “Completed AI call — strong on route planning”" : "Reason (internal, optional) e.g. “Took another offer”"}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          {err ? <p className="text-sm text-rose-600">{err}</p> : null}
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setDialog(null)}>Cancel</Button>
            <Button variant={dialog === "withdraw" ? "destructive" : "default"} disabled={busy} onClick={run}>
              {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : null}
              {dialog === "update" ? "Update & email client" : "Pull back"}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
