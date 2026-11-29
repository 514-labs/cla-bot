import { SiteHeader } from "@/components/site-header"
import { OrgManageClient } from "@/components/admin/org-manage-client"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  getArchivesByOrg,
  getBypassAccountsByOrg,
  getCurrentSignersPage,
  getOutdatedSignersPage,
  getSignerCountsByClaSha,
  getSignerCountsByOrg,
} from "@/lib/db/queries"
import { ORG_MANAGE_DEFAULT_TAB, parseOrgManageTab } from "@/lib/admin/org-manage-tabs"
import { expireStaleMigration, getActiveMigrationForOrg } from "@/lib/db/migration-queries"
import { parsePageSearchParam, SIGNERS_DEFAULT_PAGE_SIZE } from "@/lib/pagination"
import { authorizeOrgAccess } from "@/lib/server/org-access"

type OrgManageSearchParams = {
  tab?: string | string[]
  currentPage?: string | string[]
  outdatedPage?: string | string[]
}

export default async function OrgManagePage({
  params,
  searchParams,
}: {
  params: Promise<{ orgSlug: string }>
  searchParams?: Promise<OrgManageSearchParams> | OrgManageSearchParams
}) {
  const { orgSlug } = await params
  const query = (await searchParams) ?? {}
  const rawTab = Array.isArray(query.tab) ? query.tab[0] : query.tab
  const initialTab = parseOrgManageTab(rawTab) ?? ORG_MANAGE_DEFAULT_TAB
  const access = await authorizeOrgAccess(orgSlug)

  if (!access.ok) {
    return (
      <div className="flex min-h-screen flex-col">
        <SiteHeader />
        <main className="flex flex-1 items-center justify-center px-4">
          <Card className="w-full max-w-xl">
            <CardContent className="py-10 text-center">
              {access.status === 401 ? (
                <>
                  <h1 className="text-2xl font-bold text-foreground">Sign in required</h1>
                  <p className="mt-2 text-muted-foreground">
                    Please sign in with GitHub before managing this organization.
                  </p>
                  <a href={`/api/auth/github?returnTo=${encodeURIComponent(`/admin/${orgSlug}`)}`}>
                    <Button className="mt-4">Sign in with GitHub</Button>
                  </a>
                </>
              ) : access.status === 403 ? (
                <>
                  <h1 className="text-2xl font-bold text-foreground">Access denied</h1>
                  <p className="mt-2 text-muted-foreground">
                    You do not have permission to manage this GitHub installation.
                  </p>
                </>
              ) : access.status === 404 ? (
                <>
                  <h1 className="text-2xl font-bold text-foreground">Organization not found</h1>
                  <p className="mt-2 text-muted-foreground">
                    No organization with slug &quot;{orgSlug}&quot; was found.
                  </p>
                </>
              ) : (
                <>
                  <h1 className="text-2xl font-bold text-foreground">Unable to verify access</h1>
                  <p className="mt-2 text-muted-foreground">
                    GitHub installation permissions could not be validated right now.
                  </p>
                </>
              )}
            </CardContent>
          </Card>
        </main>
      </div>
    )
  }

  const { org } = access
  const [signerCounts, archives, archiveSignerCounts, bypassAccounts, activeMigration] =
    await Promise.all([
      getSignerCountsByOrg(org.id, org.claTextSha256),
      getArchivesByOrg(org.id),
      getSignerCountsByClaSha(org.id),
      getBypassAccountsByOrg(org.id),
      expireStaleMigration(org.id).then(() => getActiveMigrationForOrg(org.id)),
    ])
  const [currentSignersPage, outdatedSignersPage] = await Promise.all([
    getCurrentSignersPage(org.id, org.claTextSha256, {
      page: parsePageSearchParam(query.currentPage),
      pageSize: SIGNERS_DEFAULT_PAGE_SIZE,
      totalItems: signerCounts.current,
    }),
    getOutdatedSignersPage(org.id, org.claTextSha256, {
      page: parsePageSearchParam(query.outdatedPage),
      pageSize: SIGNERS_DEFAULT_PAGE_SIZE,
      totalItems: signerCounts.outdated,
    }),
  ])

  return (
    <div className="flex min-h-screen flex-col">
      <SiteHeader />
      <main className="flex-1">
        <OrgManageClient
          org={org}
          signerCounts={signerCounts}
          currentSignersPage={currentSignersPage}
          outdatedSignersPage={outdatedSignersPage}
          archives={archives}
          archiveSignerCounts={archiveSignerCounts}
          bypassAccounts={bypassAccounts}
          currentClaMarkdown={org.claText}
          currentClaSha256={org.claTextSha256}
          initialTab={initialTab}
          activeMigrationStatus={activeMigration?.status ?? null}
        />
      </main>
    </div>
  )
}
