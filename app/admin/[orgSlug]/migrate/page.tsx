import Link from "next/link"
import { MigrateClient } from "@/components/admin/migration/migrate-client"
import { SiteHeader } from "@/components/site-header"
import { Card, CardContent } from "@/components/ui/card"
import { getMigrationOverview } from "@/lib/migration/service"
import { authorizeOrgAccess } from "@/lib/server/org-access"

export default async function MigratePage({ params }: { params: Promise<{ orgSlug: string }> }) {
  const { orgSlug } = await params
  const access = await authorizeOrgAccess(orgSlug)

  if (!access.ok) {
    return (
      <div className="flex min-h-screen flex-col">
        <SiteHeader />
        <main className="mx-auto w-full max-w-4xl flex-1 px-4 py-12">
          <Card>
            <CardContent className="py-12 text-center">
              <h1 className="text-2xl font-bold text-foreground">
                {access.status === 401 ? "Sign in required" : "Organization not available"}
              </h1>
              <p className="mt-2 text-muted-foreground">{access.message}</p>
              <Link href="/admin" className="mt-4 inline-block text-sm text-primary">
                Back to Admin
              </Link>
            </CardContent>
          </Card>
        </main>
      </div>
    )
  }

  const overview = await getMigrationOverview(access.org)
  const initial = overview.ok
    ? overview.value
    : { migration: null, versions: [], uploadMode: "local" as const }

  return (
    <div className="flex min-h-screen flex-col">
      <SiteHeader />
      <main className="flex-1">
        <MigrateClient
          org={{
            id: access.org.id,
            name: access.org.name,
            slug: access.org.githubOrgSlug,
            avatarUrl: access.org.avatarUrl,
            isActive: access.org.isActive,
            hasCla: Boolean(access.org.claTextSha256),
            currentClaSha256: access.org.claTextSha256,
          }}
          initialOverview={JSON.parse(JSON.stringify(initial))}
        />
      </main>
    </div>
  )
}
