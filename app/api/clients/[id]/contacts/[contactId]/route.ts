import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { CONTACT_COLUMNS, normaliseEmail, normaliseWhatsapp } from "@/lib/client-contacts"

export const runtime = "nodejs"

const canEdit = (ctx: any) => ["jobs.edit", "jobs.post", "applications.manage"].some((p) => hasPermission(ctx, p))

async function load(clientId: string, contactId: string) {
  const { data } = await supabaseAdmin
    .from("client_contacts")
    .select(`${CONTACT_COLUMNS}, session_version`)
    .eq("id", contactId)
    .eq("client_id", clientId)
    .is("revoked_at", null)
    .maybeSingle()
  return data
}

/** Edit; `portal_access: false` or an email change signs the contact out everywhere. */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string; contactId: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!canEdit(ctx)) return NextResponse.json({ error: "You don't have permission to edit client contacts." }, { status: 403 })
  const { id, contactId } = await params
  const cur = await load(id, contactId)
  if (!cur) return NextResponse.json({ error: "Contact not found." }, { status: 404 })
  const body: any = await request.json().catch(() => ({}))

  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
  let signOut = false
  if ("name" in body) {
    const name = String(body.name || "").trim().slice(0, 120)
    if (!name) return NextResponse.json({ error: "Enter the contact's name.", field: "name" }, { status: 400 })
    patch.name = name
  }
  if ("email" in body) {
    const email = normaliseEmail(body.email)
    if (!email) return NextResponse.json({ error: "Enter a valid work email.", field: "email" }, { status: 400 })
    if (email !== cur.email) signOut = true
    patch.email = email
  }
  if ("whatsapp" in body) {
    const w = normaliseWhatsapp(body.whatsapp)
    if (w === "invalid") return NextResponse.json({ error: "WhatsApp number looks wrong. Use 10 digits for India, or +country code.", field: "whatsapp" }, { status: 400 })
    patch.whatsapp = w
  }
  if ("designation" in body) patch.designation = String(body.designation || "").trim().slice(0, 120) || null
  if ("portal_access" in body) {
    patch.portal_access = !!body.portal_access
    if (!body.portal_access && cur.portal_access) signOut = true
  }
  if (body.is_primary === true) {
    await supabaseAdmin.from("client_contacts").update({ is_primary: false }).eq("client_id", id).neq("id", contactId)
    patch.is_primary = true
  }
  if (signOut) patch.session_version = (cur.session_version || 1) + 1

  const { data, error } = await supabaseAdmin.from("client_contacts").update(patch).eq("id", contactId).select(CONTACT_COLUMNS).single()
  if (error) {
    if (/uq_client_contacts_email_active|duplicate/.test(error.message)) {
      return NextResponse.json({ error: "Another contact for this client already uses that email.", field: "email" }, { status: 409 })
    }
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
  await supabaseAdmin.from("client_events").insert({ client_id: id, actor_email: ctx.authUser.email, type: "contact_updated", meta: { contact_id: contactId, signed_out: signOut } })
  return NextResponse.json({ contact: data, signedOut: signOut })
}

/** Remove: kept for history (revoked_at), signed out immediately. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string; contactId: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!canEdit(ctx)) return NextResponse.json({ error: "You don't have permission to edit client contacts." }, { status: 403 })
  const { id, contactId } = await params
  const cur = await load(id, contactId)
  if (!cur) return NextResponse.json({ error: "Contact not found." }, { status: 404 })
  const { error } = await supabaseAdmin
    .from("client_contacts")
    .update({ revoked_at: new Date().toISOString(), portal_access: false, is_primary: false, session_version: (cur.session_version || 1) + 1 })
    .eq("id", contactId)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (cur.is_primary) {
    const { data: next } = await supabaseAdmin.from("client_contacts").select("id").eq("client_id", id).is("revoked_at", null).order("created_at").limit(1)
    if (next?.[0]) await supabaseAdmin.from("client_contacts").update({ is_primary: true }).eq("id", next[0].id)
  }
  await supabaseAdmin.from("client_events").insert({ client_id: id, actor_email: ctx.authUser.email, type: "contact_removed", meta: { contact_id: contactId } })
  return NextResponse.json({ ok: true })
}
