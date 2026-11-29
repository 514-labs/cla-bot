import { NextRequest, NextResponse } from "next/server"
import {
  SIGNERS_DEFAULT_PAGE_SIZE,
  parseSignerStatusFilter,
  parseStrictPositiveInt,
} from "@/lib/admin/signers-pagination"
import {
  getAllSignersPage,
  getArchivesByOrg,
  getBypassAccountsByOrg,
  getCurrentSignersPage,
  getOutdatedSignersPage,
  getSignerCountsByClaSha,
  getSignerCountsByOrg,
} from "@/lib/db/queries"
import { authorizeOrgAccess } from "@/lib/server/org-access"

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ orgSlug: string }> }
) {
  const { orgSlug } = await params
  const access = await authorizeOrgAccess(orgSlug)
  if (!access.ok) {
    return NextResponse.json({ error: access.message }, { status: access.status })
  }

  const { searchParams } = request.nextUrl
  const rawPage = searchParams.get("page")
  const page = rawPage === null ? 1 : parseStrictPositiveInt(rawPage)
  if (page === null) {
    return NextResponse.json(
      { error: "Invalid page parameter. Use a positive integer." },
      { status: 400 }
    )
  }

  const rawPageSize = searchParams.get("pageSize")
  const pageSize =
    rawPageSize === null ? SIGNERS_DEFAULT_PAGE_SIZE : parseStrictPositiveInt(rawPageSize)
  if (pageSize === null) {
    return NextResponse.json(
      { error: "Invalid pageSize parameter. Use a positive integer." },
      { status: 400 }
    )
  }

  const status = parseSignerStatusFilter(searchParams.get("status"))
  if (status === null) {
    return NextResponse.json(
      { error: "Invalid status parameter. Use all, current, or outdated." },
      { status: 400 }
    )
  }

  const { org } = access
  const [signerCounts, archives, archiveSignerCounts, bypassAccounts] = await Promise.all([
    getSignerCountsByOrg(org.id, org.claTextSha256),
    getArchivesByOrg(org.id),
    getSignerCountsByClaSha(org.id),
    getBypassAccountsByOrg(org.id),
  ])

  const selectedTotal =
    status === "current"
      ? signerCounts.current
      : status === "outdated"
        ? signerCounts.outdated
        : signerCounts.total

  const signersPage =
    status === "current"
      ? await getCurrentSignersPage(org.id, org.claTextSha256, {
          page,
          pageSize,
          totalItems: selectedTotal,
        })
      : status === "outdated"
        ? await getOutdatedSignersPage(org.id, org.claTextSha256, {
            page,
            pageSize,
            totalItems: selectedTotal,
          })
        : await getAllSignersPage(org.id, org.claTextSha256, {
            page,
            pageSize,
            totalItems: selectedTotal,
          })

  return NextResponse.json({
    org,
    signers: signersPage.rows,
    signerCounts,
    signersPagination: {
      status,
      page: signersPage.page,
      pageSize: signersPage.pageSize,
      total: selectedTotal,
      totalPages: signersPage.totalPages,
      hasPrevPage: signersPage.page > 1,
      hasNextPage: signersPage.page < signersPage.totalPages,
    },
    archives,
    archiveSignerCounts,
    bypassAccounts,
    currentClaMarkdown: org.claText,
    currentClaSha256: org.claTextSha256,
  })
}

export async function PATCH(
  _request: NextRequest,
  _context: { params: Promise<{ orgSlug: string }> }
) {
  return NextResponse.json(
    { error: "PATCH /api/orgs/[orgSlug] is disabled. Use server actions from /admin." },
    {
      status: 405,
      headers: {
        Allow: "GET",
      },
    }
  )
}
