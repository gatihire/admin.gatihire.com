import { NextRequest, NextResponse } from "next/server"
import crypto from "crypto"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { buildClientCardsForJob } from "@/lib/client-card-loader"
import { fillBriefs } from "@/lib/profile-brief-store"
import { after } from "next/server"
import { logCandidateActivity } from "@/lib/activity-logger"
import { logger } from "@/lib/logger"
import { CONTACT_COLUMNS } from "@/lib/client-contacts"
import { SHAREABLE_STATUSES, alreadyShared, bumpEmployerCache, loadApplications } from "@/lib/portal-share-data"
import {
  proofOf,
  sendShareEmails,
  shareEmailHtml,
  shareEmailSubject,
  signInLink,
  type RecipientResult,
} from "@/lib/portal-share"

export const runtime = "nodejs"
export const maxDuration = 60

async function loadJob(id: string) {
  const { data } = await supabaseAdmin
    .from("jobs")
    .select("id, title, client_id, client_name, city, location, recruiter_email, account_manager_email")
    .eq("id", id)
    .maybeSingle()
  return data as any
}

async function loadContacts(clientId: string) {
  const { data } = await supabaseAdmin
    .from("client_contacts")
    .select(CONTACT_COLUMNS)
    .eq("client_id", clientId)
    .is("revoked_at", null)
    .order("is_primary", { ascending: false })
    .order("created_at")
  return (data || []) as any[]
}

function ids(v: unknown): string[] {
  const arr = Array.isArray(v) ? v : String(v || "").split(",")
  return [...new Set(arr.map((x) => String(x).trim()).filter((x) => /^[0-9a-f-]{36}$/i.test(x)))].slice(0, 100)
}

/** Everything the Share window needs, for the selected applications. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.manage")) return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  const { id } = await params
  const job = await loadJob(id)
  if (!job) return NextResponse.json({ error: "Job not found." }, { status: 404 })

  const { data: client } = job.client_id
    ? await supabaseAdmin.from("clients").select("id, name").eq("id", job.client_id).maybeSingle()
    : { data: null }
  const contacts = client ? await loadContacts(client.id) : []

  const apps = await loadApplications(id, ids(request.nextUrl.searchParams.get("applicationIds")))
  const shared = await alreadyShared(id, apps.map((a) => a.candidateId))
  const eligible = apps.filter((a) => SHAREABLE_STATUSES.includes(a.status) && !shared.has(a.candidateId))
  let cards = new Map<string, { card: any }>()
  try {
    cards = await buildClientCardsForJob(id, eligible.map((a) => a.candidateId), {})
  } catch (e: any) {
    logger.warn("client-share preview: cards failed", { jobId: id, error: e?.message })
  }

  const candidates = apps.map((a) => {
    const s = shared.get(a.candidateId)
    const blocked = s
      ? `Already with the client (shared ${new Date(s.sharedAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" })}).`
      : !SHAREABLE_STATUSES.includes(a.status)
        ? "Move to Shortlist first."
        : null
    return {
      applicationId: a.applicationId,
      candidateId: a.candidateId,
      name: a.name,
      role: [a.currentRole, a.currentCompany].filter(Boolean).join(" · ") || null,
      status: a.status,
      blocked,
      proof: blocked ? null : proofOf(cards.get(a.candidateId)?.card),
    }
  })

  const sample = contacts.find((c) => c.portal_access) || null
  const previewInput = {
    contactName: sample?.name || "Client",
    contactEmail: sample?.email || "client@example.com",
    clientName: client?.name || job.client_name || "your company",
    jobId: id,
    jobTitle: String(job.title || "Role").trim(),
    location: job.city || job.location || null,
    candidates: candidates.filter((c) => !c.blocked).map((c) => ({ name: c.name, role: c.role, note: null })),
    senderName: null,
  }
  return NextResponse.json({
    job: { id, title: previewInput.jobTitle, location: previewInput.location },
    client: client ? { id: client.id, name: client.name } : null,
    contacts,
    candidates,
    preview: { subject: shareEmailSubject(previewInput), html: shareEmailHtml(previewInput) },
  })
}

/**
 * Share (or retry emails for an existing share).
 * Body: { applicationIds, contactIds, notes: { [candidateId]: string } }
 *    or { retryShareId, contactIds }
 * The share is saved even if every email fails; the response lists each
 * recipient with ok / reason so HR can retry or copy the sign-in link.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!hasPermission(ctx, "applications.manage")) return NextResponse.json({ error: "You don't have permission to share candidates." }, { status: 403 })
  const { id } = await params
  const body: any = await request.json().catch(() => ({}))
  const job = await loadJob(id)
  if (!job) return NextResponse.json({ error: "Job not found." }, { status: 404 })
  if (!job.client_id) return NextResponse.json({ error: "This job isn't linked to a client. Set the client on the job first." }, { status: 400 })

  const { data: client } = await supabaseAdmin.from("clients").select("id, name").eq("id", job.client_id).maybeSingle()
  const allContacts = await loadContacts(job.client_id)
  const wanted = new Set(ids(body?.contactIds))
  const contacts = allContacts.filter((c) => wanted.has(c.id) && c.portal_access)
  if (!contacts.length) {
    return NextResponse.json({ error: allContacts.length ? "Pick at least one contact to notify." : "This client has no contact yet. Add one with an email first." }, { status: 400 })
  }
  const cc = [job.recruiter_email, job.account_manager_email].filter((e: any) => typeof e === "string" && e.includes("@"))
  const jobTitle = String(job.title || "Role").trim()
  const base = { clientName: client?.name || job.client_name || "your company", jobId: id, jobTitle, location: job.city || job.location || null, senderName: null as string | null }

  const record = async (shareId: string, results: RecipientResult[]) => {
    await supabaseAdmin.from("client_events").insert(
      results.map((r) => ({
        client_id: job.client_id,
        share_id: shareId,
        contact_id: r.contactId,
        actor_email: ctx.authUser.email,
        type: r.ok ? "email_sent" : "email_failed",
        meta: { email: r.email, reason: r.reason },
      }))
    )
    const okN = results.filter((r) => r.ok).length
    // A retry that succeeds upgrades the share; one that fails never downgrades a sent share.
    const status = okN === results.length ? "sent" : okN ? "partial" : "failed"
    const { data: cur } = await supabaseAdmin.from("shortlist_shares").select("email_status").eq("id", shareId).maybeSingle()
    const next = body?.retryShareId && cur?.email_status === "partial" && status === "failed" ? "partial" : body?.retryShareId && status === "sent" && cur?.email_status !== "sent" ? "sent" : status
    await supabaseAdmin
      .from("shortlist_shares")
      .update({
        email_status: next,
        email_error: results.filter((r) => !r.ok).map((r) => `${r.email || r.name}: ${r.reason}`).join("; ") || null,
        email_sent_at: okN ? new Date().toISOString() : undefined,
      })
      .eq("id", shareId)
  }
  const withLinks = (results: RecipientResult[]) => results.map((r) => ({ ...r, signInLink: r.email ? signInLink(r.email, id) : null }))

  // ── retry emails for an existing share ──
  if (body?.retryShareId) {
    const { data: share } = await supabaseAdmin.from("shortlist_shares").select("id, job_id").eq("id", String(body.retryShareId)).eq("job_id", id).maybeSingle()
    if (!share) return NextResponse.json({ error: "Share not found." }, { status: 404 })
    const { data: rows } = await supabaseAdmin.from("shortlist_share_candidates").select("name, current_role, current_company, hr_note").eq("share_id", share.id)
    const results = await sendShareEmails(contacts, { ...base, candidates: (rows || []).map((r: any) => ({ name: r.name || "Candidate", role: [r.current_role, r.current_company].filter(Boolean).join(" · ") || null, note: r.hr_note })) }, cc)
    await record(share.id, results)
    return NextResponse.json({ shareId: share.id, shared: rows?.length || 0, results: withLinks(results), skipped: [] })
  }

  // ── new share ──
  const apps = await loadApplications(id, ids(body?.applicationIds))
  const shared = await alreadyShared(id, apps.map((a) => a.candidateId))
  const skipped: { name: string; reason: string }[] = []
  const toShare = apps.filter((a) => {
    if (shared.has(a.candidateId)) { skipped.push({ name: a.name, reason: "already with the client" }); return false }
    if (!SHAREABLE_STATUSES.includes(a.status)) { skipped.push({ name: a.name, reason: "not in Shortlist" }); return false }
    return true
  })
  if (!toShare.length) return NextResponse.json({ error: "None of the selected candidates can be shared.", skipped }, { status: 400 })

  const notes: Record<string, string> = {}
  for (const [cid, n] of Object.entries(body?.notes || {})) {
    const t = typeof n === "string" ? n.trim().slice(0, 400) : ""
    if (t) notes[cid] = t
  }

  let cards = new Map<string, { card: any }>()
  try {
    cards = await buildClientCardsForJob(id, toShare.map((a) => a.candidateId), notes)
  } catch (e: any) {
    logger.error("client-share: cards failed", { jobId: id, error: e?.message })
    return NextResponse.json({ error: "Couldn't prepare the candidate profiles. Nothing was shared — try again." }, { status: 500 })
  }
  // Server-side proof rule: a candidate with no CV match, no WhatsApp answers
  // and no usable call needs HR's one-line note.
  const missingNote = toShare.filter((a) => proofOf(cards.get(a.candidateId)?.card).needsNote && !notes[a.candidateId])
  if (missingNote.length) {
    return NextResponse.json({ error: `Add a one-line note for ${missingNote.map((a) => a.name).join(", ")} — there's no CV match, WhatsApp answers or AI call to show the client.`, needsNote: missingNote.map((a) => a.candidateId) }, { status: 400 })
  }

  const { data: share, error: shareErr } = await supabaseAdmin
    .from("shortlist_shares")
    .insert({
      job_id: id,
      client_id: job.client_id,
      token: crypto.randomBytes(16).toString("base64url"),
      title: `${jobTitle} — Shortlist`,
      created_by: ctx.authUser.id,
      expires_at: new Date(Date.now() + 365 * 86400_000).toISOString(),
      email_status: "pending",
    })
    .select("id")
    .single()
  if (shareErr || !share) return NextResponse.json({ error: shareErr?.message || "Couldn't save the share." }, { status: 500 })

  const builtAt = new Date().toISOString()
  const { data: inserted, error: rowsErr } = await supabaseAdmin
    .from("shortlist_share_candidates")
    .insert(
      toShare.map((a) => ({
        share_id: share.id,
        application_id: a.applicationId,
        candidate_id: a.candidateId,
        name: a.name,
        current_role: a.currentRole,
        current_company: a.currentCompany,
        location: a.location,
        match_score: a.matchScore,
        screening_score: a.screeningScore,
        screening_verdict: a.screeningVerdict,
        client_card: cards.get(a.candidateId)?.card ?? null,
        card_built_at: cards.has(a.candidateId) ? builtAt : null,
        hr_note: notes[a.candidateId] ?? null,
        status: "pending",
      }))
    )
    .select("id")
  if (rowsErr) {
    await supabaseAdmin.from("shortlist_shares").delete().eq("id", share.id)
    return NextResponse.json({ error: `Couldn't save the candidates: ${rowsErr.message}. Nothing was shared.` }, { status: 500 })
  }

  await supabaseAdmin.from("applications").update({ status: "client_review" }).in("id", toShare.map((a) => a.applicationId)).eq("status", "shortlist")
  await bumpEmployerCache(job.client_id, (inserted || []).map((r: any) => r.id))
  // Profile summaries are written after the response, so sharing stays instant.
  after(() => fillBriefs((inserted || []).map((r: any) => r.id)).then(() => undefined).catch(() => undefined))
  for (const a of toShare) {
    void logCandidateActivity({
      jobId: id,
      candidateId: a.candidateId,
      applicationId: a.applicationId,
      eventType: "shortlist_shared",
      eventData: { share_id: share.id, via: "employer_portal", contacts: contacts.map((c) => c.id) },
      actor: ctx.authUser.email || ctx.authUser.id,
      actorAuthUserId: ctx.authUser.id,
    })
  }

  const results = await sendShareEmails(
    contacts,
    { ...base, candidates: toShare.map((a) => ({ name: a.name, role: [a.currentRole, a.currentCompany].filter(Boolean).join(" · ") || null, note: notes[a.candidateId] ?? null })) },
    cc
  )
  await record(share.id, results)
  return NextResponse.json({ shareId: share.id, shared: toShare.length, results: withLinks(results), skipped })
}
