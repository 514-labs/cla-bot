import { expect, test, type BrowserContext, type Page } from "@playwright/test"
import postgres from "postgres"
import { resetTestDatabase } from "@/tests/utils/db-reset"
import { requireTestDatabaseUrl } from "@/tests/utils/test-database-url"
import { getSessionToken, clearSessionCookieCache } from "@/tests/utils/session"
import type { TestRole } from "@/tests/utils/fixtures"

test.beforeAll(async () => {
  await resetTestDatabase()
})

test.beforeEach(async ({ context }) => {
  clearSessionCookieCache()
  await context.clearCookies()
})

async function signInBrowser(role: TestRole, baseURL: string, context: BrowserContext) {
  const token = await getSessionToken(role)
  await context.addCookies([
    {
      name: "cla-session",
      value: token,
      url: baseURL,
      httpOnly: true,
      sameSite: "Lax",
    },
  ])
}

async function gotoStable(page: Page, path: string, attempts = 3) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await page.goto(path, { waitUntil: "domcontentloaded" })
      return
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const isTransientNavigationError =
        message.includes("ERR_ABORTED") || message.includes("frame was detached")
      if (!isTransientNavigationError || attempt === attempts) {
        throw error
      }
      await page.waitForTimeout(300)
    }
  }
}

test("home page renders core navigation", async ({ page }) => {
  await gotoStable(page, "/")
  await expect(page.getByRole("heading", { name: "CLA automation for GitHub orgs" })).toBeVisible()
  // Signed-out visitors get a sign-in CTA in the header; the Admin/Contributor
  // links only appear in the signed-in account menu (covered below).
  await expect(
    page.getByRole("banner").getByRole("link", { name: "Sign in with GitHub" })
  ).toBeVisible()
  await expect(page.getByRole("link", { name: "Install GitHub App" })).toBeVisible()
})

test("content security policy lets the browser upload migration files to Vercel Blob", async ({
  request,
}) => {
  const response = await request.get("/")
  const csp = response.headers()["content-security-policy"] ?? ""
  const connectSrc = csp.split(";").find((directive) => directive.trim().startsWith("connect-src"))
  expect(connectSrc).toContain("https://vercel.com/api/blob/")
})

test("sign-in page sanitizes external returnTo", async ({ page }) => {
  await gotoStable(page, "/auth/signin?returnTo=https://evil.example/path")
  const cta = page.getByRole("link", { name: "Continue with GitHub" })
  await expect(cta).toHaveAttribute("href", "/api/auth/github?returnTo=%2Fdashboard")
})

test("admin page redirects to sign-in when signed out", async ({ page }) => {
  await gotoStable(page, "/admin")
  // The proxy sends unauthenticated visitors to the sign-in page, remembering
  // where they were headed.
  await expect(page).toHaveURL(/\/auth\/signin/)
  await expect(page.getByRole("link", { name: "Continue with GitHub" })).toHaveAttribute(
    "href",
    "/api/auth/github?returnTo=%2Fadmin"
  )
})

test("admin list page renders for signed-in admin", async ({ page, baseURL, context }) => {
  expect(baseURL).toBeTruthy()
  await signInBrowser("admin", baseURL as string, context)

  await gotoStable(page, "/admin")
  await expect(page.getByRole("heading", { name: "Admin Dashboard" })).toBeVisible()
  await expect(page.getByRole("heading", { name: "Your Organizations" })).toBeVisible()
  await expect(page.locator('a[href="/admin/fiveonefour"]')).toBeVisible()
})

test("admin can export signers from the Signers tab", async ({ page, baseURL, context }) => {
  expect(baseURL).toBeTruthy()
  await signInBrowser("admin", baseURL as string, context)

  await gotoStable(page, "/admin/fiveonefour?tab=signers")
  await expect(page.getByTestId("signers-list")).toBeVisible()

  await page.getByTestId("signer-export-trigger").click()
  const csvLink = page.getByTestId("signer-export-csv")
  const jsonLink = page.getByTestId("signer-export-json")
  await expect(csvLink).toBeVisible()
  await expect(csvLink).toHaveAttribute(
    "href",
    "/api/admin/orgs/fiveonefour/signers/export?format=csv"
  )
  await expect(jsonLink).toHaveAttribute(
    "href",
    "/api/admin/orgs/fiveonefour/signers/export?format=json"
  )

  const downloadPromise = page.waitForEvent("download")
  await csvLink.click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toMatch(/^fiveonefour-signers-\d{4}-\d{2}-\d{2}\.csv$/)
})

test("admin org tabs fit a phone screen as icons", async ({ page, baseURL, context }) => {
  expect(baseURL).toBeTruthy()
  await signInBrowser("admin", baseURL as string, context)
  await page.setViewportSize({ width: 360, height: 800 })

  await gotoStable(page, "/admin/fiveonefour?tab=signers")
  await expect(page.getByTestId("signers-list")).toBeVisible()

  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(360)

  // Labels are hidden on phones but stay the accessible name.
  const bypassTab = page.getByRole("button", { name: /^Bypass \(\d+\)$/ })
  await expect(bypassTab).toBeVisible()
  await expect(bypassTab.getByText(/Bypass/)).toBeHidden()

  await expect(page.getByRole("button", { name: /^Signers \(\d+\)$/ })).toHaveAttribute(
    "aria-current",
    "page"
  )

  // A production build can paint before hydration attaches the click
  // handler, so retry the tap until navigation happens.
  await expect(async () => {
    await bypassTab.click()
    await expect(page).toHaveURL(/tab=bypass/, { timeout: 1_000 })
  }).toPass({ timeout: 15_000 })
  await expect(bypassTab).toHaveAttribute("aria-current", "page")
})

test("admin can page through a long signer list", async ({ page, baseURL, context }) => {
  expect(baseURL).toBeTruthy()
  const sql = postgres(requireTestDatabaseUrl())
  const extraSigners = 60
  try {
    const [org] = await sql`SELECT cla_text_sha256 FROM organizations WHERE id = 'org_2'`
    const sha = org.cla_text_sha256 as string
    for (let index = 0; index < extraSigners; index += 1) {
      const suffix = String(index).padStart(2, "0")
      const userId = `user_page_${suffix}`
      const login = `pager-${suffix}`
      await sql`
        INSERT INTO users (id, github_id, github_username, avatar_url, name, role)
        VALUES (${userId}, ${`90${suffix}`}, ${login}, '', ${`Pager ${suffix}`}, 'contributor')
      `
      await sql`
        INSERT INTO cla_signatures (
          id, org_id, user_id, cla_sha256, accepted_sha256, consent_text_version, assented,
          signed_at, github_user_id_at_signature, github_username, email_at_signature,
          session_jti, name, avatar_url
        ) VALUES (
          ${`sig_page_${suffix}`}, 'org_2', ${userId}, ${sha}, ${sha}, 'v1', true,
          ${`2026-01-01T00:${suffix}:00.000Z`}, ${`90${suffix}`}, ${login}, '',
          ${`page-session-${suffix}`}, ${`Pager ${suffix}`}, ''
        )
      `
    }

    await signInBrowser("admin", baseURL as string, context)
    await gotoStable(page, "/admin/moose-stack?tab=signers")
    await expect(page.getByTestId("signers-list")).toBeVisible()

    const total = extraSigners + 1
    await expect(page.getByRole("button", { name: `Signers (${total})` })).toBeVisible()
    await expect(page.getByTestId("signer-row")).toHaveCount(50)
    const pager = page.getByTestId("signers-current-pagination")
    await expect(pager).toContainText(`1–50 of ${total}`)
    await expect(page.getByTestId("signers-outdated-pagination")).toHaveCount(0)

    await expect(async () => {
      await pager.getByRole("link", { name: "Next" }).click()
      await expect(page).toHaveURL(/currentPage=2/, { timeout: 1_000 })
    }).toPass({ timeout: 15_000 })
    await expect(page.getByTestId("signer-row")).toHaveCount(total - 50)
    await expect(pager).toContainText(`51–${total} of ${total}`)
    await expect(page.getByRole("button", { name: `Signers (${total})` })).toBeVisible()
    await expect(page.getByTestId("signer-count")).toHaveText(String(total))
    await expect(page.getByTestId("current-signer-count")).toHaveText(String(total))
  } finally {
    await sql`DELETE FROM cla_signatures WHERE id LIKE 'sig_page_%'`
    await sql`DELETE FROM users WHERE id LIKE 'user_page_%'`
    await sql.end()
  }
})

test("org header fits Deactivate, Copy link and Migrate on one phone row", async ({
  page,
  baseURL,
  context,
}) => {
  expect(baseURL).toBeTruthy()
  await signInBrowser("admin", baseURL as string, context)
  await page.setViewportSize({ width: 360, height: 800 })
  await gotoStable(page, "/admin/fiveonefour")

  const toggle = page.getByTestId("toggle-active-btn")
  const copy = page.getByRole("button", { name: "Copy link" })
  const migrate = page.getByTestId("migrate-menu-trigger")
  await expect(migrate).toBeVisible()
  const boxes = await Promise.all([toggle, copy, migrate].map((locator) => locator.boundingBox()))
  const tops = boxes.map((box) => Math.round(box?.y ?? -1))
  expect(new Set(tops).size, `buttons share one row: ${tops.join(",")}`).toBe(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)

  await expect(async () => {
    await migrate.click()
    await expect(page.getByTestId("migrate-from-cla-assistant")).toBeVisible({ timeout: 1_000 })
  }).toPass({ timeout: 15_000 })
  await expect(page.getByTestId("migrate-from-cla-assistant")).toHaveAttribute(
    "href",
    "/admin/fiveonefour/migrate"
  )
})

test("new org shows the CLA Assistant callout until dismissed", async ({
  page,
  baseURL,
  context,
}) => {
  expect(baseURL).toBeTruthy()
  const sql = postgres(requireTestDatabaseUrl())
  try {
    await sql`DELETE FROM cla_signatures WHERE org_id = 'org_2'`
    await sql`DELETE FROM cla_archives WHERE org_id = 'org_2'`
    await sql`UPDATE organizations SET cla_text = '', cla_text_sha256 = NULL WHERE id = 'org_2'`

    await signInBrowser("admin", baseURL as string, context)
    await gotoStable(page, "/admin/moose-stack")
    const callout = page.getByTestId("migration-callout")
    await expect(callout).toBeVisible()
    await expect(callout.getByRole("link", { name: "Migrate from CLA Assistant" })).toHaveAttribute(
      "href",
      "/admin/moose-stack/migrate"
    )

    await expect(async () => {
      await page.getByTestId("migration-callout-dismiss").click()
      await expect(callout).toBeHidden({ timeout: 1_000 })
    }).toPass({ timeout: 15_000 })
    await page.reload()
    await expect(page.getByTestId("tab-signers")).toBeVisible()
    await expect(page.getByTestId("migration-callout")).toHaveCount(0)

    await gotoStable(page, "/admin/fiveonefour")
    await expect(page.getByTestId("tab-signers")).toBeVisible()
    await expect(page.getByTestId("migration-callout")).toHaveCount(0)
  } finally {
    await sql.end()
    await resetTestDatabase()
  }
})

test("org page links back to a migration in progress", async ({ page, baseURL, context }) => {
  expect(baseURL).toBeTruthy()
  const sql = postgres(requireTestDatabaseUrl())
  try {
    const now = new Date().toISOString()
    await sql`
      INSERT INTO org_migrations (id, org_id, created_by_user_id, status, created_at, updated_at)
      VALUES ('mig_e2e_banner', 'org_1', 'user_1', 'awaiting_review', ${now}, ${now})
    `
    await signInBrowser("admin", baseURL as string, context)
    await gotoStable(page, "/admin/fiveonefour")
    const banner = page.getByTestId("migration-banner")
    await expect(banner).toContainText("waiting for your review")
    await expect(banner.getByRole("link", { name: "Continue" })).toHaveAttribute(
      "href",
      "/admin/fiveonefour/migrate"
    )
  } finally {
    await sql.end()
    await resetTestDatabase()
  }
})
