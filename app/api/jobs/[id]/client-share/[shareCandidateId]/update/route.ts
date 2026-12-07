import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { buildClientCardsForJob } from "@/lib/client-card-loader"
import { fillBriefs } from "@/lib/profile-brief-store"
import { after } from "next/server"
import { sendHtmlEmail } from "@/lib/mailer"
import { PORTAL_FROM, explainMailError, updateEmailHtml } from "@/lib/portal-share"
import { bumpEmployerCache, portalContacts, shareRowForJob } from "@/lib/portal-share-data"

export const runtime = "nodejs"
export const maxDuration = 60

/**
 * Notify client of update: rebuild the card from today's data (new call,
 * WhatsApp answers, CV), mark it Updated in the portal, email the contacts.
 * Body: { note?: string, email?: boolean (default true) }
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string; shareCandidateId: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.manage")) return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  const { id, shareCandidateId } = await params
  const body: any = await request.json().catch(() => ({}))
  const found = await shareRowForJob(id, shareCandidateId)
  if (!found) return NextResponse.json({ error: "This candidate isn't shared for this job." }, { status: 404 })
  const { row, clientId, shareId } = found
  if (row.status === "withdrawn") return NextResponse.json({ error: "This candidate was pulled back. Share them again instead." }, { status: 400 })

  const note = typeof body?.note === "string" ? body.note.trim().slice(0, 400) : ""
  const hrNote = note || row.hr_note || null
  let card: any = null
  try {
    card = (await buildClientCardsForJob(id, [String(row.candidate_id)], { [String(row.candidate_id)]: hrNote })).get(String(row.candidate_id))?.card ?? null
  } catch {}
  if (!card) return NextResponse.json({ error: "Couldn't rebuild the profile. Nothing was changed — try again." }, { status: 500 })

  const now = new Date().toISOString()
  const { error } = await supabaseAdmin
    .from("shortlist_share_candidates")
    .update({ client_card: card, card_built_at: now, client_updated_at: now, hr_note: hrNote })
    .eq("id", shareCandidateId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  await bumpEmployerCache(clientId, [shareCandidateId])
  // The card was rebuilt: write a fresh summary after the response.
  after(() => fillBriefs([shareCandidateId], { force: true }).then(() => undefined).catch(() => undefined))

  const { data: job } = await supabaseAdmin.from("jobs").select("title").eq("id", id).maybeSingle()
  const results: Array<{ name: string; email: string; ok: boolean; reason: string | null }> = []
  if (body?.email !== false) {
    for (const c of await portalContacts(clientId, "new_candidates")) {
      try {
        await sendHtmlEmail({
          to: c.email,
          from: PORTAL_FROM(),
          subject: `Update: ${row.name || "Candidate"} — ${String(job?.title || "Role").trim()}`,
          html: updateEmailHtml({ contactName: c.name, contactEmail: c.email, jobId: id, jobTitle: String(job?.title || "Role").trim(), candidateName: row.name || "Candidate", shareCandidateId, note: note || null }),
        })
        results.push({ name: c.name, email: c.email, ok: true, reason: null })
      } catch (e) {
        results.push({ name: c.name, email: c.email, ok: false, reason: explainMailError(e) })
      }
    }
  }
  await supabaseAdmin.from("client_events").insert({
    client_id: clientId, share_id: shareId, share_candidate_id: shareCandidateId, actor_email: ctx.authUser.email,
    type: "candidate_updated", meta: { note: note || null, emails: results },
  })
  return NextResponse.json({ ok: true, results })
}
