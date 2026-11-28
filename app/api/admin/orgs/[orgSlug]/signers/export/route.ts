import { type NextRequest, NextResponse } from "next/server"
import {
  buildSignerExportFileName,
  buildSignerExportRecords,
  parseSignerExportFormat,
  toSignerExportCsv,
  toSignerExportJson,
} from "@/lib/admin/signer-export"
import { createAuditEvent, getSignatureExportRowsByOrg } from "@/lib/db/queries"
import { authorizeOrgAccess } from "@/lib/server/org-access"

const CONTENT_TYPES = {
  csv: "text/csv; charset=utf-8",
  json: "application/json; charset=utf-8",
} as const

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ orgSlug: string }> }
) {
  const { orgSlug } = await params
  const access = await authorizeOrgAccess(orgSlug)
  if (!access.ok) {
    return NextResponse.json({ error: access.message }, { status: access.status })
  }

  const format = parseSignerExportFormat(request.nextUrl.searchParams.get("format"))
  if (format === null) {
    return NextResponse.json(
      { error: "Invalid format parameter. Use csv or json." },
      { status: 400 }
    )
  }

  const { org, user } = access
  const rows = await getSignatureExportRowsByOrg(org.id)
  const records = buildSignerExportRecords(rows, org.claTextSha256)
  const exportedAt = new Date().toISOString()

  const body =
    format === "csv"
      ? toSignerExportCsv(records)
      : toSignerExportJson({
          org: { slug: org.githubOrgSlug, name: org.name },
          exportedAt,
          currentClaSha256: org.claTextSha256,
          records,
        })

  // The file holds contributor emails, so every export is recorded.
  await createAuditEvent({
    eventType: "organization.signers_exported",
    orgId: org.id,
    userId: user.id,
    actorGithubId: user.githubId ?? null,
    actorGithubUsername: user.githubUsername,
    payload: { format, signatureCount: records.length },
  })

  const fileName = buildSignerExportFileName(org.githubOrgSlug, format, exportedAt)
  return new NextResponse(body, {
    status: 200,
    headers: {
      "Content-Type": CONTENT_TYPES[format],
      "Content-Disposition": `attachment; filename="${fileName}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  })
}
