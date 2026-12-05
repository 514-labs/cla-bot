import { createHash } from "node:crypto"
import { neon } from "@neondatabase/serverless"
import postgres from "postgres"
import { afterAll, beforeAll, expect, test as vitestTest, vi } from "vitest"

// `server-only` throws on import outside a server component; substitute a
// no-op so recheckOpenPullRequestsAfterClaUpdate can run against embedded PG.
vi.mock("server-only", () => ({}))

const mockStartWorkflow = vi.fn<(...args: unknown[]) => Promise<{ runId: string }>>(async () => ({
  runId: "wrun_mock_recheck",
}))
vi.mock("workflow/api", () => ({
  start: (...args: unknown[]) => mockStartWorkflow(...args),
}))

import { recheckOpenPullRequestsAfterClaUpdate } from "@/lib/cla/recheck-open-prs"
import {
  beginAnalysis,
  createDraftMigration,
  getExistingSignersForOrg,
  getMigrationForOrg,
  getUserGithubIdsByLogin,
  listAllMigrationPeople,
  listMigrationVersions,
  type MigrationFile,
  transitionMigration,
  undoMigration,
} from "@/lib/db/migration-queries"
import {
  getAllCheckRuns,
  getAllComments,
  resetMockGitHub,
  upsertMockPullRequest,
} from "@/lib/github"
import {
  resetMockMigrationGitHub,
  seedMockMigrationGitHub,
} from "@/lib/migration/cla-assistant/mock-github"
import { parseClaAssistantExport } from "@/lib/migration/cla-assistant/parse"
import { planMigration } from "@/lib/migration/cla-assistant/plan"
import { buildPlanInputFromStored } from "@/lib/migration/cla-assistant/workflow-steps"
import { getMigrationFileStore } from "@/lib/migration/file-store"
import { runMigrationAnalyzeWorkflow } from "@/workflows/cla-assistant-migration-analyze"
import { runMigrationCatchUpWorkflow } from "@/workflows/cla-assistant-migration-catch-up"
import { runMigrationImportWorkflow } from "@/workflows/cla-assistant-migration-import"
import { runClaRecheckWorkflow } from "@/workflows/cla-recheck"
import {
  configureTestServerGitHub,
  getTestServerState,
  resetTestDatabase,
  resetTestServerState,
} from "@/tests/utils/db-reset"
import { requireTestDatabaseUrl } from "@/tests/utils/test-database-url"
import { TEST_USERS, type TestRole } from "@/tests/utils/fixtures"
import { clearSessionCookieCache, getSessionCookie } from "@/tests/utils/session"
import { startIntegrationServer } from "@/tests/utils/integration-server"

type TestResult = {
  name: string
  passed: boolean
  error?: string
  duration: number
}

type TestFn = (baseUrl: string) => Promise<void>

const tests: { name: string; fn: TestFn }[] = []

function test(name: string, fn: TestFn) {
  tests.push({ name, fn })
}

const nativeFetch = globalThis.fetch.bind(globalThis)
let currentRole: TestRole = "admin"
let baseUrl = ""
let stopIntegrationServer: (() => Promise<void>) | null = null
const TEST_DATABASE_URL = requireTestDatabaseUrl()
function isNeonUrl(url: string): boolean {
  return /neon\.tech|neondb\.net/.test(url)
}

type RawSqlFn = (
  strings: TemplateStringsArray,
  ...values: unknown[]
) => Promise<Record<string, unknown>[]>

const sql: RawSqlFn = isNeonUrl(TEST_DATABASE_URL)
  ? (neon(TEST_DATABASE_URL) as unknown as RawSqlFn)
  : (postgres(TEST_DATABASE_URL) as unknown as RawSqlFn)

beforeAll(async () => {
  const server = await startIntegrationServer()
  baseUrl = server.baseUrl
  stopIntegrationServer = server.stop
}, 120_000)

afterAll(async () => {
  await stopIntegrationServer?.()
})

async function authedFetch(input: RequestInfo | URL, init?: RequestInit) {
  const headers = new Headers(init?.headers)
  const sessionCookie = await getSessionCookie(currentRole)
  const existingCookie = headers.get("cookie")
  headers.set("cookie", existingCookie ? `${existingCookie}; ${sessionCookie}` : sessionCookie)
  return nativeFetch(input, { ...init, headers })
}

async function resetDb(baseUrl: string) {
  // Resets both the database (from this process) and the dev server's
  // in-memory mock GitHub state + query counters (over HTTP).
  await resetTestDatabase({ serverBaseUrl: baseUrl })
  clearSessionCookieCache()
  currentRole = "admin"
}

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(`Assertion failed: ${message}`)
}

function assertEqual<T>(actual: T, expected: T, label: string) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

async function switchRole(_baseUrl: string, role: TestRole) {
  currentRole = role
  return {
    role,
    user: TEST_USERS[role],
  }
}

async function updateClaForOrg(orgSlug: string, claMarkdown: string) {
  const hash = sha256Hex(claMarkdown)
  const rows = await sql`
    UPDATE organizations
    SET cla_text = ${claMarkdown},
        cla_text_sha256 = ${hash}
    WHERE github_org_slug = ${orgSlug}
    RETURNING id, cla_text AS "claText", cla_text_sha256 AS "claTextSha256"
  `
  const org = rows[0]
  assert(org !== undefined, `org exists for CLA update (${orgSlug})`)
  return org
}

async function setOrgActiveForTest(orgSlug: string, isActive: boolean) {
  const rows = await sql`
    UPDATE organizations
    SET is_active = ${isActive}
    WHERE github_org_slug = ${orgSlug}
    RETURNING id, is_active AS "isActive"
  `
  const org = rows[0]
  assert(org !== undefined, `org exists for activation toggle (${orgSlug})`)
  return org
}

type OrgRow = {
  id: string
  githubOrgSlug: string
  githubAccountId: string | null
  installationId: number | null
  isActive: boolean
}

async function getOrgRowBySlug(orgSlug: string): Promise<OrgRow | undefined> {
  const rows = await sql`
    SELECT id,
           github_org_slug AS "githubOrgSlug",
           github_account_id AS "githubAccountId",
           installation_id AS "installationId",
           is_active AS "isActive"
    FROM organizations
    WHERE github_org_slug = ${orgSlug}
  `
  return rows[0] as OrgRow | undefined
}

async function getOrgRowById(orgId: string): Promise<OrgRow | undefined> {
  const rows = await sql`
    SELECT id,
           github_org_slug AS "githubOrgSlug",
           github_account_id AS "githubAccountId",
           installation_id AS "installationId",
           is_active AS "isActive"
    FROM organizations
    WHERE id = ${orgId}
  `
  return rows[0] as OrgRow | undefined
}

async function addBypassAccountForOrg(params: {
  orgSlug: string
  bypassKind?: "user" | "app_bot"
  githubUserId?: string
  githubUsername: string
  actorSlug?: string
}) {
  const bypassKind = params.bypassKind ?? "user"
  const githubUserId = params.githubUserId ?? null
  const actorSlug = params.actorSlug ?? null

  const rows =
    bypassKind === "app_bot"
      ? await sql`
          INSERT INTO org_cla_bypass_accounts (id, org_id, bypass_kind, github_user_id, github_username, actor_slug, created_by_user_id, created_at)
          SELECT ${`bypass_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`}, id, 'app_bot', NULL::text, ${params.githubUsername}, ${actorSlug}, 'user_1', NOW()::text
          FROM organizations
          WHERE github_org_slug = ${params.orgSlug}
          ON CONFLICT (org_id, bypass_kind, actor_slug) DO NOTHING
          RETURNING id
        `
      : await sql`
          INSERT INTO org_cla_bypass_accounts (id, org_id, bypass_kind, github_user_id, github_username, actor_slug, created_by_user_id, created_at)
          SELECT ${`bypass_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`}, id, 'user', ${githubUserId}, ${params.githubUsername}, NULL::text, 'user_1', NOW()::text
          FROM organizations
          WHERE github_org_slug = ${params.orgSlug}
          ON CONFLICT (org_id, bypass_kind, github_user_id) DO NOTHING
          RETURNING id
        `
  assert(rows.length > 0, `bypass account inserted for ${params.orgSlug}`)
}

async function removeBypassAccountForOrg(params: {
  orgSlug: string
  bypassKind?: "user" | "app_bot"
  githubUserId?: string
  actorSlug?: string
}) {
  const bypassKind = params.bypassKind ?? "user"
  const rows =
    bypassKind === "app_bot"
      ? await sql`
          DELETE FROM org_cla_bypass_accounts
          WHERE org_id = (
            SELECT id FROM organizations WHERE github_org_slug = ${params.orgSlug}
          )
            AND bypass_kind = 'app_bot'
            AND actor_slug = ${params.actorSlug ?? null}
          RETURNING id
        `
      : await sql`
          DELETE FROM org_cla_bypass_accounts
          WHERE org_id = (
            SELECT id FROM organizations WHERE github_org_slug = ${params.orgSlug}
          )
            AND bypass_kind = 'user'
            AND github_user_id = ${params.githubUserId ?? null}
          RETURNING id
        `
  assert(rows.length > 0, `bypass account removed for ${params.orgSlug}`)
}

function sha256Hex(input: string) {
  return createHash("sha256").update(input, "utf8").digest("hex")
}

// ==========================================
// 1. AUTH & SESSION TESTS
// ==========================================

test("GET /api/auth/session returns default admin user", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/auth/session`)
  const data = await res.json()
  assertEqual(res.status, 200, "status")
  assertEqual(data.user.role, "admin", "role")
  assertEqual(data.user.githubUsername, "orgadmin", "username")
})

test("Role switch helper updates session to contributor", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "contributor")
  const res = await fetch(`${baseUrl}/api/auth/session`)
  const data = await res.json()
  assertEqual(res.status, 200, "status")
  assertEqual(data.user.role, "contributor", "role")
  assertEqual(data.user.githubUsername, "contributor1", "username")
})

test("Role switch helper can return to admin", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "contributor")
  await switchRole(baseUrl, "admin")
  const res = await fetch(`${baseUrl}/api/auth/session`)
  const data = await res.json()
  assertEqual(res.status, 200, "status")
  assertEqual(data.user.role, "admin", "role")
  assertEqual(data.user.name, "Org Admin", "name")
})

test("GET /api/github/install callback returns to admin instead of looping to GitHub", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(
    `${baseUrl}/api/github/install?setup_action=install&installation_id=123&state=%2Fadmin`,
    {
      redirect: "manual",
    }
  )
  assertEqual(res.status, 307, "status")
  const location = res.headers.get("location") ?? ""
  assert(location.includes("/admin"), "redirects to admin")
  assert(location.includes("fromInstall=1"), "includes install callback marker")
  assert(location.includes("setup_action=install"), "preserves setup action")
  assert(location.includes("installation_id=123"), "preserves installation id")
  assert(!location.includes("github.com/apps/"), "does not redirect back to GitHub install")
})

test("POST /api/auth/logout clears stored GitHub tokens and writes a sign-out audit event", async (baseUrl) => {
  await resetDb(baseUrl)
  const userId = TEST_USERS.admin.id
  const inOneHour = new Date(Date.now() + 60 * 60 * 1000).toISOString()
  const inNinetyDays = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString()

  // Simulate a signed-in user with a live refreshable GitHub App grant.
  await sql`
    UPDATE users
    SET github_access_token_encrypted = 'stale-access-token',
        github_access_token_expires_at = ${inOneHour},
        github_refresh_token_encrypted = 'stale-refresh-token',
        github_refresh_token_expires_at = ${inNinetyDays},
        github_token_kind = 'refreshable'
    WHERE id = ${userId}
  `

  const res = await fetch(`${baseUrl}/api/auth/logout`, { method: "POST", redirect: "manual" })
  assertEqual(res.status, 307, "status")
  const location = res.headers.get("location") ?? ""
  assert(location.endsWith("/"), "redirects home")
  const setCookie = res.headers.get("set-cookie") ?? ""
  assert(setCookie.includes("cla-session="), "clears session cookie")
  assert(/max-age=0/i.test(setCookie), "session cookie expires immediately")

  const rows = await sql`
    SELECT github_access_token_encrypted AS "accessToken",
           github_refresh_token_encrypted AS "refreshToken",
           github_access_token_expires_at AS "accessExpiresAt",
           github_refresh_token_expires_at AS "refreshExpiresAt",
           github_token_kind AS "tokenKind"
    FROM users
    WHERE id = ${userId}
  `
  const user = rows[0]
  assert(user !== undefined, "user still exists after sign-out")
  assertEqual(user.accessToken, null, "access token cleared")
  assertEqual(user.refreshToken, null, "refresh token cleared")
  assertEqual(user.accessExpiresAt, null, "access token expiry cleared")
  assertEqual(user.refreshExpiresAt, null, "refresh token expiry cleared")
  assertEqual(user.tokenKind, "legacy_user", "token kind reset so the row needs re-auth")

  const audit = await sql`
    SELECT event_type AS "eventType", actor_github_username AS "actor"
    FROM audit_events
    WHERE user_id = ${userId} AND event_type = 'user.signed_out'
  `
  assertEqual(audit.length, 1, "one user.signed_out audit event")
  assertEqual(audit[0]?.actor, TEST_USERS.admin.githubUsername, "audit actor username")
})

// ==========================================
// 2. ADMIN ORG LISTING TESTS
// ==========================================

test("GET /api/orgs returns admin's orgs", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/orgs`)
  const data = await res.json()
  assertEqual(res.status, 200, "status")
  assert(Array.isArray(data.orgs), "orgs is array")
  assertEqual(data.orgs.length, 2, "org count")
  assertEqual(data.orgs[0].githubOrgSlug, "fiveonefour", "first org slug")
  assertEqual(data.orgs[1].githubOrgSlug, "moose-stack", "second org slug")
})

test("GET /api/orgs returns empty for contributor (no admin orgs)", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "contributor")
  const res = await fetch(`${baseUrl}/api/orgs`)
  const data = await res.json()
  assertEqual(data.orgs.length, 0, "contributor should have no admin orgs")
})

// ==========================================
// 3. ORG DETAIL TESTS
// ==========================================

test("GET /api/orgs/fiveonefour returns org details, signers, and archives", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  const data = await res.json()
  assertEqual(res.status, 200, "status")
  assertEqual(data.org.name, "Fiveonefour", "org name")
  assertEqual(data.org.isActive, true, "org is active")
  assert(
    data.currentClaMarkdown.includes("Contributor License Agreement"),
    "CLA content via currentClaMarkdown"
  )
  assertEqual(data.signers.length, 3, "fiveonefour signers count")
  const uniqueSignerCount = new Set(data.signers.map((s: { userId: string }) => s.userId)).size
  assertEqual(uniqueSignerCount, data.signers.length, "signers are deduplicated by user")
  assert(typeof data.currentClaSha256 === "string", "currentClaSha256 is a string")
  assert(data.currentClaSha256.length === 64, "sha256 is 64 hex chars")
  assert(Array.isArray(data.archives), "archives is array")
  assert(data.archives.length >= 1, "at least 1 archive exists")
  assert(typeof data.archiveSignerCounts === "object", "archiveSignerCounts object is present")
  assert(
    typeof data.archiveSignerCounts[data.currentClaSha256] === "number",
    "archiveSignerCounts contains current CLA count"
  )
})

test("GET /api/orgs/nonexistent returns 404", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/orgs/nonexistent`)
  assertEqual(res.status, 404, "status")
})

// ==========================================
// 3b. SIGNERS PAGINATION TESTS
// ==========================================

async function seedManySignersForPagination(currentSha: string) {
  const outdatedCla = "# Historical CLA for Pagination Tests"
  const outdatedSha = sha256Hex(outdatedCla)

  await sql`
    INSERT INTO cla_archives (id, org_id, sha256, cla_text, created_at)
    VALUES ('archive_old_page', 'org_1', ${outdatedSha}, ${outdatedCla}, '2024-01-01T00:00:00.000Z')
    ON CONFLICT (org_id, sha256) DO NOTHING
  `

  // Add 52 new current signers (on top of 3 seeded = 55 current total),
  // with timestamps newer than all outdated signers.
  for (let i = 1; i <= 52; i += 1) {
    const pad = String(i).padStart(3, "0")
    const userId = `user_cur_${pad}`
    const githubId = String(5000 + i)
    const login = `current-signer-${pad}`
    const signedAt = new Date(Date.UTC(2026, 4, 1, 0, i, 0)).toISOString()

    await sql`
      INSERT INTO users (id, github_id, github_username, email, email_verified, email_source, avatar_url, name, role)
      VALUES (${userId}, ${githubId}, ${login}, ${`${login}@example.com`}, true, 'primary_verified', 'https://avatars.githubusercontent.com/u/1', ${`Current Signer ${pad}`}, 'contributor')
    `
    await sql`
      INSERT INTO cla_signatures (
        id, org_id, user_id, cla_sha256, accepted_sha256, consent_text_version,
        assented, signed_at, github_user_id_at_signature, github_username,
        email_at_signature, email_verified_at_signature, email_source,
        session_jti, name, avatar_url
      ) VALUES (
        ${`sig_cur_${pad}`}, 'org_1', ${userId}, ${currentSha}, ${currentSha}, 'v1',
        true, ${signedAt}, ${githubId}, ${login},
        ${`${login}@example.com`}, true, 'primary_verified',
        ${`session_cur_${pad}`}, ${`Current Signer ${pad}`}, 'https://avatars.githubusercontent.com/u/1'
      )
    `
  }

  // Give user_cur_001 an extra newer outdated signature to verify current-sha
  // preference and DISTINCT user counting across pagination.
  await sql`
    INSERT INTO cla_signatures (
      id, org_id, user_id, cla_sha256, accepted_sha256, consent_text_version,
      assented, signed_at, github_user_id_at_signature, github_username,
      email_at_signature, email_verified_at_signature, email_source,
      session_jti, name, avatar_url
    ) VALUES (
      'sig_cur_001_old', 'org_1', 'user_cur_001', ${outdatedSha}, ${outdatedSha}, 'v1',
      true, '2026-06-15T00:00:00.000Z', '5001', 'current-signer-001',
      'current-signer-001@example.com', true, 'primary_verified',
      'session_cur_001_old', 'Current Signer 001', 'https://avatars.githubusercontent.com/u/1'
    )
  `

  // Add 7 outdated-only signers with older timestamps so they would be pushed
  // past page 1 of an unfiltered list.
  for (let i = 1; i <= 7; i += 1) {
    const pad = String(i).padStart(3, "0")
    const userId = `user_old_${pad}`
    const githubId = String(6000 + i)
    const login = `outdated-signer-${pad}`
    const signedAt = new Date(Date.UTC(2024, 5, 1, 0, i, 0)).toISOString()

    await sql`
      INSERT INTO users (id, github_id, github_username, email, email_verified, email_source, avatar_url, name, role)
      VALUES (${userId}, ${githubId}, ${login}, ${`${login}@example.com`}, true, 'primary_verified', 'https://avatars.githubusercontent.com/u/2', ${`Outdated Signer ${pad}`}, 'contributor')
    `
    await sql`
      INSERT INTO cla_signatures (
        id, org_id, user_id, cla_sha256, accepted_sha256, consent_text_version,
        assented, signed_at, github_user_id_at_signature, github_username,
        email_at_signature, email_verified_at_signature, email_source,
        session_jti, name, avatar_url
      ) VALUES (
        ${`sig_old_${pad}`}, 'org_1', ${userId}, ${outdatedSha}, ${outdatedSha}, 'v1',
        true, ${signedAt}, ${githubId}, ${login},
        ${`${login}@example.com`}, true, 'primary_verified',
        ${`session_old_${pad}`}, ${`Outdated Signer ${pad}`}, 'https://avatars.githubusercontent.com/u/2'
      )
    `
  }

  return { outdatedSha }
}

test("3b: GET /api/orgs/[orgSlug] paginates >50 signers with exact counts and page 2 contents", async (baseUrl) => {
  await resetDb(baseUrl)
  const before = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
  const currentSha = before.currentClaSha256 as string
  await seedManySignersForPagination(currentSha)

  const page1Res = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  assertEqual(page1Res.status, 200, "page 1 status")
  const page1 = await page1Res.json()
  assertEqual(page1.signerCounts.total, 62, "exact total distinct signers")
  assertEqual(page1.signerCounts.current, 55, "exact current signers count")
  assertEqual(page1.signerCounts.outdated, 7, "exact outdated signers count")
  assertEqual(page1.signers.length, 50, "default page size returns 50 rows on page 1")
  assertEqual(page1.signersPagination.status, "all", "default status is all")
  assertEqual(page1.signersPagination.page, 1, "page 1")
  assertEqual(page1.signersPagination.pageSize, 50, "default pageSize is 50")
  assertEqual(page1.signersPagination.total, 62, "pagination total")
  assertEqual(page1.signersPagination.totalPages, 2, "totalPages")
  assertEqual(page1.signersPagination.hasPrevPage, false, "page 1 has no prev")
  assertEqual(page1.signersPagination.hasNextPage, true, "page 1 has next")

  const page2Res = await fetch(`${baseUrl}/api/orgs/fiveonefour?page=2`)
  assertEqual(page2Res.status, 200, "page 2 status")
  const page2 = await page2Res.json()
  assertEqual(page2.signers.length, 12, "page 2 returns remaining 12 signers")
  assertEqual(page2.signersPagination.page, 2, "page 2")
  assertEqual(page2.signersPagination.hasPrevPage, true, "page 2 has prev")
  assertEqual(page2.signersPagination.hasNextPage, false, "page 2 has no next")

  const combined = [...page1.signers, ...page2.signers] as Array<{
    userId: string
    signedAt: string
  }>
  const uniqueIds = new Set(combined.map((row) => row.userId))
  assertEqual(uniqueIds.size, 62, "page 1 + page 2 cover all 62 unique signers without overlap")
  for (let i = 1; i < combined.length; i += 1) {
    assert(
      combined[i - 1].signedAt >= combined[i].signedAt,
      `signers sorted newest first at index ${i}`
    )
  }
})

test("3b: status=current and status=outdated page independently so outdated signers are never hidden", async (baseUrl) => {
  await resetDb(baseUrl)
  const before = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
  const currentSha = before.currentClaSha256 as string
  const { outdatedSha } = await seedManySignersForPagination(currentSha)

  // Current signers page 1 + 2 = 55 rows, all on currentSha.
  const cur1 = await fetch(`${baseUrl}/api/orgs/fiveonefour?status=current&page=1`).then((r) =>
    r.json()
  )
  const cur2 = await fetch(`${baseUrl}/api/orgs/fiveonefour?status=current&page=2`).then((r) =>
    r.json()
  )
  assertEqual(cur1.signers.length, 50, "current page 1 has 50 rows")
  assertEqual(cur1.signersPagination.total, 55, "current total")
  assertEqual(cur1.signersPagination.totalPages, 2, "current totalPages")
  assertEqual(cur2.signers.length, 5, "current page 2 has 5 rows")
  const allCurrent = [...cur1.signers, ...cur2.signers] as Array<{
    userId: string
    claSha256: string
  }>
  assertEqual(new Set(allCurrent.map((r) => r.userId)).size, 55, "all 55 current users covered")
  assert(
    allCurrent.every((r) => r.claSha256 === currentSha),
    "every current row matches currentSha"
  )
  assert(
    allCurrent.some((r) => r.userId === "user_cur_001"),
    "dual-signed user stays in current group"
  )

  // Outdated signers appear immediately on page 1 despite 55 newer current signers.
  const out1 = await fetch(`${baseUrl}/api/orgs/fiveonefour?status=outdated&page=1`).then((r) =>
    r.json()
  )
  assertEqual(out1.signers.length, 7, "outdated page 1 returns all 7 outdated signers")
  assertEqual(out1.signersPagination.status, "outdated", "status is outdated")
  assertEqual(out1.signersPagination.total, 7, "outdated total is 7")
  assertEqual(out1.signersPagination.totalPages, 1, "outdated fits on 1 page")
  assert(
    (out1.signers as Array<{ claSha256: string }>).every((r) => r.claSha256 === outdatedSha),
    "every outdated row has outdatedSha"
  )
  assert(
    !(out1.signers as Array<{ userId: string }>).some((r) => r.userId === "user_cur_001"),
    "dual-signed user is excluded from outdated group"
  )

  // Smaller pageSize pages outdated rows cleanly.
  const outSmall2 = await fetch(
    `${baseUrl}/api/orgs/fiveonefour?status=outdated&pageSize=3&page=2`
  ).then((r) => r.json())
  assertEqual(outSmall2.signers.length, 3, "outdated page 2 with pageSize=3 has 3 rows")
  assertEqual(outSmall2.signersPagination.totalPages, 3, "7 rows / 3 = 3 pages")
  assertEqual(outSmall2.signersPagination.hasPrevPage, true, "hasPrevPage")
  assertEqual(outSmall2.signersPagination.hasNextPage, true, "hasNextPage")
})

test("3b: GET /api/orgs/[orgSlug] clamps out-of-range page/pageSize and rejects invalid params with 400", async (baseUrl) => {
  await resetDb(baseUrl)
  const before = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
  await seedManySignersForPagination(before.currentClaSha256 as string)

  // Out-of-range page clamps to last page.
  const clampedPageRes = await fetch(`${baseUrl}/api/orgs/fiveonefour?page=999`)
  assertEqual(clampedPageRes.status, 200, "clamped page status")
  const clampedPage = await clampedPageRes.json()
  assertEqual(clampedPage.signersPagination.page, 2, "page clamped to totalPages=2")
  assertEqual(clampedPage.signers.length, 12, "returns last page rows")

  // Oversized pageSize clamps to 100.
  const clampedSizeRes = await fetch(`${baseUrl}/api/orgs/fiveonefour?pageSize=500`)
  assertEqual(clampedSizeRes.status, 200, "clamped pageSize status")
  const clampedSize = await clampedSizeRes.json()
  assertEqual(clampedSize.signersPagination.pageSize, 100, "pageSize clamped to 100")
  assertEqual(clampedSize.signers.length, 62, "returns all 62 signers within clamped pageSize")
  assertEqual(clampedSize.signersPagination.totalPages, 1, "totalPages is 1")

  // Invalid query params return 400.
  for (const query of [
    "page=0",
    "page=-1",
    "page=abc",
    "page=",
    "pageSize=0",
    "pageSize=-5",
    "pageSize=xyz",
    "pageSize=",
    "status=unknown",
    "status=",
  ]) {
    const res = await fetch(`${baseUrl}/api/orgs/fiveonefour?${query}`)
    assertEqual(res.status, 400, `invalid query ?${query} returns 400`)
  }
})

test("3b: org with no CLA configured reports all signers as outdated and empty current page", async (baseUrl) => {
  await resetDb(baseUrl)
  await sql`
    UPDATE organizations
    SET cla_text = '', cla_text_sha256 = NULL
    WHERE github_org_slug = 'fiveonefour'
  `

  const curRes = await fetch(`${baseUrl}/api/orgs/fiveonefour?status=current`)
  assertEqual(curRes.status, 200, "current page status")
  const cur = await curRes.json()
  assertEqual(cur.signerCounts.total, 3, "total signers")
  assertEqual(cur.signerCounts.current, 0, "zero current signers when no CLA configured")
  assertEqual(cur.signerCounts.outdated, 3, "all signers outdated when no CLA configured")
  assertEqual(cur.signers.length, 0, "current page is empty")
  assertEqual(cur.signersPagination.totalPages, 1, "empty totalPages is 1")

  const outRes = await fetch(`${baseUrl}/api/orgs/fiveonefour?status=outdated`)
  assertEqual(outRes.status, 200, "outdated page status")
  const out = await outRes.json()
  assertEqual(out.signers.length, 3, "outdated page returns all 3 signers")
})

// ==========================================
// 4. CLA EDITING & VERSIONING TESTS
// ==========================================

test("Internal CLA mutation updates CLA text and sha256", async (baseUrl) => {
  await resetDb(baseUrl)
  const orgBefore = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
  const oldSha256 = orgBefore.currentClaSha256

  const newCla = "# Updated CLA\n\nNew agreement text here."
  const org = await updateClaForOrg("fiveonefour", newCla)
  assertEqual(org.claText, newCla, "org has updated CLA text")
  assert(org.claTextSha256 !== oldSha256, "sha256 changed after edit")

  // Verify by re-fetching org detail
  const res2 = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  const data2 = await res2.json()
  assertEqual(data2.currentClaMarkdown, newCla, "CLA persisted after re-fetch")
  assertEqual(data2.currentClaSha256, org.claTextSha256, "sha256 persisted")
})

test("Multiple CLA edits only update sha256 (no archive until signing)", async (baseUrl) => {
  await resetDb(baseUrl)
  const orgBefore = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
  const archivesBefore = orgBefore.archives.length

  // Edit 1
  const orgV2 = await updateClaForOrg("fiveonefour", "# V2 CLA")

  // Edit 2
  const orgV3 = await updateClaForOrg("fiveonefour", "# V3 CLA")
  assert(orgV2.claTextSha256 !== orgV3.claTextSha256, "each edit produces different sha256")

  // Verify: no new archives created (only signings create archives)
  const orgAfter = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
  assertEqual(orgAfter.archives.length, archivesBefore, "no new archives from edits alone")
  assertEqual(orgAfter.currentClaMarkdown, "# V3 CLA", "latest CLA content")
})

test("PATCH /api/orgs/fiveonefour returns 405", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/orgs/fiveonefour`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  })
  assertEqual(res.status, 405, "status")
})

test("PATCH /api/orgs/nonexistent returns 405", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/orgs/nonexistent`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ claMarkdown: "test" }),
  })
  assertEqual(res.status, 405, "status")
})

// ==========================================
// 5. ACTIVATE / DEACTIVATE TESTS
// ==========================================

test("Internal org mutation can deactivate an org", async (baseUrl) => {
  await resetDb(baseUrl)
  const org = await setOrgActiveForTest("fiveonefour", false)
  assertEqual(org.isActive, false, "org deactivated")

  // Verify persists
  const res2 = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  const data2 = await res2.json()
  assertEqual(data2.org.isActive, false, "deactivation persisted")
})

test("Internal org mutation can re-activate an org", async (baseUrl) => {
  await resetDb(baseUrl)
  // Deactivate
  await setOrgActiveForTest("fiveonefour", false)
  // Re-activate
  const org = await setOrgActiveForTest("fiveonefour", true)
  assertEqual(org.isActive, true, "org re-activated")
})

test("POST /api/sign blocks signing on deactivated org", async (baseUrl) => {
  await resetDb(baseUrl)
  // Deactivate the org
  await setOrgActiveForTest("fiveonefour", false)
  // Try to sign as admin
  const res = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  assertEqual(res.status, 403, "signing blocked on inactive org")
})

// ==========================================
// 6. CLA SIGNING FLOW TESTS
// ==========================================

test("GET /api/sign/fiveonefour shows already signed for contributor", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "contributor")
  const res = await fetch(`${baseUrl}/api/sign/fiveonefour`)
  const data = await res.json()
  assertEqual(res.status, 200, "status")
  assertEqual(data.alreadySigned, true, "already signed")
  assertEqual(data.needsResign, false, "no re-sign needed")
  assert(data.signature !== null, "signature exists")
  assertEqual(data.user.githubUsername, "contributor1", "user is contributor")
})

test("GET /api/sign/fiveonefour shows not signed for admin", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/sign/fiveonefour`)
  const data = await res.json()
  assertEqual(res.status, 200, "status")
  assertEqual(data.alreadySigned, false, "admin hasn't signed")
  assertEqual(data.signature, null, "no signature")
})

test("POST /api/sign creates a new signature", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  const data = await res.json()
  assertEqual(res.status, 200, "status")
  assert(data.signature !== undefined, "signature returned")
  assertEqual(data.signature.githubUsername, "orgadmin", "signer username")
  assertEqual(
    data.signature.emailAtSignature,
    "orgadmin@fiveonefour.com",
    "signature email at sign time"
  )

  // Verify persisted
  const res2 = await fetch(`${baseUrl}/api/sign/fiveonefour`)
  const data2 = await res2.json()
  assertEqual(data2.alreadySigned, true, "now signed")
})

test("POST /api/sign prevents duplicate signatures", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "contributor")
  const res = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  assertEqual(res.status, 409, "duplicate rejected")
})

test("POST /api/sign rejects stale acceptedSha256", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      orgSlug: "fiveonefour",
      acceptedSha256: "deadbeef",
      assented: true,
      consentTextVersion: "v1",
    }),
  })
  assertEqual(res.status, 409, "stale hash rejected")
})

test("POST /api/sign rejects missing orgSlug", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  })
  assertEqual(res.status, 400, "status")
})

test("POST /api/sign rejects repoName without prNumber", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour", repoName: "sdk" }),
  })
  assertEqual(res.status, 400, "status")
})

test("POST /api/sign rejects prNumber without repoName", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour", prNumber: 12 }),
  })
  assertEqual(res.status, 400, "status")
})

test("POST /api/sign returns 404 for nonexistent org", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "does-not-exist" }),
  })
  assertEqual(res.status, 404, "status")
})

test("GET /api/sign/nonexistent returns 404", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/sign/nonexistent`)
  assertEqual(res.status, 404, "status")
})

// ==========================================
// 7. RE-SIGN AFTER CLA UPDATE TESTS
// ==========================================

test("CLA update invalidates existing signatures (needs re-sign)", async (baseUrl) => {
  await resetDb(baseUrl)

  // Step 1: Contributor has signed the current CLA
  await switchRole(baseUrl, "contributor")
  const res1 = await fetch(`${baseUrl}/api/sign/fiveonefour`)
  const data1 = await res1.json()
  assertEqual(data1.alreadySigned, true, "contributor signed current CLA")
  assertEqual(data1.needsResign, false, "no re-sign needed yet")
  const originalSha256 = data1.currentSha256

  // Step 2: Admin updates the CLA text (changes sha256)
  await switchRole(baseUrl, "admin")
  const updatedOrg = await updateClaForOrg("fiveonefour", "# Updated CLA v2\n\nNew terms.")
  assert(updatedOrg.claTextSha256 !== originalSha256, "sha256 changed after edit")

  // Step 3: Contributor now needs to re-sign
  await switchRole(baseUrl, "contributor")
  const res2 = await fetch(`${baseUrl}/api/sign/fiveonefour`)
  const data2 = await res2.json()
  assertEqual(data2.alreadySigned, false, "not signed for current version")
  assertEqual(data2.needsResign, true, "re-sign required")
  assert(data2.signedSha256 !== null, "old signed sha256 returned")
  assert(data2.signedSha256 !== data2.currentSha256, "signed sha256 differs from current")
})

test("Contributor can re-sign after CLA update", async (baseUrl) => {
  await resetDb(baseUrl)

  // Step 1: Admin updates CLA
  await switchRole(baseUrl, "admin")
  await updateClaForOrg("fiveonefour", "# Updated CLA v2")

  // Step 2: Contributor re-signs
  await switchRole(baseUrl, "contributor")
  const signRes = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour", repoName: "sdk", prNumber: 20 }),
  })
  assertEqual(signRes.status, 200, "re-sign succeeded")
  const signData = await signRes.json()
  assert(signData.signature !== undefined, "new signature returned")

  // Step 3: Verify contributor is now on current version
  const res = await fetch(`${baseUrl}/api/sign/fiveonefour`)
  const data = await res.json()
  assertEqual(data.alreadySigned, true, "now signed current version")
  assertEqual(data.needsResign, false, "no re-sign needed")
})

test("Admin signers list shows outdated badges after CLA update", async (baseUrl) => {
  await resetDb(baseUrl)

  // Step 1: Check initial state -- all 3 signers on current sha256
  const res1 = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  const data1 = await res1.json()
  assertEqual(data1.signers.length, 3, "3 signers initially")
  const allOnCurrent = data1.signers.every(
    (s: { claSha256: string }) => s.claSha256 === data1.currentClaSha256
  )
  assert(allOnCurrent, "all signers on current version initially")

  // Step 2: Admin updates CLA
  await updateClaForOrg("fiveonefour", "# Updated CLA v2")

  // Step 3: All signers are now outdated (their sha256 != new sha256)
  const res2 = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  const data2 = await res2.json()
  assertEqual(data2.signers.length, 3, "still 3 signers")
  const noneOnCurrent = data2.signers.every(
    (s: { claSha256: string }) => s.claSha256 !== data2.currentClaSha256
  )
  assert(noneOnCurrent, "all signers now on outdated version")
})

test("Admin signers list keeps one latest row per user after re-sign", async (baseUrl) => {
  await resetDb(baseUrl)

  await switchRole(baseUrl, "admin")
  await updateClaForOrg("fiveonefour", "# Updated CLA v2")

  await switchRole(baseUrl, "contributor")
  const resignRes = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  assertEqual(resignRes.status, 200, "contributor re-sign succeeded")
  const resignData = await resignRes.json()
  const signerUserId = resignData.signature.userId
  assert(typeof signerUserId === "string", "resigned user id is present")

  await switchRole(baseUrl, "admin")
  const res = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  const data = await res.json()

  const userRows = data.signers.filter((s: { userId: string }) => s.userId === signerUserId)
  assertEqual(userRows.length, 1, "user appears only once in signers")
  assertEqual(userRows[0].claSha256, data.currentClaSha256, "user row points to latest CLA")
})

// ==========================================
// 7b. SIGNER EXPORT TESTS
// ==========================================

const SIGNER_EXPORT_PATH = "/api/admin/orgs/fiveonefour/signers/export"

async function parseExportCsv(res: Response) {
  // Response.text() strips a leading BOM, so check the raw bytes first.
  const bytes = new Uint8Array(await res.arrayBuffer())
  assert(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf, "CSV starts with a UTF-8 BOM")
  const text = new TextDecoder().decode(bytes.subarray(3))
  const [header, ...rows] = text.trimEnd().split("\r\n")
  const columns = (header ?? "").split(",")
  // Fixture values contain no commas or quotes, so a plain split is enough here.
  return rows.map((line) => Object.fromEntries(line.split(",").map((v, i) => [columns[i], v])))
}

test("Signer export CSV includes full history and is audited", async (baseUrl) => {
  await resetDb(baseUrl)

  const before = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
  const originalSha = before.currentClaSha256 as string
  const updated = await updateClaForOrg("fiveonefour", "# Updated CLA v2")

  await switchRole(baseUrl, "contributor")
  const resign = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  assertEqual(resign.status, 200, "contributor re-sign succeeded")
  const contributorLogin = TEST_USERS.contributor.githubUsername

  await switchRole(baseUrl, "admin")
  const res = await fetch(`${baseUrl}${SIGNER_EXPORT_PATH}?format=csv`)
  assertEqual(res.status, 200, "status")
  assertEqual(res.headers.get("content-type"), "text/csv; charset=utf-8", "content type")
  assert(
    /^attachment; filename="fiveonefour-signers-\d{4}-\d{2}-\d{2}\.csv"$/.test(
      res.headers.get("content-disposition") ?? ""
    ),
    "attachment filename"
  )
  assertEqual(res.headers.get("cache-control"), "private, no-store", "cache control")

  const rows = await parseExportCsv(res)
  assertEqual(rows.length, before.signers.length + 1, "one row per signature, including history")
  const contributorRows = rows.filter((r) => r.github_username === contributorLogin)
  assertEqual(contributorRows.length, 2, "contributor has old and new signature rows")
  assertEqual(contributorRows[0]?.cla_sha256, originalSha, "older signature first")
  assertEqual(contributorRows[0]?.is_latest_for_user, "false", "old row is not latest")
  assertEqual(contributorRows[0]?.is_current_version, "false", "old row is outdated")
  assertEqual(contributorRows[1]?.cla_sha256, updated.claTextSha256, "new signature second")
  assertEqual(contributorRows[1]?.is_latest_for_user, "true", "new row is latest")
  assertEqual(contributorRows[1]?.is_current_version, "true", "new row is current")
  assert(
    rows.every((r) => typeof r.email === "string" && r.email.length > 0),
    "every row carries the email captured at signing"
  )
  assertEqual(
    rows.filter((r) => r.is_latest_for_user === "true").length,
    before.signers.length,
    "latest rows match the Signers tab"
  )

  const audit = await sql`
    SELECT actor_github_username AS "actor", payload
    FROM audit_events
    WHERE event_type = 'organization.signers_exported'
  `
  assertEqual(audit.length, 1, "one export audit event")
  assertEqual(audit[0]?.actor, TEST_USERS.admin.githubUsername, "audit actor")
  const payload = audit[0]?.payload as { format: string; signatureCount: number }
  assertEqual(payload.format, "csv", "audit format")
  assertEqual(payload.signatureCount, rows.length, "audit row count")
})

test("Signer export JSON wraps signatures with org metadata", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}${SIGNER_EXPORT_PATH}?format=json`)
  assertEqual(res.status, 200, "status")
  assertEqual(res.headers.get("content-type"), "application/json; charset=utf-8", "content type")
  const data = await res.json()
  assertEqual(data.org.slug, "fiveonefour", "org slug")
  assertEqual(data.signatures.length, 3, "fiveonefour signature count")
  assert(typeof data.exportedAt === "string", "exportedAt present")
  assert(
    data.signatures.every(
      (s: { claSha256: string; isCurrentVersion: boolean }) =>
        s.isCurrentVersion === (s.claSha256 === data.currentClaSha256)
    ),
    "isCurrentVersion matches currentClaSha256"
  )
  const first = data.signatures[0]
  for (const key of [
    "githubUserId",
    "githubUsername",
    "name",
    "email",
    "emailVerified",
    "signedAt",
    "claVersion",
    "consentTextVersion",
  ]) {
    assert(key in first, `signature has ${key}`)
  }
  assert(!("ipHash" in first) && !("userAgent" in first), "internal evidence fields excluded")
})

test("Signer export rejects unknown formats", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}${SIGNER_EXPORT_PATH}?format=xml`)
  assertEqual(res.status, 400, "status")
  const empty = await fetch(`${baseUrl}${SIGNER_EXPORT_PATH}?format=`)
  assertEqual(empty.status, 400, "empty format status")
})

test("Signer export requires an org admin", async (baseUrl) => {
  await resetDb(baseUrl)
  const signedOut = await nativeFetch(`${baseUrl}${SIGNER_EXPORT_PATH}`)
  assertEqual(signedOut.status, 401, "signed-out status")

  await switchRole(baseUrl, "contributor")
  const contributor = await fetch(`${baseUrl}${SIGNER_EXPORT_PATH}`)
  assertEqual(contributor.status, 403, "non-admin status")

  await switchRole(baseUrl, "admin")
  const missing = await fetch(`${baseUrl}/api/admin/orgs/nonexistent/signers/export`)
  assertEqual(missing.status, 404, "unknown org status")

  const audit = await sql`
    SELECT 1 FROM audit_events WHERE event_type = 'organization.signers_exported'
  `
  assertEqual(audit.length, 0, "rejected exports are not audited")
})

test("Contributor dashboard shows re-sign required after CLA update", async (baseUrl) => {
  await resetDb(baseUrl)

  // Step 1: Admin updates CLA
  await switchRole(baseUrl, "admin")
  await updateClaForOrg("fiveonefour", "# Updated CLA v2")

  // Step 2: Contributor checks their dashboard
  await switchRole(baseUrl, "contributor")
  const res = await fetch(`${baseUrl}/api/contributor`)
  const data = await res.json()
  const fiveOneFourSig = data.signatures.find(
    (s: { orgSlug: string }) => s.orgSlug === "fiveonefour"
  )
  assert(fiveOneFourSig !== undefined, "fiveonefour signature exists")
  assertEqual(fiveOneFourSig.isCurrentVersion, false, "signature is outdated")
  assert(typeof fiveOneFourSig.signedVersionLabel === "string", "signedVersionLabel is a string")
  assertEqual(
    fiveOneFourSig.signedVersionLabel.length,
    7,
    "signedVersionLabel is 7-char sha256 prefix"
  )
})

// ==========================================
// 7c. SIGNATURE STATUS AND PR CONVERGENCE TESTS
// ==========================================

test("7c: signature on current CLA sha wins over newer outdated-sha signature", async (baseUrl) => {
  await resetDb(baseUrl)

  const orgBefore = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
  const currentSha = orgBefore.currentClaSha256 as string
  const outdatedCla = "# Historical Outdated CLA v0"
  const outdatedSha = sha256Hex(outdatedCla)

  // Seed a newer signature on an outdated CLA sha for contributor1 (user_2),
  // whose seeded current-sha signature is from 2025-10-05T09:15:00Z.
  await sql`
    INSERT INTO cla_archives (id, org_id, sha256, cla_text, created_at)
    VALUES ('archive_outdated_7c', 'org_1', ${outdatedSha}, ${outdatedCla}, '2026-06-01T12:00:00.000Z')
    ON CONFLICT (org_id, sha256) DO NOTHING
  `
  await sql`
    INSERT INTO cla_signatures (
      id, org_id, user_id, cla_sha256, accepted_sha256, consent_text_version,
      assented, signed_at, github_user_id_at_signature, github_username,
      email_at_signature, email_verified_at_signature, email_source,
      session_jti, name, avatar_url
    ) VALUES (
      'sig_outdated_newer_7c', 'org_1', 'user_2', ${outdatedSha}, ${outdatedSha}, 'v1',
      true, '2026-06-01T12:00:00.000Z', '1002', 'contributor1',
      'jane.contributor@example.com', true, 'primary_verified',
      'test-session-7c', 'Jane Contributor', 'https://api.dicebear.com/7.x/initials/svg?seed=C1&backgroundColor=0891b2'
    )
  `

  // 1. PR webhook check passes with "CLA: Signed" and no prompt comment.
  const { res: prRes, data: prData } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "contributor1",
      prAuthorId: 1002,
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 701,
      installationId: 10001,
    })
  )
  assertEqual(prRes.status, 200, "PR webhook status")
  assertEqual(prData.signed, true, "PR webhook treats contributor as signed")
  assertEqual(prData.needsResign, false, "PR webhook does not require re-sign")
  assertEqual(prData.check.status, "success", "PR webhook check status")
  assertEqual(prData.check.conclusion, "success", "PR webhook check conclusion")
  assertEqual(prData.comment, null, "PR webhook posts no prompt comment")

  const serverState = await getTestServerState(baseUrl)
  const prChecks = serverState.github.checkRuns as Array<{
    conclusion: string | null
    output: { title: string }
  }>
  const latestPrCheck = prChecks[prChecks.length - 1]
  assertEqual(latestPrCheck?.conclusion, "success", "recorded check run conclusion")
  assertEqual(latestPrCheck?.output.title, "CLA: Signed", "recorded check run title")

  // 2. GET /api/sign/fiveonefour reports alreadySigned on the current sha (and re-sign is 409).
  await switchRole(baseUrl, "contributor")
  const signStatusRes = await fetch(`${baseUrl}/api/sign/fiveonefour`)
  assertEqual(signStatusRes.status, 200, "GET /api/sign/fiveonefour status")
  const signStatus = await signStatusRes.json()
  assertEqual(signStatus.alreadySigned, true, "GET /api/sign reports alreadySigned")
  assertEqual(signStatus.needsResign, false, "GET /api/sign reports needsResign=false")
  assertEqual(signStatus.signedSha256, currentSha, "GET /api/sign returns current sha")
  assertEqual(signStatus.currentSha256, currentSha, "GET /api/sign currentSha256 matches")

  const duplicateSignRes = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  assertEqual(duplicateSignRes.status, 409, "POST /api/sign rejects duplicate current-sha signing")

  // 3. Admin org detail signers list shows contributor1 on the current version.
  await switchRole(baseUrl, "admin")
  const orgRes = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  assertEqual(orgRes.status, 200, "GET /api/orgs/fiveonefour status")
  const orgData = await orgRes.json()
  const signer = (orgData.signers as Array<{ githubUsername: string; claSha256: string }>).find(
    (entry) => entry.githubUsername === "contributor1"
  )
  assert(signer !== undefined, "contributor1 present in admin signers list")
  assertEqual(signer?.claSha256, currentSha, "admin signers list shows current CLA sha")
})

test("7c: open PR converges across deactivate, sign while paused, and reactivate recheck", async (baseUrl) => {
  await resetDb(baseUrl)
  resetMockGitHub()

  const prevAppSlug = process.env.GITHUB_APP_SLUG
  const prevUseReal = process.env.USE_REAL_GITHUB_APP
  process.env.GITHUB_APP_SLUG = "cla-bot"
  process.env.USE_REAL_GITHUB_APP = "false"

  try {
    const orgData = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
    const currentSha = orgData.currentClaSha256 as string
    const externalHeadSha = "pr-702-head-sha"
    const memberHeadSha = "pr-703-head-sha"

    upsertMockPullRequest({
      owner: "fiveonefour",
      repo: "sdk",
      number: 702,
      headSha: externalHeadSha,
      authorLogin: "external-contributor",
      authorId: 1006,
    })
    upsertMockPullRequest({
      owner: "fiveonefour",
      repo: "sdk",
      number: 703,
      headSha: memberHeadSha,
      authorLogin: "orgadmin",
      authorId: 1001,
    })

    // 1. Active org: unsigned contributor's PR fails with a prompt comment; org member passes.
    const initialRecheck = await recheckOpenPullRequestsAfterClaUpdate({
      orgSlug: "fiveonefour",
      appBaseUrl: baseUrl,
      installationId: 10001,
    })
    assertEqual(initialRecheck.error, null, "initial recheck has no error")
    assertEqual(initialRecheck.failedChecks, 1, "unsigned PR failed")
    assertEqual(initialRecheck.commentsCreated, 1, "unsigned PR got prompt comment")
    assertEqual(initialRecheck.passedOrgMemberChecks, 1, "org member PR passed")

    const initialExternalRuns = getAllCheckRuns().filter((c) => c.head_sha === externalHeadSha)
    assertEqual(
      initialExternalRuns[initialExternalRuns.length - 1]?.conclusion,
      "failure",
      "unsigned PR latest check is failure"
    )
    assertEqual(
      getAllComments().filter((c) => c.issue_number === 702).length,
      1,
      "unsigned PR has one prompt comment"
    )

    // 2. Deactivate org: both PRs pass as "CLA: Bot deactivated" and the prompt comment is removed.
    await setOrgActiveForTest("fiveonefour", false)
    const deactivateRecheck = await recheckOpenPullRequestsAfterClaUpdate({
      orgSlug: "fiveonefour",
      appBaseUrl: baseUrl,
      installationId: 10001,
    })
    assertEqual(deactivateRecheck.error, null, "deactivate recheck has no error")
    assertEqual(deactivateRecheck.passedInactiveChecks, 2, "both PRs marked deactivated success")
    assertEqual(deactivateRecheck.commentsDeleted, 1, "prompt comment deleted on deactivate")
    assertEqual(
      getAllComments().filter((c) => c.issue_number === 702).length,
      0,
      "no prompt comment remains while paused"
    )
    const pausedExternalRuns = getAllCheckRuns().filter((c) => c.head_sha === externalHeadSha)
    assertEqual(
      pausedExternalRuns[pausedExternalRuns.length - 1]?.output.title,
      "CLA: Bot deactivated",
      "paused PR check title is Bot deactivated"
    )

    // 3. While paused, add external-contributor's signature on the current CLA sha (simulating import).
    await sql`
      INSERT INTO users (id, github_id, github_username, email, email_verified, email_source, avatar_url, name, role)
      VALUES (
        'user_ext_702', '1006', 'external-contributor', 'ext@example.com', false, 'none',
        'https://avatars.githubusercontent.com/u/1006', 'External Contributor', 'contributor'
      )
      ON CONFLICT (github_id) DO NOTHING
    `
    await sql`
      INSERT INTO cla_signatures (
        id, org_id, user_id, cla_sha256, accepted_sha256, consent_text_version,
        assented, signed_at, github_user_id_at_signature, github_username,
        email_at_signature, email_verified_at_signature, email_source,
        session_jti, name, avatar_url
      ) VALUES (
        'sig_ext_702', 'org_1', 'user_ext_702', ${currentSha}, ${currentSha}, 'v1',
        true, '2026-06-02T10:00:00.000Z', '1006', 'external-contributor',
        'ext@example.com', false, 'none',
        'test-session-ext-702', 'External Contributor', 'https://avatars.githubusercontent.com/u/1006'
      )
    `

    // 4. Reactivate org and run open-PR recheck: PR converges to "CLA: Signed" with no prompt comment.
    await setOrgActiveForTest("fiveonefour", true)
    const reactivateRecheck = await recheckOpenPullRequestsAfterClaUpdate({
      orgSlug: "fiveonefour",
      appBaseUrl: baseUrl,
      installationId: 10001,
    })
    assertEqual(reactivateRecheck.error, null, "reactivate recheck has no error")
    assertEqual(
      reactivateRecheck.passedCompliantChecks,
      1,
      "signed contributor PR converged to pass"
    )
    assertEqual(reactivateRecheck.passedOrgMemberChecks, 1, "org member PR converged to pass")
    assertEqual(reactivateRecheck.failedChecks, 0, "no failing checks after reactivation")
    assertEqual(reactivateRecheck.commentsCreated, 0, "no prompt comments created")

    const finalExternalRuns = getAllCheckRuns().filter((c) => c.head_sha === externalHeadSha)
    const latestExternalRun = finalExternalRuns[finalExternalRuns.length - 1]
    assertEqual(latestExternalRun?.conclusion, "success", "reactivated signed PR passes")
    assertEqual(latestExternalRun?.output.title, "CLA: Signed", "reactivated signed PR check title")
    assertEqual(
      getAllComments().filter((c) => c.issue_number === 702).length,
      0,
      "reactivated signed PR has no prompt comment"
    )

    const finalMemberRuns = getAllCheckRuns().filter((c) => c.head_sha === memberHeadSha)
    const latestMemberRun = finalMemberRuns[finalMemberRuns.length - 1]
    assertEqual(latestMemberRun?.conclusion, "success", "reactivated member PR passes")
    assertEqual(latestMemberRun?.output.title, "CLA: Org member", "reactivated member PR title")
  } finally {
    resetMockGitHub()
    if (prevAppSlug === undefined) delete process.env.GITHUB_APP_SLUG
    else process.env.GITHUB_APP_SLUG = prevAppSlug
    if (prevUseReal === undefined) delete process.env.USE_REAL_GITHUB_APP
    else process.env.USE_REAL_GITHUB_APP = prevUseReal
  }
})

test("7c: active open-PR recheck clears failing check and prompt comment once contributor signs", async (baseUrl) => {
  await resetDb(baseUrl)
  resetMockGitHub()

  const prevAppSlug = process.env.GITHUB_APP_SLUG
  const prevUseReal = process.env.USE_REAL_GITHUB_APP
  process.env.GITHUB_APP_SLUG = "cla-bot"
  process.env.USE_REAL_GITHUB_APP = "false"

  try {
    const orgData = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
    const currentSha = orgData.currentClaSha256 as string
    const headSha = "pr-704-head-sha"

    upsertMockPullRequest({
      owner: "fiveonefour",
      repo: "sdk",
      number: 704,
      headSha,
      authorLogin: "external-contributor",
      authorId: 1006,
    })

    // Initial recheck while active posts failure + prompt comment.
    const first = await recheckOpenPullRequestsAfterClaUpdate({
      orgSlug: "fiveonefour",
      appBaseUrl: baseUrl,
      installationId: 10001,
    })
    assertEqual(first.failedChecks, 1, "unsigned PR fails initially")
    assertEqual(first.commentsCreated, 1, "unsigned PR gets prompt comment")

    // Contributor's signature is inserted (e.g., catch-up import while active).
    await sql`
      INSERT INTO users (id, github_id, github_username, email, email_verified, email_source, avatar_url, name, role)
      VALUES (
        'user_ext_704', '1006', 'external-contributor', 'ext@example.com', false, 'none',
        'https://avatars.githubusercontent.com/u/1006', 'External Contributor', 'contributor'
      )
      ON CONFLICT (github_id) DO NOTHING
    `
    await sql`
      INSERT INTO cla_signatures (
        id, org_id, user_id, cla_sha256, accepted_sha256, consent_text_version,
        assented, signed_at, github_user_id_at_signature, github_username,
        email_at_signature, email_verified_at_signature, email_source,
        session_jti, name, avatar_url
      ) VALUES (
        'sig_ext_704', 'org_1', 'user_ext_704', ${currentSha}, ${currentSha}, 'v1',
        true, '2026-06-03T10:00:00.000Z', '1006', 'external-contributor',
        'ext@example.com', false, 'none',
        'test-session-ext-704', 'External Contributor', 'https://avatars.githubusercontent.com/u/1006'
      )
    `

    // Recheck while active flips check to "CLA: Signed" and deletes the prompt comment.
    const second = await recheckOpenPullRequestsAfterClaUpdate({
      orgSlug: "fiveonefour",
      appBaseUrl: baseUrl,
      installationId: 10001,
    })
    assertEqual(second.error, null, "second recheck has no error")
    assertEqual(second.passedCompliantChecks, 1, "PR converged to passing")
    assertEqual(second.commentsDeleted, 1, "stale prompt comment removed")

    const runs = getAllCheckRuns().filter((c) => c.head_sha === headSha)
    const latest = runs[runs.length - 1]
    assertEqual(latest?.conclusion, "success", "latest check conclusion is success")
    assertEqual(latest?.output.title, "CLA: Signed", "latest check title is CLA: Signed")
    assertEqual(
      getAllComments().filter((c) => c.issue_number === 704).length,
      0,
      "no prompt comment left on PR"
    )
  } finally {
    resetMockGitHub()
    if (prevAppSlug === undefined) delete process.env.GITHUB_APP_SLUG
    else process.env.GITHUB_APP_SLUG = prevAppSlug
    if (prevUseReal === undefined) delete process.env.USE_REAL_GITHUB_APP
    else process.env.USE_REAL_GITHUB_APP = prevUseReal
  }
})

test("7c: deactivating org removes unconfigured-CLA prompt comment on /recheck", async (baseUrl) => {
  await resetDb(baseUrl)

  // Clear CLA on fiveonefour to simulate a newly installed org before CLA setup.
  await sql`
    UPDATE organizations
    SET cla_text = '', cla_text_sha256 = NULL
    WHERE github_org_slug = 'fiveonefour'
  `

  const { res: openRes, data: openData } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "external-contributor",
      prAuthorId: 1006,
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 705,
      installationId: 10001,
    })
  )
  assertEqual(openRes.status, 200, "unconfigured PR webhook status")
  assertEqual(openData.configRequired, true, "PR flagged as configRequired")
  assert(
    openData.comment?.commentMarkdown?.includes("CLA setup in progress"),
    "unconfigured-CLA prompt comment posted"
  )

  await setOrgActiveForTest("fiveonefour", false)
  const { res: recheckRes, data: recheckData } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "orgadmin" } },
    issue: {
      number: 705,
      user: { login: "external-contributor", id: 1006 },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/705" },
    },
    repository: { owner: { login: "fiveonefour" }, name: "sdk" },
    installation: { id: 10001 },
  })
  assertEqual(recheckRes.status, 200, "inactive /recheck status")
  assertEqual(recheckData.check.status, "success", "inactive /recheck passes check")

  const commentRes = await fetch(
    `${baseUrl}/api/webhook/github?orgSlug=fiveonefour&repoName=sdk&prNumber=705`
  )
  const commentData = await commentRes.json()
  assertEqual(commentData.comment, null, "unconfigured-CLA prompt comment removed on deactivate")
})

// ==========================================
// 8. CONTRIBUTOR DASHBOARD TESTS
// ==========================================

test("GET /api/contributor returns signed CLAs for contributor", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "contributor")
  const res = await fetch(`${baseUrl}/api/contributor`)
  const data = await res.json()
  assertEqual(res.status, 200, "status")
  assertEqual(data.user.githubUsername, "contributor1", "user")
  assertEqual(data.signatures.length, 2, "signature count")
  assert(
    data.signatures.some((s: { orgSlug: string }) => s.orgSlug === "fiveonefour"),
    "fiveonefour CLA present"
  )
  assert(
    data.signatures.some((s: { orgSlug: string }) => s.orgSlug === "moose-stack"),
    "moose-stack CLA present"
  )
  assertEqual(data.signedOrgCount, 2, "signed org count")
  assertEqual(data.outdatedOrgCount, 0, "outdated org count")
})

test("GET /api/contributor returns empty for admin (no signatures)", async (baseUrl) => {
  await resetDb(baseUrl)
  const res = await fetch(`${baseUrl}/api/contributor`)
  const data = await res.json()
  assertEqual(data.signatures.length, 0, "admin has no signatures")
  assertEqual(data.signedOrgCount, 0, "signed org count")
  assertEqual(data.outdatedOrgCount, 0, "outdated org count")
})

test("GET /api/contributor tracks latest signature status per org after re-sign", async (baseUrl) => {
  await resetDb(baseUrl)

  await switchRole(baseUrl, "contributor")
  const beforeRes = await fetch(`${baseUrl}/api/contributor`)
  const beforeData = await beforeRes.json()
  assertEqual(beforeData.outdatedOrgCount, 0, "no outdated orgs initially")

  await switchRole(baseUrl, "admin")
  await updateClaForOrg("fiveonefour", "# Updated CLA v2")

  await switchRole(baseUrl, "contributor")
  const outdatedRes = await fetch(`${baseUrl}/api/contributor`)
  const outdatedData = await outdatedRes.json()
  assertEqual(outdatedData.outdatedOrgCount, 1, "org becomes outdated after CLA change")

  const resignRes = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  assertEqual(resignRes.status, 200, "re-sign succeeds")

  const afterRes = await fetch(`${baseUrl}/api/contributor`)
  const afterData = await afterRes.json()
  assertEqual(afterData.outdatedOrgCount, 0, "org no longer outdated after re-sign")

  const latestFiveOneFour = afterData.signatures.find(
    (s: { orgSlug: string; isLatestForOrg: boolean }) =>
      s.orgSlug === "fiveonefour" && s.isLatestForOrg
  )
  assert(latestFiveOneFour !== undefined, "latest fiveonefour signature exists")
  assertEqual(latestFiveOneFour.orgNeedsResign, false, "latest signature is compliant")
})

test("Contributor can download their signed CLA history entry", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "contributor")

  const listRes = await fetch(`${baseUrl}/api/contributor`)
  const listData = await listRes.json()
  const signatureId = listData.signatures[0]?.id
  assert(typeof signatureId === "string", "signature id available")

  const downloadRes = await fetch(`${baseUrl}/api/contributor/signatures/${signatureId}/download`)
  const markdown = await downloadRes.text()
  assertEqual(downloadRes.status, 200, "download status")
  assert(
    (downloadRes.headers.get("content-type") ?? "").startsWith("text/markdown"),
    "markdown content-type"
  )
  assert(
    (downloadRes.headers.get("content-disposition") ?? "").includes("attachment"),
    "attachment disposition"
  )
  assert(markdown.includes("Contributor License Agreement"), "markdown body returned")
})

test("Contributor can view a historical signed CLA version inline", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "contributor")

  await updateClaForOrg("fiveonefour", "# History View v1")
  const signV1Res = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  assertEqual(signV1Res.status, 200, "v1 sign succeeds")

  await updateClaForOrg("fiveonefour", "# History View v2")
  const signV2Res = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  assertEqual(signV2Res.status, 200, "v2 sign succeeds")

  const listRes = await fetch(`${baseUrl}/api/contributor`)
  const listData = await listRes.json()
  const historySignature = listData.signatures.find(
    (signature: { orgSlug: string; isLatestForOrg: boolean }) =>
      signature.orgSlug === "fiveonefour" && !signature.isLatestForOrg
  )
  assert(historySignature !== undefined, "historical signature exists")

  const viewRes = await fetch(
    `${baseUrl}/api/contributor/signatures/${historySignature.id}/download?disposition=inline`
  )
  const markdown = await viewRes.text()
  assertEqual(viewRes.status, 200, "inline view status")
  assert(
    (viewRes.headers.get("content-disposition") ?? "").startsWith("inline"),
    "inline content disposition"
  )
  assert(markdown.includes("History View v1"), "historical CLA text returned")
  assert(!markdown.includes("History View v2"), "latest CLA text not returned")
})

test("Contributor CLA download endpoint denies access to another user's signature", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "contributor")
  const listRes = await fetch(`${baseUrl}/api/contributor`)
  const listData = await listRes.json()
  const signatureId = listData.signatures[0]?.id
  assert(typeof signatureId === "string", "signature id available")

  await switchRole(baseUrl, "admin")
  const deniedRes = await fetch(`${baseUrl}/api/contributor/signatures/${signatureId}/download`)
  assertEqual(deniedRes.status, 404, "cannot download another user's signature")
})

// ==========================================
// 9. FULL END-TO-END FLOWS
// ==========================================

test("Full flow: sign, update CLA, verify outdated, re-sign", async (baseUrl) => {
  await resetDb(baseUrl)

  // Step 1: Admin signs fiveonefour CLA (v1)
  const signRes1 = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  assertEqual(signRes1.status, 200, "admin sign v1 success")

  // Step 2: Verify admin signed v1
  const checkRes1 = await fetch(`${baseUrl}/api/sign/fiveonefour`)
  const checkData1 = await checkRes1.json()
  assertEqual(checkData1.alreadySigned, true, "admin signed")
  assertEqual(checkData1.needsResign, false, "no re-sign needed")

  // Step 3: Admin updates CLA to v2
  await updateClaForOrg("fiveonefour", "# Completely new CLA v2")

  // Step 4: Admin now needs to re-sign (their v1 signature is outdated)
  const checkRes2 = await fetch(`${baseUrl}/api/sign/fiveonefour`)
  const checkData2 = await checkRes2.json()
  assertEqual(checkData2.alreadySigned, false, "not signed for v2")
  assertEqual(checkData2.needsResign, true, "re-sign needed")

  // Step 5: Admin re-signs
  const signRes2 = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  assertEqual(signRes2.status, 200, "admin re-sign success")

  // Step 6: Verify admin is now on current version
  const checkRes3 = await fetch(`${baseUrl}/api/sign/fiveonefour`)
  const checkData3 = await checkRes3.json()
  assertEqual(checkData3.alreadySigned, true, "admin now signed v2")
  assertEqual(checkData3.needsResign, false, "no re-sign needed")

  // Step 7: Verify signers list -- admin should appear with current version
  const orgRes = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  const orgData = await orgRes.json()
  // Signers are deduplicated by user; admin should appear once and on latest version.
  assert(orgData.signers.length >= 4, "unique signer count includes admin")
  const uniqueUserCount = new Set(orgData.signers.map((s: { userId: string }) => s.userId)).size
  assertEqual(uniqueUserCount, orgData.signers.length, "signers are deduplicated")
  // At least one signer on current sha256 (admin's re-sign)
  const currentSigners = orgData.signers.filter(
    (s: { claSha256: string }) => s.claSha256 === orgData.currentClaSha256
  )
  assert(currentSigners.length >= 1, "at least 1 signer on current version")
})

test("Full flow: CLA edit visible on sign page", async (baseUrl) => {
  await resetDb(baseUrl)

  // Step 1: Admin edits CLA
  const newCla = "# Custom CLA\n\nThis is a totally custom agreement."
  await updateClaForOrg("fiveonefour", newCla)

  // Step 2: Contributor sees updated CLA on sign page
  await switchRole(baseUrl, "contributor")
  const signPageRes = await fetch(`${baseUrl}/api/sign/fiveonefour`)
  const signPageData = await signPageRes.json()
  assertEqual(signPageData.org.claMarkdown, newCla, "CLA is updated on sign page")
})

test("Full flow: role switching maintains separate data views", async (baseUrl) => {
  await resetDb(baseUrl)

  // As admin, see 2 orgs
  const adminOrgsRes = await fetch(`${baseUrl}/api/orgs`)
  const adminOrgsData = await adminOrgsRes.json()
  assertEqual(adminOrgsData.orgs.length, 2, "admin sees 2 orgs")
  assertEqual(adminOrgsData.user.role, "admin", "user is admin")

  // Switch to contributor
  await switchRole(baseUrl, "contributor")

  // As contributor, see 0 admin orgs but 2 signed CLAs
  const contribOrgsRes = await fetch(`${baseUrl}/api/orgs`)
  const contribOrgsData = await contribOrgsRes.json()
  assertEqual(contribOrgsData.orgs.length, 0, "contributor sees 0 admin orgs")

  const contribRes = await fetch(`${baseUrl}/api/contributor`)
  const contribData = await contribRes.json()
  assertEqual(contribData.signatures.length, 2, "contributor has 2 signed CLAs")
  assertEqual(contribData.user.role, "contributor", "user is contributor")

  // Switch back to admin
  await switchRole(baseUrl, "admin")

  const adminOrgsRes2 = await fetch(`${baseUrl}/api/orgs`)
  const adminOrgsData2 = await adminOrgsRes2.json()
  assertEqual(adminOrgsData2.orgs.length, 2, "admin sees orgs again")
})

test("Full flow: deactivate org blocks signing, reactivate allows it", async (baseUrl) => {
  await resetDb(baseUrl)

  // Step 1: Deactivate
  await setOrgActiveForTest("fiveonefour", false)

  // Step 2: Signing blocked
  const signRes1 = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  assertEqual(signRes1.status, 403, "signing blocked when inactive")

  // Step 3: Reactivate
  await setOrgActiveForTest("fiveonefour", true)

  // Step 4: Signing allowed again
  const signRes2 = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  assertEqual(signRes2.status, 200, "signing allowed when reactivated")
})

// ==========================================
// 10. DATABASE RESET TEST
// ==========================================

test("Reset helper restores initial state", async (baseUrl) => {
  // Mutate data
  await updateClaForOrg("fiveonefour", "MUTATED")

  // Reset
  await resetDb(baseUrl)

  // Verify restored
  const res = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  const data = await res.json()
  assert(
    data.currentClaMarkdown.includes("Contributor License Agreement"),
    "CLA restored to original"
  )
  assertEqual(data.signers.length, 3, "signers restored")
  assertEqual(data.org.isActive, true, "active state restored")
  assertEqual(data.archives.length, 1, "archives restored to 1")
})

// ==========================================
// 11. WEBHOOK / PR CHECK TESTS
// ==========================================

async function sendWebhook(baseUrl: string, event: string, payload: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/api/webhook/github`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-github-event": event,
    },
    body: JSON.stringify(payload),
  })
  // A handler that throws returns a 500 with an empty (non-JSON) body. Surface
  // that as data instead of failing the test on JSON.parse, so assertions can
  // report the actual status code.
  const text = await res.text()
  // biome-ignore lint/suspicious/noExplicitAny: response shapes vary per event; tests assert on them loosely
  let data: any
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = { raw: text }
  }
  return { res, data }
}

function makePrPayload(opts: {
  action: string
  prAuthor: string
  prAuthorId?: number
  orgSlug: string
  repoName: string
  prNumber: number
  installationId?: number
  headSha?: string
}) {
  return {
    action: opts.action,
    number: opts.prNumber,
    ...(typeof opts.installationId === "number"
      ? { installation: { id: opts.installationId } }
      : {}),
    pull_request: {
      user: {
        login: opts.prAuthor,
        ...(typeof opts.prAuthorId === "number" ? { id: opts.prAuthorId } : {}),
      },
      head: { sha: opts.headSha ?? `test-sha-${Date.now()}` },
    },
    repository: {
      name: opts.repoName,
      owner: { login: opts.orgSlug },
    },
  }
}

// -- Scenario 1: Org member -> green check, NO comment --
// orgadmin is listed in the mock GitHub client's org memberships

test("Webhook: org member opens PR -> green check, no comment", async (baseUrl) => {
  await resetDb(baseUrl)
  const { data } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "orgadmin",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 1,
    })
  )
  assertEqual(data.check.status, "success", "check passes for org member")
  assertEqual(data.orgMember, true, "flagged as org member")
  assertEqual(data.comment, null, "no comment posted for org member")
})

test("Webhook: personal account owner opens PR -> green check, no comment", async (baseUrl) => {
  await resetDb(baseUrl)

  await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: {
      id: 22001,
      account: { login: "orgadmin", id: 1001, type: "User" },
    },
    sender: { id: 1001, login: "orgadmin" },
  })

  const { data } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "orgadmin",
      prAuthorId: 1001,
      orgSlug: "orgadmin",
      repoName: "personal-repo",
      prNumber: 101,
    })
  )
  assertEqual(data.check.status, "success", "check passes for personal account owner")
  assertEqual(data.accountOwner, true, "flagged as account owner")
  assertEqual(data.comment, null, "no comment posted for account owner")
})

test("Webhook: bypassed user opens PR -> green check, no CLA comment", async (baseUrl) => {
  await resetDb(baseUrl)
  await addBypassAccountForOrg({
    orgSlug: "fiveonefour",
    githubUserId: "1004",
    githubUsername: "new-contributor",
  })

  const { data } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "new-contributor",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 102,
    })
  )
  assertEqual(data.check.status, "success", "check passes for bypassed user")
  assertEqual(data.bypassed, true, "response flags bypass")
  assertEqual(data.comment, null, "no CLA comment posted for bypassed user")
})

test("Webhook: bypassed app bot opens PR -> green check, no CLA comment", async (baseUrl) => {
  await resetDb(baseUrl)
  await addBypassAccountForOrg({
    orgSlug: "fiveonefour",
    bypassKind: "app_bot",
    actorSlug: "dependabot",
    githubUsername: "dependabot[bot]",
  })

  const { data } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "dependabot[bot]",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 112,
    })
  )
  assertEqual(data.check.status, "success", "check passes for bypassed app bot")
  assertEqual(data.bypassed, true, "response flags bypass")
  assertEqual(data.comment, null, "no CLA comment posted for bypassed app bot")
})

test("Webhook: adding bypass then /recheck removes stale CLA comment", async (baseUrl) => {
  await resetDb(baseUrl)

  const { data: initialData } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "new-contributor",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 103,
    })
  )
  assertEqual(initialData.check.status, "failure", "initial check fails before bypass")
  assert(initialData.comment?.id, "initial CLA comment exists")

  await addBypassAccountForOrg({
    orgSlug: "fiveonefour",
    githubUserId: "1004",
    githubUsername: "new-contributor",
  })

  const { data: recheckData } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "orgadmin" } },
    issue: {
      number: 103,
      user: { login: "new-contributor" },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/103" },
    },
    repository: { owner: { login: "fiveonefour" }, name: "sdk" },
    installation: { id: 10001 },
  })
  assertEqual(recheckData.check.status, "success", "recheck passes after bypass")
  assertEqual(recheckData.bypassed, true, "recheck response flags bypass")

  const getRes = await fetch(
    `${baseUrl}/api/webhook/github?orgSlug=fiveonefour&repoName=sdk&prNumber=103`
  )
  const getData = await getRes.json()
  assertEqual(getData.comment, null, "stale CLA comment removed after bypass recheck")
})

test("Webhook: removing bypass restores CLA enforcement on /recheck", async (baseUrl) => {
  await resetDb(baseUrl)
  await addBypassAccountForOrg({
    orgSlug: "fiveonefour",
    githubUserId: "1004",
    githubUsername: "new-contributor",
  })

  await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "new-contributor",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 104,
    })
  )

  await removeBypassAccountForOrg({
    orgSlug: "fiveonefour",
    githubUserId: "1004",
  })

  const { data: recheckData } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "orgadmin" } },
    issue: {
      number: 104,
      user: { login: "new-contributor" },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/104" },
    },
    repository: { owner: { login: "fiveonefour" }, name: "sdk" },
    installation: { id: 10001 },
  })
  assertEqual(recheckData.check.status, "failure", "recheck fails after bypass removal")
  assertEqual(recheckData.bypassed, undefined, "no bypass flag once removed")
  assert(
    typeof recheckData.comment?.commentMarkdown === "string" &&
      recheckData.comment.commentMarkdown.includes("Contributor License Agreement Required"),
    "CLA required comment restored after bypass removal"
  )
})

// -- Scenario 2: Non-member, never signed ANY version -> red check + unsigned comment --
// "new-contributor" exists in the mock GitHub user pool but has NEVER signed
// any CLA and does NOT exist in the app's user DB.

test("Webhook: truly unsigned non-member gets failing check + CLA comment", async (baseUrl) => {
  await resetDb(baseUrl)

  const { data } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "new-contributor",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 2,
    })
  )
  assertEqual(data.check.status, "failure", "check fails")
  assertEqual(data.signed, false, "not signed")
  assertEqual(data.needsResign, false, "needsResign is false -- never signed at all")
  assert(data.comment !== null, "comment was posted")
  assert(
    data.comment.commentMarkdown.includes("Contributor License Agreement Required"),
    "comment has 'CLA Required' header (not re-sign)"
  )
  assert(data.comment.commentMarkdown.includes("Sign the CLA"), "comment has sign CTA")
  assert(data.comment.commentMarkdown.includes("utm_source=github"), "comment has UTM tracking")
  assert(data.comment.commentMarkdown.includes("fiveonefour.com"), "comment has branding")
})

// -- Scenario 2b: After signing, async PR sync is scheduled --

test("Webhook: after signing, schedules async signer PR sync", async (baseUrl) => {
  await resetDb(baseUrl)

  // Step 1: Update CLA to v2 so contributor1's existing v1 sig is stale
  await updateClaForOrg("fiveonefour", "# Updated CLA v2")

  // Step 2: contributor1 opens PR -> fails (stale sig)
  const { data: prData } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "contributor1",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 20,
    })
  )
  assertEqual(prData.check.status, "failure", "initially fails")

  // Step 3: Switch to contributor role and sign the CLA
  await switchRole(baseUrl, "contributor")
  const signRes = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour", repoName: "sdk", prNumber: 20 }),
  })
  const signData = await signRes.json()
  assertEqual(signRes.status, 200, "sign succeeded")

  // Step 4: Verify async sync scheduling metadata is returned.
  assertEqual(signData.prSyncScheduled, true, "sign schedules async PR sync")
  assert(typeof signData.prSyncRunId === "string", "workflow run id returned")
  assertEqual(signData.prSyncScheduleError, null, "no scheduling error")
})

test("Webhook: signing without repo/pr still schedules async open PR sync", async (baseUrl) => {
  await resetDb(baseUrl)

  // Step 1: contributor1 opens PR while signed current -> success
  await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "contributor1",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 77,
    })
  )

  // Step 2: CLA update makes signature stale, /recheck forces failure + prompt comment.
  await updateClaForOrg("fiveonefour", "# Updated CLA v2 for global sign sync")
  const { data: recheckData } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "orgadmin" } },
    issue: {
      number: 77,
      user: { login: "contributor1", id: 1002 },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/77" },
    },
    repository: { owner: { login: "fiveonefour" }, name: "sdk" },
    installation: { id: 11111 },
  })
  assertEqual(recheckData.check.status, "failure", "recheck fails after CLA update")
  assert(recheckData.comment?.id, "stale comment is present before signing")

  // Step 3: Sign WITHOUT repo/pr context.
  await switchRole(baseUrl, "contributor")
  const signRes = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour" }),
  })
  const signData = await signRes.json()
  assertEqual(signRes.status, 200, "sign succeeded")
  assertEqual(signData.prSyncScheduled, true, "sign schedules async sync without repo/pr")
  assert(typeof signData.prSyncRunId === "string", "workflow run id returned")
  assertEqual(signData.prSyncScheduleError, null, "no scheduling error")
})

// -- Scenario 3: Non-member, signed old version -> red check + re-sign comment --

test("Webhook: CLA updated -> contributor needs re-sign -> failing check", async (baseUrl) => {
  await resetDb(baseUrl)

  // Update CLA (creates v2, invalidates contributor1's v1 signature)
  await updateClaForOrg("fiveonefour", "# Updated CLA v2")

  const { data } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "contributor1",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 3,
    })
  )
  assertEqual(data.check.status, "failure", "check should fail")
  assertEqual(data.signed, false, "not signed for current version")
  assertEqual(data.needsResign, true, "needs re-sign flag set")
  assert(data.comment.commentMarkdown.includes("Re-signing Required"), "comment has re-sign header")
  // Comment now shows a 7-char sha256 prefix as the version label
  assert(data.comment.commentMarkdown.includes("version"), "comment mentions version label")
})

test("Webhook: re-sign flow -- sign schedules async check/comment sync", async (baseUrl) => {
  await resetDb(baseUrl)

  // Update CLA to v2
  await updateClaForOrg("fiveonefour", "# Updated CLA v2")

  // PR opened with stale signature -> fails
  const { data: prData } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "contributor1",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 30,
    })
  )
  assertEqual(prData.check.status, "failure", "initially fails")
  assertEqual(prData.needsResign, true, "needs re-sign")

  // Contributor re-signs
  await switchRole(baseUrl, "contributor")
  const signRes = await fetch(`${baseUrl}/api/sign`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orgSlug: "fiveonefour", repoName: "sdk", prNumber: 30 }),
  })
  const signData = await signRes.json()
  assertEqual(signRes.status, 200, "re-sign succeeded")
  assertEqual(signData.prSyncScheduled, true, "re-sign schedules async sync")
  assert(typeof signData.prSyncRunId === "string", "workflow run id returned")
  assertEqual(signData.prSyncScheduleError, null, "no scheduling error")
})

// -- Scenario 4: Non-member, signed latest version -> green check, NO comment --

test("Webhook: non-member with current signature -> green check, no comment", async (baseUrl) => {
  await resetDb(baseUrl)
  // contributor1 has a valid v1 signature for fiveonefour (which IS the current version)
  const { data } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "contributor1",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 4,
    })
  )
  assertEqual(data.check.status, "success", "check passes")
  assertEqual(data.signed, true, "signed flag is true")
  assertEqual(data.comment, null, "no comment posted when already signed")
})

test("Webhook: CLA update can recheck open PR and fail until contributor re-signs", async (baseUrl) => {
  await resetDb(baseUrl)

  // Step 1: contributor1 opens a PR while signed on current CLA -> success check
  const { data: openedData } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "contributor1",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 44,
    })
  )
  assertEqual(openedData.check.status, "success", "initial check passes")
  assertEqual(openedData.comment, null, "no initial comment while current")

  // Step 2: admin updates CLA to a new version (contributor1 signature becomes outdated)
  await updateClaForOrg("fiveonefour", "# Updated CLA v2")

  // Step 3: /recheck on the same open PR should fail and post/update the re-sign comment
  const { res: recheckRes, data: recheckData } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "contributor1" } },
    issue: {
      number: 44,
      user: { login: "contributor1" },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/44" },
    },
    repository: { name: "sdk", owner: { login: "fiveonefour" } },
  })

  assertEqual(recheckRes.status, 200, "recheck accepted")
  assertEqual(recheckData.check.status, "failure", "recheck now fails on outdated signature")
  assertEqual(recheckData.needsResign, true, "recheck marks contributor as needing re-sign")
  assert(
    recheckData.comment.commentMarkdown.includes("Re-signing Required"),
    "re-sign comment posted"
  )
})

test("CLA update + /recheck command fails outdated contributors on open PRs", async (baseUrl) => {
  await resetDb(baseUrl)

  // Step 1: contributor1 opens PR while still compliant -> passing check
  const { data: openedData } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "contributor1",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 66,
    })
  )
  assertEqual(openedData.check.status, "success", "initial check passes")

  // Step 2: admin updates CLA, making the existing signature outdated
  await updateClaForOrg("fiveonefour", "# Updated CLA v2 for proactive recheck")

  // Step 3: /recheck on the same PR should now fail and post/update a re-sign comment
  const { res: recheckRes, data: recheckData } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "orgadmin" } },
    issue: {
      number: 66,
      user: { login: "contributor1" },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/66" },
    },
    repository: { name: "sdk", owner: { login: "fiveonefour" } },
  })
  assertEqual(recheckRes.status, 200, "recheck accepted")
  assertEqual(recheckData.check.status, "failure", "recheck fails on outdated signature")
  assertEqual(recheckData.needsResign, true, "recheck marks contributor as needing re-sign")

  // Step 4: bot comment is updated/created with re-sign guidance
  const commentRes = await fetch(
    `${baseUrl}/api/webhook/github?orgSlug=fiveonefour&repoName=sdk&prNumber=66`
  )
  const commentData = await commentRes.json()
  assert(commentData.comment !== null, "comment exists after /recheck")
  assert(
    commentData.comment.commentMarkdown.includes("Re-signing Required"),
    "comment prompts re-signing"
  )
})

// -- Scenario 5: Bot deactivated -> green check, NO comment --

test("Webhook: inactive org -> green check, no comment, not blocking", async (baseUrl) => {
  await resetDb(baseUrl)

  // Deactivate org
  await setOrgActiveForTest("fiveonefour", false)

  const { data } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "contributor1",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 5,
    })
  )
  assertEqual(data.skipped, true, "skipped flag is true")
  assertEqual(data.check.status, "success", "check run created as success while deactivated")
  assertEqual(data.comment, null, "no comment posted")
  assertEqual(data.inactive, true, "inactive flag returned")
})

test("Deactivate + reactivate converges PR checks on /recheck", async (baseUrl) => {
  await resetDb(baseUrl)

  await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "new-contributor",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 51,
    })
  )

  const beforeDeactivateRes = await fetch(
    `${baseUrl}/api/webhook/github?orgSlug=fiveonefour&repoName=sdk&prNumber=51`
  )
  const beforeDeactivateData = await beforeDeactivateRes.json()
  assert(beforeDeactivateData.comment !== null, "unsigned PR has initial CLA prompt comment")

  await setOrgActiveForTest("fiveonefour", false)
  const { data: inactiveRecheckData } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "orgadmin" } },
    issue: {
      number: 51,
      user: { login: "new-contributor" },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/51" },
    },
    repository: { owner: { login: "fiveonefour" }, name: "sdk" },
    installation: { id: 10001 },
  })
  assertEqual(
    inactiveRecheckData.check.status,
    "success",
    "inactive /recheck marks PR checks as success"
  )

  const afterDeactivateRes = await fetch(
    `${baseUrl}/api/webhook/github?orgSlug=fiveonefour&repoName=sdk&prNumber=51`
  )
  const afterDeactivateData = await afterDeactivateRes.json()
  assertEqual(afterDeactivateData.comment, null, "CLA prompt comment removed after deactivate run")

  await setOrgActiveForTest("fiveonefour", true)
  const { data: activeRecheckData } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "orgadmin" } },
    issue: {
      number: 51,
      user: { login: "new-contributor" },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/51" },
    },
    repository: { owner: { login: "fiveonefour" }, name: "sdk" },
    installation: { id: 10001 },
  })
  assertEqual(
    activeRecheckData.check.status,
    "failure",
    "active /recheck restores CLA enforcement failure"
  )

  const afterReactivateRes = await fetch(
    `${baseUrl}/api/webhook/github?orgSlug=fiveonefour&repoName=sdk&prNumber=51`
  )
  const afterReactivateData = await afterReactivateRes.json()
  assert(
    afterReactivateData.comment !== null,
    "CLA prompt comment restored after re-activation run"
  )
})

// -- Additional webhook tests --

test("Webhook: unknown org returns 404", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "someone",
      orgSlug: "nonexistent-org",
      repoName: "repo",
      prNumber: 6,
    })
  )
  assertEqual(res.status, 404, "404 for unknown org")
})

test("Webhook: /recheck allows org member requester", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "orgadmin" } },
    issue: {
      number: 7,
      user: { login: "new-contributor" },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/7" },
    },
    repository: { name: "sdk", owner: { login: "fiveonefour" } },
  })
  assertEqual(res.status, 200, "request accepted")
  assert(data.check !== undefined, "check was evaluated")
})

test("Webhook: /recheck allows PR author requester", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "new-contributor" } },
    issue: {
      number: 8,
      user: { login: "new-contributor" },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/8" },
    },
    repository: { name: "sdk", owner: { login: "fiveonefour" } },
  })
  assertEqual(res.status, 200, "request accepted")
  assert(data.check !== undefined, "check was evaluated")
})

test("Webhook: /recheck allows personal account owner requester", async (baseUrl) => {
  await resetDb(baseUrl)

  await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: {
      id: 22002,
      account: { login: "orgadmin", id: 1001, type: "User" },
    },
    sender: { id: 1001, login: "orgadmin" },
  })

  const { res, data } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "orgadmin" } },
    issue: {
      number: 81,
      user: { login: "new-contributor", id: 1004 },
      pull_request: { url: "https://api.github.com/repos/orgadmin/personal-repo/pulls/81" },
    },
    repository: { name: "personal-repo", owner: { login: "orgadmin" } },
    installation: { id: 22002 },
  })
  assertEqual(res.status, 200, "request accepted")
  assert(data.check !== undefined, "check was evaluated")
})

test("Webhook: /recheck allows maintainer requester", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "dev-sarah" } },
    issue: {
      number: 9,
      user: { login: "new-contributor" },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/9" },
    },
    repository: { name: "sdk", owner: { login: "fiveonefour" } },
  })
  assertEqual(res.status, 200, "request accepted")
  assert(data.check !== undefined, "check was evaluated")
})

test("Webhook: /recheck rejects unauthorized requester", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "random-dev" } },
    issue: {
      number: 10,
      user: { login: "new-contributor" },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/10" },
    },
    repository: { name: "sdk", owner: { login: "fiveonefour" } },
  })
  assertEqual(res.status, 403, "unauthorized requester is blocked")
})

test("Webhook: /recheck on non-PR issue is ignored", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "orgadmin" } },
    issue: {
      number: 11,
      user: { login: "new-contributor" },
    },
    repository: { name: "sdk", owner: { login: "fiveonefour" } },
  })
  assertEqual(res.status, 200, "request handled")
  assertEqual(data.message, "Ignored /recheck on non-PR issue", "ignored response")
})

test("Webhook: non-/recheck issue comment is ignored", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "looks good to me", user: { login: "orgadmin" } },
    issue: {
      number: 12,
      user: { login: "new-contributor" },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/sdk/pulls/12" },
    },
    repository: { name: "sdk", owner: { login: "fiveonefour" } },
  })
  assertEqual(res.status, 200, "request handled")
  assertEqual(data.message, "Not a /recheck command", "ignored response")
})

test("Webhook: missing pull_request payload fields returns 400", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(baseUrl, "pull_request", {
    action: "opened",
    number: 13,
    pull_request: {
      user: { login: "new-contributor" },
      // missing head.sha
    },
    repository: {
      name: "sdk",
      owner: { login: "fiveonefour" },
    },
  })
  assertEqual(res.status, 400, "bad payload rejected")
  assertEqual(data.error, "Missing required pull_request payload fields", "error message")
})

test("Webhook: installation created registers new org", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: { id: 22001, account: { login: "new-org", id: 7001, type: "Organization" } },
    sender: { id: 1001, login: "orgadmin" },
  })
  assertEqual(res.status, 200, "status")
  assert(data.message.includes("new-org"), "message references org")
  assert(data.org !== undefined, "org object returned")
  assertEqual(data.org.claText, "", "no built-in CLA text")
  assertEqual(data.org.claTextSha256, null, "no built-in CLA hash")

  const orgRes = await fetch(`${baseUrl}/api/orgs/new-org`)
  const orgData = await orgRes.json()
  assertEqual(orgRes.status, 200, "new org accessible")
  assertEqual(orgData.currentClaMarkdown, "", "org details expose empty CLA")
  assertEqual(orgData.currentClaSha256, null, "org details expose null CLA hash")
})

test("Webhook: non-member PR on org without configured CLA fails with config required", async (baseUrl) => {
  await resetDb(baseUrl)
  await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: {
      id: 33001,
      account: { login: "new-org", id: 3301, type: "Organization" },
    },
    sender: { id: 1001, login: "orgadmin" },
  })

  const { res, data } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "new-contributor",
      orgSlug: "new-org",
      repoName: "starter-kit",
      prNumber: 7,
    })
  )
  assertEqual(res.status, 200, "status")
  assertEqual(data.check.status, "failure", "check fails")
  assertEqual(data.configRequired, true, "config required flag set")
  assert(data.comment !== null, "bot comment posted")
  assert(data.comment.commentMarkdown.includes("not published"), "comment explains missing CLA")
})

test("Webhook: personal-account installation stores user target metadata", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res } = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: {
      id: 22003,
      account: { login: "orgadmin", id: 1001, type: "User" },
    },
    sender: { id: 1001, login: "orgadmin" },
  })
  assertEqual(res.status, 200, "installation accepted")

  const orgRes = await fetch(`${baseUrl}/api/orgs/orgadmin`)
  const orgData = await orgRes.json()
  assertEqual(orgRes.status, 200, "personal account row is accessible")
  assertEqual(orgData.org.githubAccountType, "user", "account type persisted")
  assertEqual(orgData.org.githubAccountId, "1001", "account id persisted")

  const adminOrgsRes = await fetch(`${baseUrl}/api/orgs`)
  const adminOrgsData = await adminOrgsRes.json()
  assert(
    adminOrgsData.orgs.some((org: { githubOrgSlug: string }) => org.githubOrgSlug === "orgadmin"),
    "personal account appears in authorized admin org list"
  )
})

test("Webhook: installation deleted deactivates org", async (baseUrl) => {
  await resetDb(baseUrl)
  const { data } = await sendWebhook(baseUrl, "installation", {
    action: "deleted",
    installation: { account: { login: "fiveonefour" } },
  })
  assert(data.message.includes("uninstalled"), "uninstall message")

  const row = await getOrgRowBySlug("fiveonefour")
  assertEqual(row?.isActive, false, "org deactivated after uninstall")
  assertEqual(row?.installationId, null, "installation binding cleared after uninstall")

  // An uninstalled row is no longer reachable through the admin surface.
  const orgRes = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  assertEqual(orgRes.status, 404, "uninstalled org is not exposed by the admin API")
})

test("Webhook: installation suspend and unsuspend toggles active state", async (baseUrl) => {
  await resetDb(baseUrl)

  const { res: suspendRes } = await sendWebhook(baseUrl, "installation", {
    action: "suspend",
    installation: { account: { login: "fiveonefour" } },
  })
  assertEqual(suspendRes.status, 200, "suspend accepted")

  const orgAfterSuspend = await getOrgRowBySlug("fiveonefour")
  assertEqual(orgAfterSuspend?.isActive, false, "org is inactive after suspend")

  const { res: unsuspendRes } = await sendWebhook(baseUrl, "installation", {
    action: "unsuspend",
    installation: { account: { login: "fiveonefour" } },
    sender: { id: 1, login: "orgadmin" },
  })
  assertEqual(unsuspendRes.status, 200, "unsuspend accepted")

  const orgAfterUnsuspend = await getOrgRowBySlug("fiveonefour")
  assertEqual(orgAfterUnsuspend?.isActive, true, "org is active after unsuspend")
})

test("Webhook: organization renamed reconciles slug in place", async (baseUrl) => {
  await resetDb(baseUrl)

  const before = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())

  const { res, data } = await sendWebhook(baseUrl, "organization", {
    action: "renamed",
    organization: { id: 2001, login: "fiveonefour-renamed" },
    changes: { login: { from: "fiveonefour" } },
  })
  assertEqual(res.status, 200, "status")
  assert(data.message.includes("fiveonefour -> fiveonefour-renamed"), "rename message")

  const oldSlugRes = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  assertEqual(oldSlugRes.status, 404, "old slug no longer resolves")

  const after = await fetch(`${baseUrl}/api/orgs/fiveonefour-renamed`).then((r) => r.json())
  assertEqual(after.org.id, before.org.id, "same underlying org row, not a duplicate")
  assertEqual(after.org.isActive, true, "org still active after rename")
  assertEqual(after.signers.length, before.signers.length, "signatures preserved across rename")
})

test("Webhook: organization renamed reconciles legacy org without account id via previous slug", async (baseUrl) => {
  await resetDb(baseUrl)
  await sql`UPDATE organizations SET github_account_id = NULL WHERE github_org_slug = ${"fiveonefour"}`

  const before = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
  assertEqual(before.org.githubAccountId, null, "legacy org has no account id")

  const { res, data } = await sendWebhook(baseUrl, "organization", {
    action: "renamed",
    organization: { id: 2001, login: "fiveonefour-legacy-renamed" },
    changes: { login: { from: "fiveonefour" } },
  })
  assertEqual(res.status, 200, "status")
  assert(data.message.includes("fiveonefour -> fiveonefour-legacy-renamed"), "rename message")

  const after = await fetch(`${baseUrl}/api/orgs/fiveonefour-legacy-renamed`).then((r) => r.json())
  assertEqual(after.org.id, before.org.id, "same underlying org row, not a duplicate")
  assertEqual(after.org.githubAccountId, "2001", "account id backfilled during rename")
  assertEqual(after.signers.length, before.signers.length, "signatures preserved across rename")
})

test("Webhook: organization renamed for unknown account id is a no-op", async (baseUrl) => {
  await resetDb(baseUrl)

  const { res, data } = await sendWebhook(baseUrl, "organization", {
    action: "renamed",
    organization: { id: 999999, login: "someone-elses-org" },
  })
  assertEqual(res.status, 200, "status")
  assert(data.message.includes("No org record"), "ignored: no matching account id")

  const orgRes = await fetch(`${baseUrl}/api/orgs/someone-elses-org`)
  assertEqual(orgRes.status, 404, "no org created for unrelated rename")
})

test("Webhook: installation created after external rename reconciles slug instead of duplicating", async (baseUrl) => {
  await resetDb(baseUrl)

  // Simulates a rename GitHub delivered as an `installation` event (e.g. a
  // re-sent/backfilled `created` delivery) without a prior `organization`
  // webhook having reconciled the slug yet.
  const { res, data } = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: {
      id: 10001,
      account: { login: "fiveonefour-new-name", id: 2001, type: "Organization" },
    },
    sender: { id: 1, login: "orgadmin" },
  })
  assertEqual(res.status, 200, "status")
  assert(data.message.includes("fiveonefour-new-name"), "message references new slug")

  const orgsRes = await fetch(`${baseUrl}/api/orgs`)
  const orgsData = await orgsRes.json()
  const matching = orgsData.orgs.filter((org: { githubOrgSlug: string }) =>
    org.githubOrgSlug.startsWith("fiveonefour")
  )
  assertEqual(matching.length, 1, "no duplicate org row created for the renamed account")

  const oldSlugRes = await fetch(`${baseUrl}/api/orgs/fiveonefour`)
  assertEqual(oldSlugRes.status, 404, "old slug no longer resolves")
})

test("Webhook: installation created reconciles legacy org without account id via installation id", async (baseUrl) => {
  await resetDb(baseUrl)
  await sql`UPDATE organizations SET github_account_id = NULL WHERE github_org_slug = ${"fiveonefour"}`

  const before = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
  assertEqual(before.org.githubAccountId, null, "legacy org has no account id")

  const { res, data } = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: {
      id: 10001,
      account: { login: "fiveonefour-legacy-install", id: 2001, type: "Organization" },
    },
    sender: { id: 1, login: "orgadmin" },
  })
  assertEqual(res.status, 200, "status")
  assert(data.message.includes("fiveonefour-legacy-install"), "message references new slug")

  const after = await fetch(`${baseUrl}/api/orgs/fiveonefour-legacy-install`).then((r) => r.json())
  assertEqual(after.org.id, before.org.id, "same underlying org row, not a duplicate")
  assertEqual(after.org.githubAccountId, "2001", "account id backfilled during reconcile")

  const orgsRes = await fetch(`${baseUrl}/api/orgs`)
  const orgsData = await orgsRes.json()
  const matching = orgsData.orgs.filter((org: { githubOrgSlug: string }) =>
    org.githubOrgSlug.startsWith("fiveonefour")
  )
  assertEqual(matching.length, 1, "no duplicate org row created for the renamed account")
})

test("Webhook: installation_repositories after external rename reconciles slug", async (baseUrl) => {
  await resetDb(baseUrl)

  const { res, data } = await sendWebhook(baseUrl, "installation_repositories", {
    action: "added",
    installation: {
      id: 10001,
      account: { login: "fiveonefour-repos-renamed", id: 2001, type: "Organization" },
    },
  })
  assertEqual(res.status, 200, "status")
  assert(data.message.includes("fiveonefour-repos-renamed"), "message references new slug")

  const renamedOrgRes = await fetch(`${baseUrl}/api/orgs/fiveonefour-repos-renamed`)
  assertEqual(renamedOrgRes.status, 200, "org reachable under new slug")

  const orgsRes = await fetch(`${baseUrl}/api/orgs`)
  const orgsData = await orgsRes.json()
  const matching = orgsData.orgs.filter((org: { githubOrgSlug: string }) =>
    org.githubOrgSlug.startsWith("fiveonefour")
  )
  assertEqual(matching.length, 1, "no duplicate org row created")
})

test("Webhook: installation_repositories reconciles legacy org without account id via installation id", async (baseUrl) => {
  await resetDb(baseUrl)
  await sql`UPDATE organizations SET github_account_id = NULL WHERE github_org_slug = ${"fiveonefour"}`

  const before = await fetch(`${baseUrl}/api/orgs/fiveonefour`).then((r) => r.json())
  assertEqual(before.org.githubAccountId, null, "legacy org has no account id")

  const { res, data } = await sendWebhook(baseUrl, "installation_repositories", {
    action: "added",
    installation: {
      id: 10001,
      account: { login: "fiveonefour-legacy-repos", id: 2001, type: "Organization" },
    },
  })
  assertEqual(res.status, 200, "status")
  assert(data.message.includes("fiveonefour-legacy-repos"), "message references new slug")

  const after = await fetch(`${baseUrl}/api/orgs/fiveonefour-legacy-repos`).then((r) => r.json())
  assertEqual(after.org.id, before.org.id, "same underlying org row, not a duplicate")
  assertEqual(after.org.githubAccountId, "2001", "account id backfilled during reconcile")

  const orgsRes = await fetch(`${baseUrl}/api/orgs`)
  const orgsData = await orgsRes.json()
  const matching = orgsData.orgs.filter((org: { githubOrgSlug: string }) =>
    org.githubOrgSlug.startsWith("fiveonefour")
  )
  assertEqual(matching.length, 1, "no duplicate org row created")
})

test("Webhook: installation created for a different account on a reused slug does not rebind the stale row", async (baseUrl) => {
  await resetDb(baseUrl)

  // Account A (id 5001) installs the app on the `acme` login.
  const first = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: {
      id: 30001,
      account: { login: "acme", id: 5001, type: "Organization" },
    },
    sender: { id: 1, login: "orgadmin" },
  })
  assertEqual(first.res.status, 200, "first installation accepted")
  const victimRowId = first.data.org.id as string
  assertEqual(first.data.org.githubAccountId, "5001", "row bound to account A")

  // A later uninstalls and renames itself; account B (id 6666) registers the
  // freed `acme` login and installs the app. GitHub sends no webhook for the
  // rename (personal accounts) or the app was already uninstalled (orgs).
  await sendWebhook(baseUrl, "installation", {
    action: "deleted",
    installation: { id: 30001, account: { login: "acme", id: 5001, type: "Organization" } },
  })

  const second = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: {
      id: 30002,
      account: { login: "acme", id: 6666, type: "Organization" },
    },
    sender: { id: 1, login: "orgadmin" },
  })
  assertEqual(second.res.status, 200, "second installation accepted")
  assert(second.data.message.includes("installed"), "second installation registered a new row")
  assert(second.data.org.id !== victimRowId, "B did not absorb A's row")
  assertEqual(second.data.org.githubAccountId, "6666", "new row bound to account B")
  assertEqual(second.data.org.installationId, 30002, "new row bound to B's installation")

  // A's row is intact but quarantined: still A's account id, moved off the
  // slug, inactive and unbound from any installation.
  const victimRow = await getOrgRowById(victimRowId)
  assert(victimRow !== undefined, "A's row still exists")
  assertEqual(victimRow?.githubAccountId, "5001", "A's row keeps A's account id")
  assertEqual(victimRow?.githubOrgSlug, "acme__orphaned-5001", "A's row moved to an orphan slug")
  assertEqual(victimRow?.isActive, false, "A's row is inactive")
  assertEqual(victimRow?.installationId, null, "A's row is not bound to B's installation")

  // The slug now resolves to B's row only.
  const current = await getOrgRowBySlug("acme")
  assertEqual(current?.id, second.data.org.id, "slug resolves to B's row")

  const orgsRes = await fetch(`${baseUrl}/api/orgs`)
  const orgsData = await orgsRes.json()
  const acmeRows = orgsData.orgs.filter((org: { githubOrgSlug: string }) =>
    org.githubOrgSlug.startsWith("acme")
  )
  assertEqual(acmeRows.length, 1, "only the live installation is listed")
  assertEqual(acmeRows[0].id, second.data.org.id, "listed row is B's")
})

test("Webhook: installation_repositories for a different account on a reused slug does not rebind the stale row", async (baseUrl) => {
  await resetDb(baseUrl)

  const first = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: {
      id: 30001,
      account: { login: "acme", id: 5001, type: "Organization" },
    },
    sender: { id: 1, login: "orgadmin" },
  })
  const victimRowId = first.data.org.id as string

  const { res } = await sendWebhook(baseUrl, "installation_repositories", {
    action: "added",
    installation: {
      id: 30002,
      account: { login: "acme", id: 6666, type: "Organization" },
    },
  })
  assertEqual(res.status, 200, "installation_repositories accepted")

  const victimRow = await getOrgRowById(victimRowId)
  assertEqual(victimRow?.githubAccountId, "5001", "A's row keeps A's account id")
  assertEqual(victimRow?.installationId, null, "A's row was not rebound to B's installation")
  assertEqual(victimRow?.isActive, false, "A's row is inactive")
  assertEqual(victimRow?.githubOrgSlug, "acme__orphaned-5001", "A's row moved to an orphan slug")
  assertEqual(await getOrgRowBySlug("acme"), undefined, "no row was created for B by this event")
})

test("Webhook: original account reclaiming its slug recovers its quarantined row", async (baseUrl) => {
  await resetDb(baseUrl)

  const first = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: { id: 30001, account: { login: "acme", id: 5001, type: "Organization" } },
    sender: { id: 1, login: "orgadmin" },
  })
  const victimRowId = first.data.org.id as string

  const second = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: { id: 30002, account: { login: "acme", id: 6666, type: "Organization" } },
    sender: { id: 1, login: "orgadmin" },
  })
  const squatterRowId = second.data.org.id as string

  // B gives the login up; A takes `acme` back and reinstalls.
  const third = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: { id: 30003, account: { login: "acme", id: 5001, type: "Organization" } },
    sender: { id: 1, login: "orgadmin" },
  })
  assertEqual(third.res.status, 200, "reinstall accepted")
  assertEqual(third.data.org.id, victimRowId, "A's original row is reused")
  assertEqual(third.data.org.githubOrgSlug, "acme", "A's row is back on the slug")
  assertEqual(third.data.org.installationId, 30003, "A's row bound to the new installation")
  assertEqual(third.data.org.isActive, true, "A's row active again")

  const squatterRow = await getOrgRowById(squatterRowId)
  assertEqual(squatterRow?.githubAccountId, "6666", "B's row keeps B's account id")
  assertEqual(squatterRow?.githubOrgSlug, "acme__orphaned-6666", "B's row moved off the slug")
  assertEqual(squatterRow?.installationId, null, "B's row unbound")
})

test("Webhook: a legacy row without an account id squatting the target slug is quarantined on rename", async (baseUrl) => {
  await resetDb(baseUrl)

  // A installs on `acme`, then renames to `acme-new`.
  const first = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: { id: 31001, account: { login: "acme", id: 5001, type: "Organization" } },
    sender: { id: 1, login: "orgadmin" },
  })
  const rowAId = first.data.org.id as string
  const renamed = await sendWebhook(baseUrl, "organization", {
    action: "renamed",
    organization: { id: 5001, login: "acme-new" },
    changes: { login: { from: "acme" } },
  })
  assertEqual(renamed.res.status, 200, "rename accepted")

  // A legacy row (no account id recorded) ends up on the freed `acme` login.
  const legacy = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: { id: 31002, account: { login: "acme", type: "Organization" } },
    sender: { id: 1, login: "orgadmin" },
  })
  assertEqual(legacy.res.status, 200, "legacy install accepted")
  const legacyRowId = legacy.data.org.id as string
  assert(legacyRowId !== rowAId, "legacy install created its own row")
  const legacyBefore = await getOrgRowById(legacyRowId)
  assertEqual(legacyBefore?.githubAccountId, null, "legacy row has no account id")

  // A renames back to `acme`. The legacy squatter must be moved aside so the
  // unique slug can be reclaimed, instead of the rename failing on the constraint.
  const back = await sendWebhook(baseUrl, "organization", {
    action: "renamed",
    organization: { id: 5001, login: "acme" },
    changes: { login: { from: "acme-new" } },
  })
  assertEqual(back.res.status, 200, "rename back accepted")
  const rowA = await getOrgRowById(rowAId)
  assertEqual(rowA?.githubOrgSlug, "acme", "A's row is back on the slug")
  const legacyAfter = await getOrgRowById(legacyRowId)
  assertEqual(legacyAfter?.githubOrgSlug, "acme__orphaned-unknown", "legacy row moved off the slug")
  assertEqual(legacyAfter?.installationId, null, "legacy row unbound")
  assertEqual(legacyAfter?.isActive, false, "legacy row deactivated")
})

test("Webhook: an installation payload without account.id does not erase the stored account id", async (baseUrl) => {
  await resetDb(baseUrl)

  const created = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: { id: 32001, account: { login: "acme", id: 5001, type: "Organization" } },
    sender: { id: 1, login: "orgadmin" },
  })
  const rowId = created.data.org.id as string
  assertEqual(
    (await getOrgRowById(rowId))?.githubAccountId,
    "5001",
    "account id recorded on install"
  )

  // GitHub occasionally omits fields; a payload with no account.id must not
  // downgrade the row to a legacy (null identity) row.
  const deleted = await sendWebhook(baseUrl, "installation", {
    action: "deleted",
    installation: { id: 32001, account: { login: "acme", type: "Organization" } },
    sender: { id: 1, login: "orgadmin" },
  })
  assertEqual(deleted.res.status, 200, "uninstall accepted")
  const row = await getOrgRowById(rowId)
  assertEqual(row?.installationId, null, "installation unbound")
  assertEqual(row?.githubAccountId, "5001", "stored account id preserved")

  // A slug-only reinstall by a different account must now hit the identity
  // guard instead of adopting the row as legacy.
  const other = await sendWebhook(baseUrl, "installation", {
    action: "created",
    installation: { id: 32002, account: { login: "acme", id: 6666, type: "Organization" } },
    sender: { id: 1, login: "orgadmin" },
  })
  assertEqual(other.res.status, 200, "other account install accepted")
  assert(other.data.org.id !== rowId, "other account gets its own row")
  const original = await getOrgRowById(rowId)
  assertEqual(original?.githubAccountId, "5001", "original row keeps its identity")
  assertEqual(
    original?.githubOrgSlug,
    "acme__orphaned-5001",
    "original row moved to the orphan slug"
  )
})

test("Webhook: pull_request from a different owner account on a reused slug is not served by the stale row", async (baseUrl) => {
  await resetDb(baseUrl)

  // Seeded `fiveonefour` is account 2001 / installation 10001. A PR whose
  // repository owner is a different account (the login was re-registered)
  // must not rebind or use that row.
  const { res, data } = await sendWebhook(baseUrl, "pull_request", {
    action: "opened",
    number: 77,
    installation: { id: 40001 },
    pull_request: {
      user: { login: "contributor1", id: 1002 },
      head: { sha: `test-sha-${Date.now()}` },
    },
    repository: {
      name: "repo",
      owner: { login: "fiveonefour", id: 6666 },
    },
  })
  assertEqual(res.status, 404, "PR check aborted as unregistered")
  assert(String(data.error).includes("different account"), "error explains the identity mismatch")

  const row = await getOrgRowBySlug("fiveonefour")
  assertEqual(row?.installationId, 10001, "stale row was not rebound to the PR's installation")
  assertEqual(row?.githubAccountId, "2001", "stale row keeps its account id")
})

test("Webhook: /recheck from a different owner account on a reused slug is not served by the stale row", async (baseUrl) => {
  await resetDb(baseUrl)

  // Same identity guard as the pull_request path: the recheck payload names
  // the repository owner's account id, and it does not match the seeded row.
  const { res, data } = await sendWebhook(baseUrl, "issue_comment", {
    action: "created",
    comment: { body: "/recheck", user: { login: "orgadmin" } },
    issue: {
      number: 78,
      user: { login: "contributor1", id: 1002 },
      pull_request: { url: "https://api.github.com/repos/fiveonefour/repo/pulls/78" },
    },
    repository: { owner: { login: "fiveonefour", id: 6666 }, name: "repo" },
    installation: { id: 40002 },
  })
  assertEqual(res.status, 404, "recheck aborted as unregistered")
  assert(String(data.error).includes("different account"), "error explains the identity mismatch")

  const row = await getOrgRowBySlug("fiveonefour")
  assertEqual(row?.installationId, 10001, "stale row was not rebound to the recheck's installation")
  assertEqual(row?.githubAccountId, "2001", "stale row keeps its account id")
})

test("Webhook: ping event is acknowledged", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(baseUrl, "ping", {
    zen: "Keep it logically awesome.",
    hook_id: 123,
  })
  assertEqual(res.status, 200, "ping accepted")
  assertEqual(data.message, "Webhook ping received", "ping message")
  assertEqual(data.zen, "Keep it logically awesome.", "zen echoed")
  assertEqual(data.hookId, 123, "hook id echoed")
})

test("Webhook: duplicate delivery id is deduplicated", async (baseUrl) => {
  await resetDb(baseUrl)

  const payload = makePrPayload({
    action: "opened",
    prAuthor: "new-contributor",
    orgSlug: "fiveonefour",
    repoName: "sdk",
    prNumber: 88,
  })

  const firstRes = await fetch(`${baseUrl}/api/webhook/github`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-github-event": "pull_request",
      "x-github-delivery": "dup-delivery-88",
    },
    body: JSON.stringify(payload),
  })
  assertEqual(firstRes.status, 200, "first delivery processed")

  const secondRes = await fetch(`${baseUrl}/api/webhook/github`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-github-event": "pull_request",
      "x-github-delivery": "dup-delivery-88",
    },
    body: JSON.stringify(payload),
  })
  const secondData = await secondRes.json()
  assertEqual(secondRes.status, 200, "duplicate delivery accepted")
  assertEqual(secondData.message, "Duplicate delivery ignored", "duplicate ignored")
})

test("Webhook: unsigned PR comment includes branding with UTM", async (baseUrl) => {
  await resetDb(baseUrl)
  // "new-contributor" has never signed, so will get unsigned comment immediately
  const { data } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "new-contributor",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 50,
    })
  )
  const md = data.comment.commentMarkdown as string
  assert(md.includes("Built with love by"), "has 'built with love' text")
  assert(md.includes("utm_source=cla_bot"), "branding link has utm_source")
  assert(md.includes("utm_medium=github_pr_comment"), "branding link has utm_medium")
  assert(md.includes("utm_campaign=fiveonefour_referral"), "branding link has utm_campaign")
})

// ==========================================
// 12. MERGE QUEUE / merge_group TESTS
// ==========================================

function makeMergeGroupPayload(opts: {
  action: string
  orgSlug: string
  repoName: string
  headSha?: string
}) {
  return {
    action: opts.action,
    merge_group: {
      head_sha: opts.headSha ?? `mg-sha-${Date.now()}`,
      head_ref: "refs/heads/gh-readonly-queue/main/pr-1-abc",
      base_sha: "base-sha-000",
      base_ref: "refs/heads/main",
    },
    repository: {
      name: opts.repoName,
      owner: { login: opts.orgSlug },
    },
  }
}

test("Webhook: merge_group checks_requested -> auto-pass check", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(
    baseUrl,
    "merge_group",
    makeMergeGroupPayload({
      action: "checks_requested",
      orgSlug: "fiveonefour",
      repoName: "sdk",
    })
  )
  assertEqual(res.status, 200, "merge_group returns 200")
  assertEqual(data.check.status, "success", "merge_group check passes")
  assertEqual(data.check.conclusion, "success", "merge_group conclusion is success")
  assertEqual(data.mergeGroup, true, "response flags mergeGroup")
})

test("Webhook: merge_group non-checks_requested action is ignored", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(
    baseUrl,
    "merge_group",
    makeMergeGroupPayload({
      action: "destroyed",
      orgSlug: "fiveonefour",
      repoName: "sdk",
    })
  )
  assertEqual(res.status, 200, "non-checks_requested returns 200")
  assert(data.message.includes("ignored"), "non-checks_requested action is ignored")
})

test("Webhook: merge_group retries a transient createCheckRun failure", async (baseUrl) => {
  await resetDb(baseUrl)
  await configureTestServerGitHub(baseUrl, {
    failures: { createCheckRun: { status: 502, message: "Injected 502", times: 1 } },
  })

  const { res, data } = await sendWebhook(
    baseUrl,
    "merge_group",
    makeMergeGroupPayload({
      action: "checks_requested",
      orgSlug: "fiveonefour",
      repoName: "sdk",
    })
  )
  assertEqual(res.status, 200, "merge_group succeeds after the retry")
  assertEqual(data.check.conclusion, "success", "merge queue check passes")

  const state = await getTestServerState(baseUrl)
  const creates = state.github.calls.filter((call) => call.method === "createCheckRun")
  assertEqual(creates.length, 2, "createCheckRun retried once")
  assertEqual(creates[1].error, null, "second createCheckRun succeeded")
})

test("Webhook: merge_group missing fields returns 400", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res } = await sendWebhook(baseUrl, "merge_group", {
    action: "checks_requested",
    merge_group: { head_sha: "sha-123" },
    repository: { name: "sdk" },
    // missing repository.owner.login
  })
  assertEqual(res.status, 400, "missing fields returns 400")
})

// ==========================================
// 13. CHECK_SUITE MERGE QUEUE TESTS
// ==========================================

function makeCheckSuitePayload(opts: {
  action: string
  orgSlug: string
  repoName: string
  headBranch: string
  headSha?: string
}) {
  return {
    action: opts.action,
    check_suite: {
      head_sha: opts.headSha ?? `cs-sha-${Date.now()}`,
      head_branch: opts.headBranch,
    },
    repository: {
      name: opts.repoName,
      owner: { login: opts.orgSlug },
    },
  }
}

test("Webhook: check_suite requested on merge queue branch -> auto-pass check", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(
    baseUrl,
    "check_suite",
    makeCheckSuitePayload({
      action: "requested",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      headBranch: "gh-readonly-queue/main/pr-42-abc123",
    })
  )
  assertEqual(res.status, 200, "check_suite merge queue returns 200")
  assertEqual(data.check.status, "success", "check_suite merge queue check passes")
  assertEqual(data.check.conclusion, "success", "check_suite merge queue conclusion is success")
  assertEqual(data.mergeQueue, true, "response flags mergeQueue")
})

test("Webhook: check_suite requested on regular branch is ignored", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(
    baseUrl,
    "check_suite",
    makeCheckSuitePayload({
      action: "requested",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      headBranch: "feature/my-branch",
    })
  )
  assertEqual(res.status, 200, "non-merge-queue check_suite returns 200")
  assert(data.message.includes("ignored"), "non-merge-queue branch check_suite is ignored")
})

test("Webhook: check_suite non-requested action is ignored", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(
    baseUrl,
    "check_suite",
    makeCheckSuitePayload({
      action: "completed",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      headBranch: "gh-readonly-queue/main/pr-42-abc123",
    })
  )
  assertEqual(res.status, 200, "non-requested action returns 200")
  assert(data.message.includes("ignored"), "non-requested check_suite action is ignored")
})

// GitHub's "Re-run" button on the CLA check sends check_run.rerequested to the
// app that owns the check; "Re-run all checks" sends check_suite.rerequested.

function makeCheckRunPayload(opts: {
  action: string
  name?: string
  headSha: string
  headBranch?: string
  pullRequests?: { number: number }[]
}) {
  return {
    action: opts.action,
    check_run: {
      name: opts.name ?? "CLA Bot / Contributor License Agreement",
      head_sha: opts.headSha,
      pull_requests: opts.pullRequests ?? [],
      check_suite: { head_branch: opts.headBranch ?? "feature/branch" },
    },
    repository: { name: "sdk", owner: { login: "fiveonefour" } },
  }
}

test("Webhook: check_run rerequested re-runs the CLA check with current policy", async (baseUrl) => {
  await resetDb(baseUrl)
  const headSha = `rerun-sha-${Date.now()}`
  const { data: openedData } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "contributor1",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 4101,
      headSha,
    })
  )
  assertEqual(openedData.check.status, "success", "initial check passes")

  await updateClaForOrg("fiveonefour", "# Updated CLA v2 for re-run")

  const { res, data } = await sendWebhook(
    baseUrl,
    "check_run",
    makeCheckRunPayload({ action: "rerequested", headSha, pullRequests: [{ number: 4101 }] })
  )
  assertEqual(res.status, 200, "check_run rerequested accepted")
  assertEqual(data.check.status, "failure", "re-run fails on outdated signature")
  assertEqual(data.needsResign, true, "re-run marks contributor as needing re-sign")
})

test("Webhook: check_run rerequested finds fork PRs by head commit", async (baseUrl) => {
  await resetDb(baseUrl)
  const headSha = `fork-rerun-sha-${Date.now()}`
  await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "contributor1",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 4102,
      headSha,
    })
  )
  await updateClaForOrg("fiveonefour", "# Updated CLA v2 for fork re-run")

  const { res, data } = await sendWebhook(
    baseUrl,
    "check_run",
    makeCheckRunPayload({ action: "rerequested", headSha })
  )
  assertEqual(res.status, 200, "fork re-run accepted")
  assertEqual(data.check.status, "failure", "fork re-run uses current policy")
})

test("Webhook: check_run rerequested with no open PR for the commit is a no-op", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(
    baseUrl,
    "check_run",
    makeCheckRunPayload({ action: "rerequested", headSha: `orphan-sha-${Date.now()}` })
  )
  assertEqual(res.status, 200, "no-op re-run returns 200")
  assert(data.message.includes("No open pull request"), "reports that no PR matched")
})

test("Webhook: check_run rerequested skips closed pull requests", async (baseUrl) => {
  await resetDb(baseUrl)
  const headSha = `closed-rerun-sha-${Date.now()}`
  const pr = {
    prAuthor: "contributor1",
    orgSlug: "fiveonefour",
    repoName: "sdk",
    prNumber: 4104,
    headSha,
  }
  await sendWebhook(baseUrl, "pull_request", makePrPayload({ action: "opened", ...pr }))
  await sendWebhook(baseUrl, "pull_request", makePrPayload({ action: "closed", ...pr }))

  const byNumber = await sendWebhook(
    baseUrl,
    "check_run",
    makeCheckRunPayload({ action: "rerequested", headSha, pullRequests: [{ number: 4104 }] })
  )
  assertEqual(byNumber.res.status, 200, "closed PR re-run returns 200")
  assert(byNumber.data.message.includes("No open pull request"), "closed PR is skipped")

  const byCommit = await sendWebhook(
    baseUrl,
    "check_run",
    makeCheckRunPayload({ action: "rerequested", headSha })
  )
  assert(byCommit.data.message.includes("No open pull request"), "closed fork PR is skipped")
})

test("Webhook: check_run events for other checks or actions are ignored", async (baseUrl) => {
  await resetDb(baseUrl)
  const other = await sendWebhook(
    baseUrl,
    "check_run",
    makeCheckRunPayload({ action: "rerequested", name: "ci / build", headSha: "sha-other" })
  )
  assertEqual(other.res.status, 200, "other check returns 200")
  assert(other.data.message.includes("ignored"), "re-run of another app's check is ignored")

  const completed = await sendWebhook(
    baseUrl,
    "check_run",
    makeCheckRunPayload({ action: "completed", headSha: "sha-completed" })
  )
  assertEqual(completed.res.status, 200, "completed check_run returns 200")
  assert(completed.data.message.includes("ignored"), "non-rerequested check_run is ignored")
})

test("Webhook: check_run rerequested on merge queue branch re-passes the check", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(
    baseUrl,
    "check_run",
    makeCheckRunPayload({
      action: "rerequested",
      headSha: `mq-rerun-${Date.now()}`,
      headBranch: "gh-readonly-queue/main/pr-42-abc123",
    })
  )
  assertEqual(res.status, 200, "merge queue re-run returns 200")
  assertEqual(data.check.conclusion, "success", "merge queue re-run passes")
  assertEqual(data.mergeQueue, true, "response flags mergeQueue")
})

test("Webhook: check_suite rerequested re-runs the CLA check", async (baseUrl) => {
  await resetDb(baseUrl)
  const headSha = `suite-rerun-sha-${Date.now()}`
  await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "contributor1",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 4103,
      headSha,
    })
  )
  await updateClaForOrg("fiveonefour", "# Updated CLA v2 for suite re-run")

  const { res, data } = await sendWebhook(
    baseUrl,
    "check_suite",
    makeCheckSuitePayload({
      action: "rerequested",
      orgSlug: "fiveonefour",
      repoName: "sdk",
      headBranch: "feature/my-branch",
      headSha,
    })
  )
  assertEqual(res.status, 200, "check_suite rerequested accepted")
  assertEqual(data.check.status, "failure", "suite re-run uses current policy")
})

test("Webhook: check_suite merge queue missing fields returns 400", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res } = await sendWebhook(baseUrl, "check_suite", {
    action: "requested",
    check_suite: {
      head_sha: "sha-456",
      head_branch: "gh-readonly-queue/main/pr-99-def",
    },
    repository: { name: "sdk" },
    // missing repository.owner.login
  })
  assertEqual(res.status, 400, "missing fields returns 400")
})

// ==========================================
// RUNNER
// ==========================================

// ==========================================
// 15. TEST HARNESS: SERVER STATE, CALL LOG, ROUND-TRIP BUDGET
// ==========================================
//
// These exercise the dev-only /api/test-support endpoint and pin down the
// observable shape of a PR check (GitHub call sequence, DB statement count) so
// performance work on the webhook handler has a baseline to move.

// org lookup + bypass list + signature join + audit insert. Deliveries that
// carry an x-github-delivery id add one dedup insert on top (tests send none).
const PR_CHECK_DB_STATEMENT_BUDGET = 4

function methodSequence(state: Awaited<ReturnType<typeof getTestServerState>>) {
  return state.github.calls.map((call) => call.method)
}

test("Test support: reset clears server-side mock GitHub state and query counters", async (baseUrl) => {
  await resetDb(baseUrl)
  await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "external-contributor",
      prAuthorId: 1006,
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 501,
    })
  )

  const before = await getTestServerState(baseUrl)
  assert(before.github.calls.length > 0, "call log populated by webhook")
  assert(before.github.checkRuns.length > 0, "check run recorded server-side")
  assert(before.github.comments.length > 0, "comment recorded server-side")
  assert(before.db.count > 0, "db statements counted")

  await resetTestServerState(baseUrl)

  const after = await getTestServerState(baseUrl)
  assertEqual(after.github.calls.length, 0, "call log cleared")
  assertEqual(after.github.checkRuns.length, 0, "check runs cleared")
  assertEqual(after.github.comments.length, 0, "comments cleared")
  assertEqual(after.db.count, 0, "db counter cleared")
  assertEqual(after.github.config.latencyMs, 0, "latency reset to default")
})

test("Webhook: unsigned external contributor -> in-progress check first, then finalized", async (baseUrl) => {
  await resetDb(baseUrl)
  const { res, data } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "external-contributor",
      prAuthorId: 1006,
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 502,
    })
  )
  assertEqual(res.status, 200, "webhook accepted")
  assertEqual(data.check.status, "failure", "unsigned contributor fails the check")

  const state = await getTestServerState(baseUrl)
  const sequence = methodSequence(state)
  const rendered = sequence.join(" -> ")

  assertEqual(
    sequence.filter((method) => method === "createCheckRun").length,
    1,
    `exactly one createCheckRun (${rendered})`
  )
  assertEqual(
    sequence.filter((method) => method === "updateCheckRun").length,
    1,
    `exactly one updateCheckRun (${rendered})`
  )

  const createCall = state.github.calls.find((call) => call.method === "createCheckRun")
  const createArgs = createCall?.args[0] as { status?: string } | undefined
  assertEqual(createArgs?.status, "in_progress", "check run is created as in_progress")

  const createIndex = sequence.indexOf("createCheckRun")
  const membershipIndex = sequence.indexOf("checkOrgMembership")
  const updateIndex = sequence.indexOf("updateCheckRun")
  const findCommentIndex = sequence.indexOf("findBotComment")
  const createCommentIndex = sequence.indexOf("createComment")
  assert(
    createIndex < membershipIndex,
    `in-progress check posted before membership lookup (${rendered})`
  )
  assert(membershipIndex < updateIndex, `membership before finalize (${rendered})`)
  assert(updateIndex < findCommentIndex, `finalize before comment lookup (${rendered})`)
  assert(
    findCommentIndex < createCommentIndex,
    `comment lookup before comment create (${rendered})`
  )

  const runs = state.github.checkRuns as Array<{ status: string; conclusion: string | null }>
  assertEqual(runs.length, 1, "a single check run exists on the PR")
  assertEqual(runs[0].status, "completed", "check run finalized")
  assertEqual(runs[0].conclusion, "failure", "check run conclusion")

  for (const call of state.github.calls) {
    assertEqual(call.error, null, `no GitHub call failed (${call.method})`)
  }

  console.log(
    `[perf] PR check (unsigned external): github calls=${sequence.length} [${rendered}] db statements=${state.db.count}`
  )
})

test("Webhook: with installation id in payload, the in-progress check precedes any DB work", async (baseUrl) => {
  await resetDb(baseUrl)
  await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "external-contributor",
      prAuthorId: 1006,
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 506,
      installationId: 10001,
    })
  )

  const state = await getTestServerState(baseUrl)
  const createCall = state.github.calls.find((call) => call.method === "createCheckRun")
  assert(createCall !== undefined, "in-progress check run created")
  assert(state.db.queries.length > 0, "db statements recorded")
  assert(
    createCall !== undefined && createCall.at <= state.db.queries[0].at,
    `check run created (${createCall?.at}) no later than first db statement (${state.db.queries[0].at})`
  )
})

test("Webhook: DB statements for a PR check stay within budget", async (baseUrl) => {
  await resetDb(baseUrl)
  await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "external-contributor",
      prAuthorId: 1006,
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 503,
    })
  )

  const state = await getTestServerState(baseUrl)
  const summary = state.db.queries
    .map((query) => query.sql.replace(/\s+/g, " ").slice(0, 60))
    .join("\n    ")
  assert(
    state.db.count <= PR_CHECK_DB_STATEMENT_BUDGET,
    `PR check issued ${state.db.count} DB statements (budget ${PR_CHECK_DB_STATEMENT_BUDGET}):\n    ${summary}`
  )
})

test("Webhook: a GitHub error mid-check still yields a completed, failed check run", async (baseUrl) => {
  await resetDb(baseUrl)
  await configureTestServerGitHub(baseUrl, {
    failures: { checkOrgMembership: { status: 403, message: "Injected 403", times: 1 } },
  })

  const payload = {
    action: "opened",
    prAuthor: "external-contributor",
    prAuthorId: 1006,
    orgSlug: "fiveonefour",
    repoName: "sdk",
    prNumber: 504,
  }

  const first = await sendWebhook(baseUrl, "pull_request", makePrPayload(payload))
  assertEqual(first.res.status, 500, "handler reports the failure")
  assert(typeof first.data.error === "string", "error body is JSON with a message")

  const state = await getTestServerState(baseUrl)
  const failedCall = state.github.calls.find((call) => call.method === "checkOrgMembership")
  assertEqual(failedCall?.error, "Injected 403", "injected failure recorded on the call")
  assertEqual(
    Object.keys(state.github.config.failures).length,
    0,
    "one-shot failure cleared after use"
  )

  const runs = state.github.checkRuns as Array<{
    status: string
    conclusion: string | null
    output: { title: string }
  }>
  assertEqual(runs.length, 1, "the in-progress check run was finalized, not abandoned")
  assertEqual(runs[0].status, "completed", "check run completed")
  assertEqual(runs[0].conclusion, "failure", "check run failed visibly")
  assertEqual(runs[0].output.title, "CLA: Check could not complete", "explains the failure")

  const second = await sendWebhook(baseUrl, "pull_request", makePrPayload(payload))
  assertEqual(second.res.status, 200, "next delivery succeeds once GitHub recovers")
  const after = await getTestServerState(baseUrl)
  const membershipCalls = after.github.calls.filter((call) => call.method === "checkOrgMembership")
  assertEqual(membershipCalls.length, 2, "two membership calls across both deliveries")
  assertEqual(membershipCalls[1].error, null, "second membership call succeeded")
})

test("Webhook: a transient updateCheckRun failure is retried on the same run", async (baseUrl) => {
  await resetDb(baseUrl)
  await configureTestServerGitHub(baseUrl, {
    failures: { updateCheckRun: { status: 502, message: "Injected 502", times: 1 } },
  })

  const { res } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "orgadmin",
      prAuthorId: 1001,
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 507,
    })
  )
  assertEqual(res.status, 200, "webhook succeeds after the retry")

  const state = await getTestServerState(baseUrl)
  const sequence = methodSequence(state)
  assertEqual(
    sequence.filter((m) => m === "createCheckRun").length,
    1,
    `no duplicate check run is created (${sequence.join(" -> ")})`
  )
  assertEqual(
    sequence.filter((m) => m === "updateCheckRun").length,
    2,
    `update retried once (${sequence.join(" -> ")})`
  )
  const runs = state.github.checkRuns as Array<{ status: string; conclusion: string | null }>
  assertEqual(runs.length, 1, "exactly one run on the PR")
  assertEqual(runs[0].status, "completed", "the original run was completed")
  assertEqual(runs[0].conclusion, "success", "org member passes")
})

test("Webhook: when updates keep failing, a completed run supersedes the stuck one", async (baseUrl) => {
  await resetDb(baseUrl)
  await configureTestServerGitHub(baseUrl, {
    failures: { updateCheckRun: { status: 502, message: "Injected 502", times: 2 } },
  })

  const { res } = await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "orgadmin",
      prAuthorId: 1001,
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 508,
    })
  )
  assertEqual(res.status, 200, "webhook still succeeds")

  const state = await getTestServerState(baseUrl)
  const sequence = methodSequence(state)
  assertEqual(
    sequence.filter((m) => m === "updateCheckRun").length,
    2,
    `two update attempts before giving up (${sequence.join(" -> ")})`
  )
  assertEqual(
    sequence.filter((m) => m === "createCheckRun").length,
    2,
    `a superseding completed run is created (${sequence.join(" -> ")})`
  )
  const runs = state.github.checkRuns as Array<{ status: string; conclusion: string | null }>
  const newest = runs[runs.length - 1]
  assertEqual(newest.status, "completed", "newest run (authoritative for the suite) is completed")
  assertEqual(newest.conclusion, "success", "newest run carries the real conclusion")
})

test("Mock GitHub: injected latency is applied to every call", async (baseUrl) => {
  await resetDb(baseUrl)
  await configureTestServerGitHub(baseUrl, { latencyMs: 120 })

  const started = Date.now()
  await sendWebhook(
    baseUrl,
    "pull_request",
    makePrPayload({
      action: "opened",
      prAuthor: "external-contributor",
      prAuthorId: 1006,
      orgSlug: "fiveonefour",
      repoName: "sdk",
      prNumber: 505,
    })
  )
  const elapsed = Date.now() - started

  const state = await getTestServerState(baseUrl)
  assert(state.github.calls.length >= 2, "several GitHub calls made")
  for (const call of state.github.calls) {
    assert(call.durationMs >= 110, `${call.method} took ${call.durationMs}ms (latency applied)`)
  }
  assert(
    elapsed >= 110 * state.github.calls.length,
    `serial GitHub calls add up (${elapsed}ms for ${state.github.calls.length} calls)`
  )
})

// ============================================================================
// 16. CLA ASSISTANT MIGRATION WORKFLOW TESTS
// ============================================================================

const MIG_GIST_ID = "abc123def456"
const MIG_GIST_URL = `https://gist.github.com/fiveonefour/${MIG_GIST_ID}`
const MIG_REV_1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const MIG_REV_2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const MIG_REV_3_NEW = "cccccccccccccccccccccccccccccccccccccccc"
const MIG_REV_MISSING = "dddddddddddddddddddddddddddddddddddddddd"

async function stageMigrationFile(
  orgId: string,
  migrationId: string,
  name: string,
  content: string,
  kind: "initial" | "catch_up"
): Promise<MigrationFile> {
  const store = getMigrationFileStore()
  const pathname = `migrations/${orgId}/${migrationId}/${name}`
  const putResult = await store.put(pathname, content, { allowOverwrite: true })
  return {
    pathname: putResult.pathname,
    name,
    size: putResult.size,
    sha256: putResult.sha256,
    kind,
    uploadedAt: new Date().toISOString(),
  }
}

test("Migration workflows: analyze -> stored re-plan -> import -> PR webhook convergence", async (baseUrl) => {
  await resetDb(baseUrl)
  resetMockMigrationGitHub()
  const stagedPathnames: string[] = []

  try {
    // Pause org before migration (mirrors prepare step).
    await sql`UPDATE organizations SET is_active = false WHERE id = 'org_1'`
    const draft = await createDraftMigration({ orgId: "org_1", createdByUserId: "user_1" })
    assert(draft !== null, "draft migration created")

    const claV1 = "# CLA Assistant v1\n\nOlder agreement."
    const claV2 = "# CLA Assistant v2\n\nLatest agreement."
    const shaV1 = await sha256Hex(claV1)
    const shaV2 = await sha256Hex(claV2)

    seedMockMigrationGitHub({
      gists: [
        {
          gistId: MIG_GIST_ID,
          gistUrl: MIG_GIST_URL,
          revision: MIG_REV_1,
          fileName: "CLA.md",
          text: claV1,
          committedAt: "2024-01-01T00:00:00Z",
        },
        {
          gistId: MIG_GIST_ID,
          gistUrl: MIG_GIST_URL,
          revision: MIG_REV_2,
          fileName: "CLA.md",
          text: claV2,
          committedAt: "2024-06-01T00:00:00Z",
          isHead: true,
        },
      ],
      users: [
        {
          githubUserId: "5001",
          login: "migrated-current",
          name: "Migrated Current",
          avatarUrl: "https://avatars.githubusercontent.com/u/5001",
          createdAt: "2020-01-01T00:00:00Z",
        },
        {
          githubUserId: "5002",
          login: "migrated-outdated",
          name: "Migrated Outdated",
          avatarUrl: "https://avatars.githubusercontent.com/u/5002",
          createdAt: "2020-01-01T00:00:00Z",
        },
        {
          githubUserId: "5003",
          login: "recycled-user",
          name: "Recycled User",
          avatarUrl: "https://avatars.githubusercontent.com/u/5003",
          createdAt: "2025-01-01T00:00:00Z",
        },
        {
          githubUserId: "5004",
          login: "missing-rev-signer",
          name: "Missing Rev Signer",
          avatarUrl: "https://avatars.githubusercontent.com/u/5004",
          createdAt: "2020-01-01T00:00:00Z",
        },
      ],
    })

    const exportJson = JSON.stringify([
      {
        user_name: "migrated-current",
        repo_owner: "fiveonefour",
        repo_name: "sdk",
        gist_name: "CLA.md",
        gist_url: MIG_GIST_URL,
        gist_version: MIG_REV_2,
        signed_at: "2024-07-01T12:00:00Z",
        revoked_at: null,
        org_cla: true,
        company: "Acme",
      },
      {
        user_name: "migrated-outdated",
        repo_owner: "fiveonefour",
        repo_name: "sdk",
        gist_name: "CLA.md",
        gist_url: MIG_GIST_URL,
        gist_version: MIG_REV_1,
        signed_at: "2024-02-01T12:00:00Z",
        revoked_at: null,
        org_cla: true,
      },
      {
        user_name: "recycled-user",
        repo_owner: "fiveonefour",
        repo_name: "sdk",
        gist_name: "CLA.md",
        gist_url: MIG_GIST_URL,
        gist_version: MIG_REV_2,
        signed_at: "2024-07-02T12:00:00Z",
        revoked_at: null,
        org_cla: true,
      },
      {
        user_name: "ghost-not-found",
        repo_owner: "fiveonefour",
        repo_name: "sdk",
        gist_name: "CLA.md",
        gist_url: MIG_GIST_URL,
        gist_version: MIG_REV_2,
        signed_at: "2024-07-03T12:00:00Z",
        revoked_at: null,
        org_cla: true,
      },
      {
        user_name: "dependabot[bot]",
        repo_owner: "fiveonefour",
        repo_name: "sdk",
        gist_name: "CLA.md",
        gist_url: MIG_GIST_URL,
        gist_version: MIG_REV_2,
        signed_at: "2024-07-04T12:00:00Z",
        revoked_at: null,
        org_cla: true,
      },
      {
        user_name: "missing-rev-signer",
        repo_owner: "fiveonefour",
        repo_name: "sdk",
        gist_name: "CLA.md",
        gist_url: MIG_GIST_URL,
        gist_version: MIG_REV_MISSING,
        signed_at: "2024-07-05T12:00:00Z",
        revoked_at: null,
        org_cla: true,
      },
    ])

    const file = await stageMigrationFile("org_1", draft.id, "export.json", exportJson, "initial")
    stagedPathnames.push(file.pathname)

    const analyzing = await beginAnalysis("org_1", draft.id)
    assert(analyzing !== null, "beginAnalysis moved to analyzing")

    const analyzeResult = await runMigrationAnalyzeWorkflow({
      orgId: "org_1",
      migrationId: draft.id,
      generation: analyzing.analysisGeneration,
      files: [file],
      selection: { excludedSha256s: [], currentChoice: "latest_migrated" },
    })
    assertEqual(analyzeResult.status, "awaiting_review", "analyze reaches awaiting_review")

    const afterAnalyze = await getMigrationForOrg("org_1", draft.id)
    assertEqual(afterAnalyze?.status, "awaiting_review", "migration row is awaiting_review")
    assert(Boolean(afterAnalyze?.expiresAt), "expiresAt stamped ~14 days out")

    const storedVersions = await listMigrationVersions(draft.id)
    assertEqual(storedVersions.length, 3, "2 fetched versions + 1 missing revision stored")
    assertEqual(
      storedVersions.filter((v) => v.status === "missing").length,
      1,
      "missing revision stored"
    )
    const storedPeople = await listAllMigrationPeople(draft.id)
    assertEqual(storedPeople.length, 6, "all 6 people stored for review")
    assertEqual(
      storedPeople.find((p) => p.usernameInFile === "ghost-not-found")?.githubUserId,
      null,
      "not-found user stored with null githubUserId"
    )

    // Prove synchronous re-plan works with ZERO GitHub calls after clearing mock GitHub.
    resetMockMigrationGitHub()
    const parsed = parseClaAssistantExport("export.json", exportJson)
    if (!parsed.ok) throw new Error(parsed.error)
    const rebuiltPlan = planMigration(
      buildPlanInputFromStored({
        rows: parsed.rows,
        versions: storedVersions,
        people: storedPeople,
        existingSigners: await getExistingSignersForOrg("org_1"),
        existingUserIdsByLogin: await getUserGithubIdsByLogin(
          parsed.rows.map((row) => row.userName)
        ),
        orgSlug: "fiveonefour",
        orgCurrentSha256: null,
        selection: { excludedSha256s: [shaV2], currentChoice: "latest_migrated" },
      })
    )
    assertEqual(
      rebuiltPlan.newCurrentSha256,
      shaV1,
      "re-plan without GitHub promotes v1 when v2 unticked"
    )
    assertEqual(
      rebuiltPlan.people.find((p) => p.usernameInFile === "migrated-outdated")?.result,
      "current",
      "re-plan updates person status synchronously"
    )

    // Transition to importing and run import workflow.
    const importing = await transitionMigration({
      orgId: "org_1",
      migrationId: draft.id,
      from: ["awaiting_review"],
      to: "importing",
    })
    assert(importing !== null, "transitioned to importing")

    const importResult = await runMigrationImportWorkflow({
      orgId: "org_1",
      migrationId: draft.id,
    })
    assertEqual(importResult.status, "imported", "import workflow completed")
    if (importResult.status === "imported") {
      assertEqual(importResult.insertedSignatures, 2, "2 eligible signatures inserted")
      assertEqual(importResult.archiveCount, 2, "2 archives inserted")
      assertEqual(importResult.postImportClaSha256, shaV2, "postImportClaSha256 set to v2")
    }

    const afterImport = await getMigrationForOrg("org_1", draft.id)
    assertEqual(afterImport?.status, "imported", "migration status is imported")
    assertEqual(afterImport?.postImportClaSha256, shaV2, "postImportClaSha256 persisted")
    assert(afterImport?.importedAt !== null, "importedAt persisted")

    const migratedSigs = await sql`
      SELECT github_username, cla_sha256, source, migration_id, session_jti, consent_text_version, source_metadata
      FROM cla_signatures
      WHERE migration_id = ${draft.id}
      ORDER BY github_username ASC
    `
    assertEqual(migratedSigs.length, 2, "2 migrated signatures in DB")
    assertEqual(migratedSigs[0].github_username, "migrated-current", "current signer row exists")
    assertEqual(migratedSigs[0].source, "migrated", "source is migrated")
    assertEqual(migratedSigs[0].session_jti, null, "migrated session_jti is null")
    assertEqual(migratedSigs[0].consent_text_version, null, "migrated consent_text_version is null")
    assertEqual(
      (migratedSigs[0].source_metadata as { customFields?: { company?: string } })?.customFields
        ?.company,
      "Acme",
      "sourceMetadata preserves customFields"
    )

    const auditTypes = (
      await sql`SELECT event_type FROM audit_events WHERE org_id = 'org_1' ORDER BY created_at ASC`
    ).map((row) => String(row.event_type))
    assert(auditTypes.includes("migration.analyzed"), "migration.analyzed audited")
    assert(
      auditTypes.includes("organization.cla_changed_by_migration"),
      "organization.cla_changed_by_migration audited"
    )
    assert(auditTypes.includes("migration.imported"), "migration.imported audited")

    // Re-activate org and verify real PR webhook checks respect migrated signatures.
    await sql`UPDATE organizations SET is_active = true WHERE id = 'org_1'`
    const currentWebhook = await sendWebhook(
      baseUrl,
      "pull_request",
      makePrPayload({
        action: "opened",
        prAuthor: "migrated-current",
        prAuthorId: 5001,
        orgSlug: "fiveonefour",
        repoName: "sdk",
        prNumber: 901,
      })
    )
    assertEqual(currentWebhook.res.status, 200, "current migrated signer webhook 200")
    assertEqual(currentWebhook.data.signed, true, "migrated current signer passes PR check")

    const outdatedWebhook = await sendWebhook(
      baseUrl,
      "pull_request",
      makePrPayload({
        action: "opened",
        prAuthor: "migrated-outdated",
        prAuthorId: 5002,
        orgSlug: "fiveonefour",
        repoName: "sdk",
        prNumber: 902,
      })
    )
    assertEqual(outdatedWebhook.res.status, 200, "outdated migrated signer webhook 200")
    assertEqual(outdatedWebhook.data.signed, false, "outdated migrated signer fails PR check")
    assertEqual(
      outdatedWebhook.data.needsResign,
      true,
      "outdated migrated signer prompted to re-sign"
    )
  } finally {
    const store = getMigrationFileStore()
    for (const pathname of stagedPathnames) {
      await store.delete(pathname).catch(() => undefined)
    }
    resetMockMigrationGitHub()
  }
})

test("Migration workflows: stale analyze generation ignored and analyze failure guarded by generation", async (baseUrl) => {
  await resetDb(baseUrl)
  resetMockMigrationGitHub()
  const stagedPathnames: string[] = []

  try {
    const draft = await createDraftMigration({ orgId: "org_1", createdByUserId: "user_1" })
    assert(draft !== null, "draft created")

    const badFile = await stageMigrationFile(
      "org_1",
      draft.id,
      "bad.json",
      "{not valid json",
      "initial"
    )
    stagedPathnames.push(badFile.pathname)

    const gen1 = await beginAnalysis("org_1", draft.id)
    assert(gen1 !== null && gen1.analysisGeneration === 1, "gen 1 started")

    // Move back to awaiting_review and start gen 2 so gen 1 is stale.
    await transitionMigration({
      orgId: "org_1",
      migrationId: draft.id,
      from: ["analyzing"],
      to: "awaiting_review",
    })
    const gen2 = await beginAnalysis("org_1", draft.id)
    assert(gen2 !== null && gen2.analysisGeneration === 2, "gen 2 started")

    // Stale gen 1 run must return stale and NOT touch gen 2.
    const staleResult = await runMigrationAnalyzeWorkflow({
      orgId: "org_1",
      migrationId: draft.id,
      generation: 1,
      files: [badFile],
      selection: { excludedSha256s: [], currentChoice: "latest_migrated" },
    })
    assertEqual(staleResult.status, "stale", "stale gen 1 returned stale")
    assertEqual(
      (await getMigrationForOrg("org_1", draft.id))?.status,
      "analyzing",
      "gen 2 still analyzing"
    )

    // Failing gen 2 transitions analyzing -> draft with error and audits migration.analyze_failed.
    const failResult = await runMigrationAnalyzeWorkflow({
      orgId: "org_1",
      migrationId: draft.id,
      generation: 2,
      files: [badFile],
      selection: { excludedSha256s: [], currentChoice: "latest_migrated" },
    })
    assertEqual(failResult.status, "failed", "bad file causes analyze failure")
    const afterFail = await getMigrationForOrg("org_1", draft.id)
    assertEqual(afterFail?.status, "draft", "failed analyze returns to draft for retry")
    assert(
      typeof afterFail?.error === "string" && afterFail.error.includes("bad.json"),
      "error names bad file"
    )
    const auditEvents = await sql`
      SELECT event_type FROM audit_events WHERE org_id = 'org_1' AND event_type = 'migration.analyze_failed'
    `
    assertEqual(auditEvents.length, 1, "migration.analyze_failed audited")
  } finally {
    const store = getMigrationFileStore()
    for (const pathname of stagedPathnames) {
      await store.delete(pathname).catch(() => undefined)
    }
    resetMockMigrationGitHub()
  }
})

test("Migration workflows: import_failed retry is idempotent and undo from import_failed restores CLA", async (baseUrl) => {
  await resetDb(baseUrl)
  resetMockMigrationGitHub()
  const stagedPathnames: string[] = []

  try {
    await sql`UPDATE organizations SET is_active = false WHERE id = 'org_1'`
    const beforeOrg = (await sql`SELECT cla_text_sha256 FROM organizations WHERE id = 'org_1'`)[0]
    const originalSha = String(beforeOrg.cla_text_sha256)

    const draft = await createDraftMigration({ orgId: "org_1", createdByUserId: "user_1" })
    assert(draft !== null, "draft created")

    const claV2 = "# Migrated Retry CLA"
    seedMockMigrationGitHub({
      gists: [
        {
          gistId: MIG_GIST_ID,
          gistUrl: MIG_GIST_URL,
          revision: MIG_REV_2,
          fileName: "CLA.md",
          text: claV2,
          committedAt: "2024-06-01T00:00:00Z",
          isHead: true,
        },
      ],
      users: [
        {
          githubUserId: "5101",
          login: "retry-signer",
          name: "Retry Signer",
          avatarUrl: "https://avatars.githubusercontent.com/u/5101",
          createdAt: "2020-01-01T00:00:00Z",
        },
      ],
    })

    const exportJson = JSON.stringify([
      {
        user_name: "retry-signer",
        repo_owner: "fiveonefour",
        repo_name: "sdk",
        gist_name: "CLA.md",
        gist_url: MIG_GIST_URL,
        gist_version: MIG_REV_2,
        signed_at: "2024-07-01T12:00:00Z",
        revoked_at: null,
        org_cla: true,
      },
    ])
    const file = await stageMigrationFile("org_1", draft.id, "retry.json", exportJson, "initial")
    stagedPathnames.push(file.pathname)

    const analyzing = await beginAnalysis("org_1", draft.id)
    assert(analyzing !== null, "beginAnalysis ok")
    const analyzed = await runMigrationAnalyzeWorkflow({
      orgId: "org_1",
      migrationId: draft.id,
      generation: analyzing.analysisGeneration,
      files: [file],
      selection: { excludedSha256s: [], currentChoice: "latest_migrated" },
    })
    assertEqual(analyzed.status, "awaiting_review", "analyzed ok")

    await transitionMigration({
      orgId: "org_1",
      migrationId: draft.id,
      from: ["awaiting_review"],
      to: "importing",
    })
    const firstImport = await runMigrationImportWorkflow({ orgId: "org_1", migrationId: draft.id })
    assertEqual(firstImport.status, "imported", "initial import ok")

    // Simulate a retry from import_failed -> importing (idempotency check).
    await transitionMigration({
      orgId: "org_1",
      migrationId: draft.id,
      from: ["imported"],
      to: "import_failed",
      patch: { error: "Simulated partial failure" },
    })
    await transitionMigration({
      orgId: "org_1",
      migrationId: draft.id,
      from: ["import_failed"],
      to: "importing",
    })
    const retryImport = await runMigrationImportWorkflow({ orgId: "org_1", migrationId: draft.id })
    assertEqual(retryImport.status, "imported", "retry import succeeded idempotently")
    if (retryImport.status === "imported") {
      assertEqual(retryImport.insertedSignatures, 0, "no duplicate signatures inserted on retry")
    }

    // Undo from import_failed rolls back signatures, unshared archive, and restores original CLA.
    await transitionMigration({
      orgId: "org_1",
      migrationId: draft.id,
      from: ["imported"],
      to: "import_failed",
      patch: { error: "Simulated failure before undo" },
    })
    const undone = await undoMigration({ orgId: "org_1", migrationId: draft.id })
    assertEqual(undone, true, "undo from import_failed succeeded")
    assertEqual(
      (await getMigrationForOrg("org_1", draft.id))?.status,
      "undone",
      "migration status is undone"
    )
    const afterOrg = (await sql`SELECT cla_text_sha256 FROM organizations WHERE id = 'org_1'`)[0]
    assertEqual(String(afterOrg.cla_text_sha256), originalSha, "original CLA restored on undo")
    const remainingMigratedSigs =
      await sql`SELECT id FROM cla_signatures WHERE migration_id = ${draft.id}`
    assertEqual(remainingMigratedSigs.length, 0, "migrated signatures deleted on undo")
  } finally {
    const store = getMigrationFileStore()
    for (const pathname of stagedPathnames) {
      await store.delete(pathname).catch(() => undefined)
    }
    resetMockMigrationGitHub()
  }
})

test("Migration workflows: catch-up handles unacknowledged missing, new archive without changing current CLA, active recheck, and failure recovery", async (baseUrl) => {
  await resetDb(baseUrl)
  resetMockMigrationGitHub()
  mockStartWorkflow.mockClear()
  const stagedPathnames: string[] = []

  try {
    await sql`UPDATE organizations SET is_active = false WHERE id = 'org_1'`
    const draft = await createDraftMigration({ orgId: "org_1", createdByUserId: "user_1" })
    assert(draft !== null, "draft created")

    const claV2 = "# CLA v2 (Current after initial import)"
    const claV3New = "# CLA v3 (New revision during catch-up)"
    const shaV2 = await sha256Hex(claV2)
    const shaV3New = await sha256Hex(claV3New)

    seedMockMigrationGitHub({
      gists: [
        {
          gistId: MIG_GIST_ID,
          gistUrl: MIG_GIST_URL,
          revision: MIG_REV_2,
          fileName: "CLA.md",
          text: claV2,
          committedAt: "2024-06-01T00:00:00Z",
          isHead: true,
        },
      ],
      users: [
        {
          githubUserId: "5201",
          login: "initial-signer",
          name: "Initial Signer",
          avatarUrl: "https://avatars.githubusercontent.com/u/5201",
          createdAt: "2020-01-01T00:00:00Z",
        },
        {
          githubUserId: "5202",
          login: "catchup-current-signer",
          name: "Catchup Current",
          avatarUrl: "https://avatars.githubusercontent.com/u/5202",
          createdAt: "2020-01-01T00:00:00Z",
        },
        {
          githubUserId: "5203",
          login: "catchup-newver-signer",
          name: "Catchup NewVer",
          avatarUrl: "https://avatars.githubusercontent.com/u/5203",
          createdAt: "2020-01-01T00:00:00Z",
        },
        {
          githubUserId: "5204",
          login: "catchup-missing-signer",
          name: "Catchup Missing",
          avatarUrl: "https://avatars.githubusercontent.com/u/5204",
          createdAt: "2020-01-01T00:00:00Z",
        },
      ],
    })

    const initialFile = await stageMigrationFile(
      "org_1",
      draft.id,
      "initial.json",
      JSON.stringify([
        {
          user_name: "initial-signer",
          repo_owner: "fiveonefour",
          repo_name: "sdk",
          gist_name: "CLA.md",
          gist_url: MIG_GIST_URL,
          gist_version: MIG_REV_2,
          signed_at: "2024-07-01T12:00:00Z",
          revoked_at: null,
          org_cla: true,
        },
      ]),
      "initial"
    )
    stagedPathnames.push(initialFile.pathname)

    const analyzing = await beginAnalysis("org_1", draft.id)
    assert(analyzing !== null, "beginAnalysis ok")
    await runMigrationAnalyzeWorkflow({
      orgId: "org_1",
      migrationId: draft.id,
      generation: analyzing.analysisGeneration,
      files: [initialFile],
      selection: { excludedSha256s: [], currentChoice: "latest_migrated" },
    })
    await transitionMigration({
      orgId: "org_1",
      migrationId: draft.id,
      from: ["awaiting_review"],
      to: "importing",
    })
    const imported = await runMigrationImportWorkflow({ orgId: "org_1", migrationId: draft.id })
    assertEqual(imported.status, "imported", "initial import completed")

    // Seed a new revision (v3) on the gist for catch-up; also include a missing revision.
    seedMockMigrationGitHub({
      gists: [
        {
          gistId: MIG_GIST_ID,
          gistUrl: MIG_GIST_URL,
          revision: MIG_REV_3_NEW,
          fileName: "CLA.md",
          text: claV3New,
          committedAt: "2024-08-01T00:00:00Z",
          isHead: true,
        },
      ],
    })

    const catchUpFile = await stageMigrationFile(
      "org_1",
      draft.id,
      "catchup.json",
      JSON.stringify([
        {
          user_name: "catchup-current-signer",
          repo_owner: "fiveonefour",
          repo_name: "sdk",
          gist_name: "CLA.md",
          gist_url: MIG_GIST_URL,
          gist_version: MIG_REV_2,
          signed_at: "2024-08-02T12:00:00Z",
          revoked_at: null,
          org_cla: true,
        },
        {
          user_name: "catchup-current-signer",
          repo_owner: "fiveonefour",
          repo_name: "sdk",
          gist_name: "CLA.md",
          gist_url: MIG_GIST_URL,
          gist_version: MIG_REV_3_NEW,
          signed_at: "2024-08-02T13:00:00Z",
          revoked_at: null,
          org_cla: true,
        },
        {
          user_name: "catchup-newver-signer",
          repo_owner: "fiveonefour",
          repo_name: "sdk",
          gist_name: "CLA.md",
          gist_url: MIG_GIST_URL,
          gist_version: MIG_REV_3_NEW,
          signed_at: "2024-08-03T12:00:00Z",
          revoked_at: null,
          org_cla: true,
        },
        {
          user_name: "catchup-missing-signer",
          repo_owner: "fiveonefour",
          repo_name: "sdk",
          gist_name: "CLA.md",
          gist_url: MIG_GIST_URL,
          gist_version: MIG_REV_MISSING,
          signed_at: "2024-08-04T12:00:00Z",
          revoked_at: null,
          org_cla: true,
        },
      ]),
      "catch_up"
    )
    stagedPathnames.push(catchUpFile.pathname)

    // Pass 1: unacknowledged missing version -> imports nothing, returns to imported.
    await transitionMigration({
      orgId: "org_1",
      migrationId: draft.id,
      from: ["imported"],
      to: "catching_up",
    })
    const unack = await runMigrationCatchUpWorkflow({
      orgId: "org_1",
      migrationId: draft.id,
      files: [catchUpFile],
      acknowledgedMissingVersions: false,
    })
    assertEqual(unack.status, "needs_acknowledgment", "unacknowledged catch-up requests ack")
    if (unack.status === "needs_acknowledgment") {
      assertEqual(
        unack.summary.status,
        "needs_acknowledgment",
        "catch-up summary status is explicit needs_acknowledgment"
      )
      assert(
        unack.summary.missingVersions.some((version) => version.revision === MIG_REV_MISSING),
        "unack summary lists MIG_REV_MISSING"
      )
      assert(
        unack.summary.skippedDueToMissingVersion.includes("catchup-missing-signer"),
        "unack summary lists catchup-missing-signer"
      )
    }
    const migrationAfterUnack = await getMigrationForOrg("org_1", draft.id)
    assertEqual(migrationAfterUnack?.status, "imported", "returns to imported while awaiting ack")
    assertEqual(
      (migrationAfterUnack?.catchUpSummary as { status?: string } | null)?.status,
      "needs_acknowledgment",
      "persisted catchUpSummary marks needs_acknowledgment"
    )
    const sigCountAfterUnack =
      await sql`SELECT id FROM cla_signatures WHERE migration_id = ${draft.id}`
    assertEqual(sigCountAfterUnack.length, 1, "unacknowledged catch-up imported 0 new signatures")

    // Pass 2: move to catching_up, activate org during catching_up, and re-run with acknowledgment.
    await transitionMigration({
      orgId: "org_1",
      migrationId: draft.id,
      from: ["imported"],
      to: "catching_up",
    })
    await sql`UPDATE organizations SET is_active = true WHERE id = 'org_1'`
    const acked = await runMigrationCatchUpWorkflow({
      orgId: "org_1",
      migrationId: draft.id,
      files: [catchUpFile],
      acknowledgedMissingVersions: true,
      appBaseUrl: baseUrl,
    })
    assertEqual(acked.status, "completed", "acknowledged catch-up completed")
    if (acked.status === "completed") {
      assertEqual(acked.summary.status, "completed", "catch-up summary status is completed")
      assertEqual(acked.summary.importedSignatures, 3, "3 new signatures imported")
      assertEqual(acked.summary.newVersions.length, 1, "1 new version archived in summary")
      assertEqual(acked.summary.newVersions[0].sha256, shaV3New, "new version sha recorded")
      assertEqual(
        acked.summary.newVersions[0].signers.join(","),
        "catchup-newver-signer",
        "new version lists only must-sign-again signers (excludes already-current signers)"
      )
      assertEqual(acked.summary.recheckRunId, "wrun_mock_recheck", "recheck started for active org")
    }
    assertEqual(
      (await getMigrationForOrg("org_1", draft.id))?.activationRecheckRunId,
      "wrun_mock_recheck",
      "activation_recheck_run_id recorded on migration when activated during catching_up"
    )
    const caughtUpAudit = (
      await sql`SELECT payload FROM audit_events WHERE org_id = 'org_1' AND event_type = 'migration.caught_up' ORDER BY created_at DESC LIMIT 1`
    )[0]
    assertEqual(
      (caughtUpAudit?.payload as { recheckRunId?: string } | undefined)?.recheckRunId,
      "wrun_mock_recheck",
      "migration.caught_up audit records recheckRunId"
    )

    assertEqual(mockStartWorkflow.mock.calls.length, 1, "start(runClaRecheckWorkflow) called once")
    assertEqual(
      mockStartWorkflow.mock.calls[0][0],
      runClaRecheckWorkflow,
      "started runClaRecheckWorkflow"
    )

    // Current CLA must remain v2 (catch-up archives v3 without changing current CLA).
    const orgRow = (await sql`SELECT cla_text_sha256 FROM organizations WHERE id = 'org_1'`)[0]
    assertEqual(String(orgRow.cla_text_sha256), shaV2, "catch-up did not change current CLA")
    const v3Archive =
      await sql`SELECT id FROM cla_archives WHERE org_id = 'org_1' AND sha256 = ${shaV3New}`
    assertEqual(v3Archive.length, 1, "new gist revision stored as archive")

    // Pass 3: catch-up failure returns to imported with catchUpError + audit event.
    seedMockMigrationGitHub({
      failures: {
        getGistHead: { status: 503, message: "GitHub 503 during catch-up", times: 1 },
      },
    })
    await transitionMigration({
      orgId: "org_1",
      migrationId: draft.id,
      from: ["imported"],
      to: "catching_up",
    })
    const failedCatchUp = await runMigrationCatchUpWorkflow({
      orgId: "org_1",
      migrationId: draft.id,
      files: [catchUpFile],
      acknowledgedMissingVersions: true,
    })
    assertEqual(failedCatchUp.status, "failed", "catch-up reports failure")
    const afterCatchUpFail = await getMigrationForOrg("org_1", draft.id)
    assertEqual(afterCatchUpFail?.status, "imported", "failed catch-up returns to imported")
    assertEqual(
      afterCatchUpFail?.catchUpError,
      "GitHub 503 during catch-up",
      "catchUpError persisted"
    )
    const catchUpFailAudits = await sql`
      SELECT event_type FROM audit_events WHERE org_id = 'org_1' AND event_type = 'migration.catch_up_failed'
    `
    assertEqual(catchUpFailAudits.length, 1, "migration.catch_up_failed audited")
  } finally {
    const store = getMigrationFileStore()
    for (const pathname of stagedPathnames) {
      await store.delete(pathname).catch(() => undefined)
    }
    resetMockMigrationGitHub()
  }
})

// ==========================================
// 17. MIGRATION API (routes, access, files)
// ==========================================

const MIGRATION_FIXTURE_JSON = JSON.stringify([
  {
    user_name: "alice-chen",
    repo_owner: "fiveonefour",
    repo_name: "sdk",
    gist_name: "cla.md",
    gist_url: "https://gist.github.com/fiveonefour/0a1b2c3d4e5f60718293a4b5c6d7e8f9",
    gist_version: "1111111111111111111111111111111111111111",
    signed_at: "2024-03-04T10:00:00.000Z",
    revoked_at: "",
    org_cla: true,
  },
])

async function migrationAuditCount() {
  const rows =
    await sql`SELECT count(*)::int AS n FROM audit_events WHERE event_type LIKE 'migration.%'`
  return Number(rows[0]?.n ?? 0)
}

async function createMigrationForTest(baseUrl: string, orgSlug = "fiveonefour") {
  const res = await fetch(`${baseUrl}/api/admin/orgs/${orgSlug}/migrations`, { method: "POST" })
  const data = await res.json()
  return { res, data, id: data.migration?.id as string }
}

async function uploadForTest(
  baseUrl: string,
  migrationId: string,
  body: string,
  options: { name?: string; kind?: "initial" | "catch_up"; orgSlug?: string } = {}
) {
  const name = encodeURIComponent(options.name ?? "signatures.json")
  const res = await fetch(
    `${baseUrl}/api/admin/orgs/${options.orgSlug ?? "fiveonefour"}/migrations/${migrationId}/upload?kind=${options.kind ?? "initial"}&name=${name}`,
    { method: "POST", body }
  )
  return { res, data: await res.json() }
}

test("Migration API: access is limited to the org's admin and failures are not audited", async (baseUrl) => {
  await resetDb(baseUrl)
  const before = await migrationAuditCount()

  const anonymous = await nativeFetch(`${baseUrl}/api/admin/orgs/fiveonefour/migrations`, {
    method: "POST",
  })
  assertEqual(anonymous.status, 401, "signed out is 401")

  await switchRole(baseUrl, "contributor")
  const contributor = await fetch(`${baseUrl}/api/admin/orgs/fiveonefour/migrations`, {
    method: "POST",
  })
  assertEqual(contributor.status, 403, "non-admin is 403")

  await switchRole(baseUrl, "admin")
  const unknown = await fetch(`${baseUrl}/api/admin/orgs/no-such-org/migrations`)
  assertEqual(unknown.status, 404, "unknown org is 404")

  assertEqual(await migrationAuditCount(), before, "no migration audit events for refused requests")
})

test("Migration API: one active migration per org, started once", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "admin")

  const first = await createMigrationForTest(baseUrl)
  assertEqual(first.res.status, 201, "first create is 201")
  assertEqual(first.data.migration.status, "draft", "starts as draft")

  const second = await createMigrationForTest(baseUrl)
  assertEqual(second.res.status, 200, "second create returns the existing migration")
  assertEqual(second.id, first.id, "same migration")

  const overview = await fetch(`${baseUrl}/api/admin/orgs/fiveonefour/migrations`).then((r) =>
    r.json()
  )
  assertEqual(overview.migration.id, first.id, "overview shows it")
  assertEqual(overview.uploadMode, "local", "tests use the local file store")
  assert(!("analyzeRunId" in overview.migration), "run ids stay server-side")

  const started =
    await sql`SELECT count(*)::int AS n FROM audit_events WHERE event_type = 'migration.started'`
  assertEqual(Number(started[0]?.n), 1, "one migration.started event")
})

test("Migration API: uploads are parsed, recorded with a server checksum, and gated by status", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "admin")
  const { id } = await createMigrationForTest(baseUrl)

  const good = await uploadForTest(baseUrl, id, MIGRATION_FIXTURE_JSON)
  assertEqual(good.res.status, 200, "valid export accepted")
  assertEqual(good.data.file.rows, 1, "one signature row read")
  assertEqual(good.data.file.format, "json", "detected JSON")
  assertEqual(good.data.migration.files.length, 1, "file recorded")
  const [stored] = await sql`SELECT files FROM org_migrations WHERE id = ${id}`
  const files = stored?.files as { sha256: string; pathname: string }[]
  assertEqual(
    files[0]?.sha256,
    sha256Hex(MIGRATION_FIXTURE_JSON),
    "checksum computed by the server"
  )
  assert(
    files[0]?.pathname.startsWith(`migrations/org_1/${id}/`),
    "stored under the org and migration"
  )

  const bad = await uploadForTest(baseUrl, id, '[{"user_name":"x"}]', { name: "bad.json" })
  assertEqual(bad.res.status, 422, "unreadable export rejected")
  assert(String(bad.data.error).includes("bad.json"), "error names the file")

  const catchUpTooEarly = await uploadForTest(baseUrl, id, MIGRATION_FIXTURE_JSON, {
    kind: "catch_up",
  })
  assertEqual(catchUpTooEarly.res.status, 409, "catch-up files only after import")
})

test("Migration API: file registration can't point at another org or migration", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "admin")
  const { id } = await createMigrationForTest(baseUrl)
  const other = await createMigrationForTest(baseUrl, "moose-stack")

  for (const pathname of [
    `migrations/org_2/${other.id}/x.json`,
    `migrations/org_1/${id}/../${other.id}/x.json`,
    `migrations/org_1/${id}/nested/x.json`,
    "https://evil.example/x.json",
  ]) {
    const res = await fetch(`${baseUrl}/api/admin/orgs/fiveonefour/migrations/${id}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pathname, name: "x.json", kind: "initial" }),
    })
    assertEqual(res.status, 400, `rejected ${pathname}`)
  }

  const crossOrg = await fetch(
    `${baseUrl}/api/admin/orgs/fiveonefour/migrations/${other.id}/cancel`,
    { method: "POST" }
  )
  assertEqual(crossOrg.status, 409, "another org's migration id is not found in this org")
  const [row] = await sql`SELECT status FROM org_migrations WHERE id = ${other.id}`
  assertEqual(row?.status, "draft", "other org's migration untouched")
})

test("Migration API: cancel frees the org for a new migration and deletes staged files", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "admin")
  const { id } = await createMigrationForTest(baseUrl)
  await uploadForTest(baseUrl, id, MIGRATION_FIXTURE_JSON)

  const cancel = await fetch(`${baseUrl}/api/admin/orgs/fiveonefour/migrations/${id}/cancel`, {
    method: "POST",
  })
  assertEqual(cancel.status, 200, "cancelled")
  const [row] = await sql`SELECT status, files_deleted_at FROM org_migrations WHERE id = ${id}`
  assertEqual(row?.status, "cancelled", "status cancelled")
  assert(row?.files_deleted_at !== null, "staged files deleted")

  const next = await createMigrationForTest(baseUrl)
  assertEqual(next.res.status, 201, "a new migration can start")
  assert(next.id !== id, "it's a new one")
})

test("Migration API: an expired review is closed on the next read", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "admin")
  const { id } = await createMigrationForTest(baseUrl)
  await sql`UPDATE org_migrations SET status = 'awaiting_review', expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ${id}`

  const created = await createMigrationForTest(baseUrl)
  assertEqual(created.res.status, 201, "create expires the stale review first")
  const [row] = await sql`SELECT status FROM org_migrations WHERE id = ${id}`
  assertEqual(row?.status, "expired", "old one expired")
  const expiredEvents =
    await sql`SELECT count(*)::int AS n FROM audit_events WHERE event_type = 'migration.expired'`
  assertEqual(Number(expiredEvents[0]?.n), 1, "expiry audited")
})

test("Migration API: actions outside their status are refused", async (baseUrl) => {
  await resetDb(baseUrl)
  await switchRole(baseUrl, "admin")
  const { id } = await createMigrationForTest(baseUrl)
  const base = `${baseUrl}/api/admin/orgs/fiveonefour/migrations/${id}`
  const post = (action: string, body?: unknown) =>
    fetch(`${base}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    })

  assertEqual((await post("analyze")).status, 400, "analyze needs a file")
  assertEqual((await post("confirm")).status, 409, "confirm needs a reviewed analysis")
  assertEqual((await post("retry")).status, 409, "retry needs a failed import")
  assertEqual((await post("undo")).status, 409, "undo needs an import")
  assertEqual((await post("finish")).status, 409, "finish needs the checklist")
  assertEqual(
    (await post("checklist", { requiredCheck: true })).status,
    409,
    "checklist after import"
  )
  assertEqual((await post("catch-up")).status, 400, "catch-up needs a fresh export")
  assertEqual((await post("nope")).status, 404, "unknown action")
  assertEqual(
    (await post("selection", { excludedSha256s: ["nothex"] })).status,
    400,
    "bad selection"
  )
})

async function runAllTests(baseUrl: string): Promise<TestResult[]> {
  const results: TestResult[] = []

  for (const { name, fn } of tests) {
    const start = Date.now()
    try {
      await fn(baseUrl)
      results.push({ name, passed: true, duration: Date.now() - start })
    } catch (err) {
      results.push({
        name,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
        duration: Date.now() - start,
      })
    }
  }

  return results
}

function getTestCount(): number {
  return tests.length
}

vitestTest(
  "api end-to-end suite passes",
  async () => {
    expect(baseUrl).toBeTruthy()
    const originalFetch = globalThis.fetch
    globalThis.fetch = authedFetch as typeof globalThis.fetch

    try {
      const results = await runAllTests(baseUrl)
      const failed = results.filter((result) => !result.passed)
      const totalDuration = results.reduce((sum, result) => sum + result.duration, 0)

      console.log(
        `[tests] total=${getTestCount()} passed=${results.length - failed.length} failed=${failed.length} duration=${totalDuration}ms`
      )

      const details = failed
        .map((result) => `${result.name}: ${result.error ?? "Unknown error"}`)
        .join("\n")

      expect(failed.length, details || "Expected all API integration checks to pass").toBe(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  },
  300_000
)
