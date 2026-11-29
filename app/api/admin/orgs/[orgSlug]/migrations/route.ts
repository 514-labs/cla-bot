import { NextResponse } from "next/server"
import { createMigration, getMigrationOverview } from "@/lib/migration/service"
import { authorizeOrgAccess } from "@/lib/server/org-access"

type Params = { params: Promise<{ orgSlug: string }> }

/** The org's active migration (or its latest one) with its agreement versions. */
export async function GET(_request: Request, { params }: Params) {
  const { orgSlug } = await params
  const access = await authorizeOrgAccess(orgSlug)
  if (!access.ok) return NextResponse.json({ error: access.message }, { status: access.status })
  const result = await getMigrationOverview(access.org)
  return result.ok
    ? NextResponse.json(result.value)
    : NextResponse.json({ error: result.error }, { status: result.status })
}

/** Start a migration, or return the one already in progress. */
export async function POST(_request: Request, { params }: Params) {
  const { orgSlug } = await params
  const access = await authorizeOrgAccess(orgSlug)
  if (!access.ok) return NextResponse.json({ error: access.message }, { status: access.status })
  const result = await createMigration(access.org, access.user)
  return result.ok
    ? NextResponse.json(result.value, { status: result.value.created ? 201 : 200 })
    : NextResponse.json({ error: result.error }, { status: result.status })
}
