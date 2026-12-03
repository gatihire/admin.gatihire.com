import { NextRequest, NextResponse } from "next/server"
import { supabaseAdmin } from "@/lib/supabase"
import { getInternalAuthContext, hasPermission } from "@/lib/internal-auth"
import { CONTACT_COLUMNS, normaliseEmail, normaliseWhatsapp } from "@/lib/client-contacts"

export const runtime = "nodejs"

const canView = (ctx: any) => ["jobs.view", "jobs.edit", "jobs.post", "applications.manage"].some((p) => hasPermission(ctx, p))
const canEdit = (ctx: any) => ["jobs.edit", "jobs.post", "applications.manage"].some((p) => hasPermission(ctx, p))

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!canView(ctx)) return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  const { id } = await params
  const { data, error } = await supabaseAdmin
    .from("client_contacts")
    .select(CONTACT_COLUMNS)
    .eq("client_id", id)
    .is("revoked_at", null)
    .order("is_primary", { ascending: false })
    .order("created_at", { ascending: true })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ contacts: data || [] })
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getInternalAuthContext(request)
  if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  if (!canEdit(ctx)) return NextResponse.json({ error: "You don't have permission to edit client contacts." }, { status: 403 })
  const { id } = await params
  const body: any = await request.json().catch(() => ({}))

  const name = String(body?.name || "").trim().slice(0, 120)
  const email = normaliseEmail(body?.email)
  const whatsapp = normaliseWhatsapp(body?.whatsapp)
  if (!name) return NextResponse.json({ error: "Enter the contact's name.", field: "name" }, { status: 400 })
  if (!email) return NextResponse.json({ error: "Enter a valid work email.", field: "email" }, { status: 400 })
  if (whatsapp === "invalid") return NextResponse.json({ error: "WhatsApp number looks wrong. Use 10 digits for India, or +country code.", field: "whatsapp" }, { status: 400 })

  const { data: client } = await supabaseAdmin.from("clients").select("id").eq("id", id).maybeSingle()
  if (!client) return NextResponse.json({ error: "Client not found." }, { status: 404 })

  const { data: existing } = await supabaseAdmin.from("client_contacts").select("id").eq("client_id", id).is("revoked_at", null).limit(1)
  const { data, error } = await supabaseAdmin
    .from("client_contacts")
    .insert({
      client_id: id,
      name,
      email,
      whatsapp,
      designation: String(body?.designation || "").trim().slice(0, 120) || null,
      is_primary: !existing?.length,
      portal_access: body?.portal_access !== false,
    })
    .select(CONTACT_COLUMNS)
    .single()
  if (error) {
    if (/uq_client_contacts_email_active|duplicate/.test(error.message)) {
      return NextResponse.json({ error: `${email} is already a contact for this client.`, field: "email" }, { status: 409 })
    }
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
  await supabaseAdmin.from("client_events").insert({ client_id: id, actor_email: ctx.authUser.email, type: "contact_added", meta: { contact_id: data.id } })
  return NextResponse.json({ contact: data })
}
