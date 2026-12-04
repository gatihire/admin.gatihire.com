import { ClientUpdatesView } from "@/components/client-updates/ClientUpdatesView"
import { requireAnyInternalPermission } from "@/lib/server-internal-permissions"

export const dynamic = "force-dynamic"

export default async function ClientUpdatesPage() {
  await requireAnyInternalPermission(["applications.view", "applications.manage"])
  return <ClientUpdatesView />
}
