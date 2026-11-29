import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { type BrowserContext, expect, type Page, test } from "@playwright/test"
import { resetTestDatabase } from "@/tests/utils/db-reset"
import type { TestRole } from "@/tests/utils/fixtures"
import { clearSessionCookieCache, getSessionToken } from "@/tests/utils/session"

const FIXTURE_PATH = resolve(process.cwd(), "tests/fixtures/cla-assistant/signatures.json")
const FIXTURE_GIST_ID = "0a1b2c3d4e5f60718293a4b5c6d7e8f9"
const FIXTURE_GIST_URL = `https://gist.github.com/acme/${FIXTURE_GIST_ID}`
const FIXTURE_REV_1 = "1111111111111111111111111111111111111111"
const FIXTURE_REV_2 = "2222222222222222222222222222222222222222"
const SHOTS_DIR = process.env.MIGRATION_SHOTS_DIR?.trim() || ""

test.use({ actionTimeout: 15_000 })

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

async function hideOverlays(page: Page) {
  await page.evaluate(() => {
    const styleId = "migration-e2e-hide-overlays"
    if (document.getElementById(styleId)) return
    const style = document.createElement("style")
    style.id = styleId
    style.textContent = `
      nextjs-portal,
      [data-testid="consent-banner-root"],
      [data-testid="consent-banner-overlay"],
      [data-testid="consent-banner-card"],
      [data-testid="consent-dialog-root"],
      [data-testid="consent-dialog-overlay"],
      [data-testid="iab-consent-banner-root"],
      [data-testid="iab-consent-banner-overlay"] {
        display: none !important;
      }
    `
    document.head.appendChild(style)
  })
}

async function captureStep(page: Page, stepName: string) {
  if (!SHOTS_DIR) return
  await mkdir(SHOTS_DIR, { recursive: true })
  const priorViewport = page.viewportSize()
  await hideOverlays(page)

  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height })
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.waitForTimeout(100)
    await page.screenshot({
      path: join(SHOTS_DIR, `${stepName}-${width}.png`),
      fullPage: true,
    })
  }

  if (priorViewport) {
    await page.setViewportSize(priorViewport)
  }
}

async function seedMigrationGitHub(baseURL: string) {
  const response = await fetch(`${baseURL}/api/test-support`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "seed-migration-github",
      gists: [
        {
          gistId: FIXTURE_GIST_ID,
          gistUrl: FIXTURE_GIST_URL,
          revision: FIXTURE_REV_1,
          fileName: "acme_cla.md",
          text: "# Acme CLA v1\n\nEarlier Contributor License Agreement.",
          committedAt: "2023-01-01T00:00:00Z",
        },
        {
          gistId: FIXTURE_GIST_ID,
          gistUrl: FIXTURE_GIST_URL,
          revision: FIXTURE_REV_2,
          fileName: "acme_cla.md",
          text: "# Acme CLA v2\n\nLatest Contributor License Agreement.",
          committedAt: "2025-01-01T00:00:00Z",
          isHead: true,
        },
      ],
      users: [
        {
          githubUserId: "7001",
          login: "alice-chen",
          name: "Alice Chen",
          avatarUrl: "https://avatars.githubusercontent.com/u/7001",
          createdAt: "2020-01-01T00:00:00Z",
        },
        {
          githubUserId: "7002",
          login: "jrivera",
          name: "J. Rivera",
          avatarUrl: "https://avatars.githubusercontent.com/u/7002",
          createdAt: "2020-01-01T00:00:00Z",
        },
      ],
    }),
  })
  expect(response.ok, `seed-migration-github failed: ${response.status}`).toBe(true)
}

async function advanceToAgreementsStep(page: Page, options?: { capture?: boolean }) {
  await gotoStable(page, "/admin/fiveonefour/migrate")
  // Always hide the offline c15t consent banner so it cannot intercept clicks on 390px viewports.
  await hideOverlays(page)

  const startButton = page.getByTestId("migration-start")
  await expect(startButton).toBeVisible()
  await startButton.click()

  const pauseButton = page.getByTestId("migration-pause")
  await expect(pauseButton).toBeVisible()
  if (options?.capture) await captureStep(page, "01-prepare")
  await pauseButton.click()

  const fileInput = page.getByTestId("migration-file-input")
  await expect(fileInput).toBeAttached()
  await fileInput.setInputFiles(FIXTURE_PATH)

  await expect(page.getByTestId("migration-files")).toContainText("signatures.json")
  const analyzeButton = page.getByTestId("migration-analyze")
  await expect(analyzeButton).toBeEnabled()
  if (options?.capture) await captureStep(page, "02-upload")
  await analyzeButton.click()

  await expect(page.getByTestId("migration-agreements")).toBeVisible({ timeout: 30_000 })
}

test("admin can walk a full CLA Assistant migration and see migrated tags on the org page", async ({
  page,
  baseURL,
  context,
}) => {
  expect(baseURL).toBeTruthy()
  const serverBaseUrl = baseURL as string
  await resetTestDatabase({ serverBaseUrl })
  await seedMigrationGitHub(serverBaseUrl)
  await signInBrowser("admin", serverBaseUrl, context)
  await page.setViewportSize({ width: 1280, height: 800 })

  await advanceToAgreementsStep(page, { capture: true })

  // Agreements step: both fetched revisions shown and warning names CLA Bot signers who will sign again.
  await expect(page.getByTestId("migration-version")).toHaveCount(2)
  const willSignAgain = page.getByTestId("migration-will-sign-again")
  await expect(willSignAgain).toBeVisible()
  await expect(willSignAgain).toContainText("@contributor1")
  await expect(willSignAgain).toContainText("@dev-sarah")
  await expect(willSignAgain).toContainText("@alex-codes")
  await captureStep(page, "03-agreements")

  // People step: inspect people and confirm import.
  await page.getByTestId("migration-to-people").click()
  await expect(page.getByTestId("migration-people")).toBeVisible()
  await expect(page.getByTestId("migration-person")).toHaveCount(3)
  await expect(page.getByTestId("migration-people")).toContainText("@alice-chen")
  await expect(page.getByTestId("migration-people")).toContainText("@jrivera")
  await expect(page.getByTestId("migration-people")).toContainText("@renovate[bot]")
  await captureStep(page, "04-people")

  const importButton = page.getByTestId("migration-import")
  await expect(importButton).toBeDisabled()
  await page.getByTestId("migration-confirm-checkbox").check()
  await expect(importButton).toBeEnabled()
  await importButton.click()

  // Go live step: checklist locked until activation + recheck complete.
  await expect(page.getByTestId("migration-go-live")).toBeVisible({ timeout: 30_000 })
  const checkRequired = page.getByTestId("migration-check-required")
  const checkAssistantOff = page.getByTestId("migration-check-assistant-off")
  const finishButton = page.getByTestId("migration-finish")
  await expect(checkRequired).toBeDisabled()
  await expect(checkAssistantOff).toBeDisabled()
  await expect(finishButton).toBeDisabled()
  await captureStep(page, "05-go-live-before-activate")

  await page.getByTestId("migration-activate").click()
  await expect(checkRequired).toBeEnabled({ timeout: 30_000 })
  await expect(checkAssistantOff).toBeEnabled()

  await checkRequired.click()
  await expect(checkRequired).toHaveText("Mark not done")
  await checkAssistantOff.click()
  await expect(checkAssistantOff).toHaveText("Mark not done")
  await expect(finishButton).toBeEnabled()

  await finishButton.click()
  await expect(page.getByTestId("migration-start")).toBeVisible({ timeout: 20_000 })
  await expect(page.getByTestId("migration-card")).toContainText("Your last migration finished.")
  await captureStep(page, "06-go-live-after-finish")

  // Org page Signers tab shows CLA Assistant badge on migrated signer.
  await gotoStable(page, "/admin/fiveonefour?tab=signers")
  await expect(page.getByTestId("signers-list")).toBeVisible()
  const signerTags = page.getByTestId("signer-migrated-tag")
  await expect(signerTags.first()).toBeVisible()
  await expect(signerTags.first()).toHaveText("CLA Assistant")
  await captureStep(page, "07-org-signers")

  // Org page Archives tab shows "From CLA Assistant" badge on migrated archives.
  await gotoStable(page, "/admin/fiveonefour?tab=archives")
  const archiveTags = page.getByTestId("archive-migrated-tag")
  await expect(archiveTags).toHaveCount(2)
  await expect(archiveTags.first()).toHaveText("From CLA Assistant")
  await captureStep(page, "08-org-archives")
})

test("migration agreements step fits a 390px phone viewport without horizontal overflow", async ({
  page,
  baseURL,
  context,
}) => {
  expect(baseURL).toBeTruthy()
  const serverBaseUrl = baseURL as string
  await resetTestDatabase({ serverBaseUrl })
  await seedMigrationGitHub(serverBaseUrl)
  await signInBrowser("admin", serverBaseUrl, context)
  await page.setViewportSize({ width: 390, height: 844 })

  await advanceToAgreementsStep(page)
  await expect(page.getByTestId("migration-version")).toHaveCount(2)
  await expect(page.getByTestId("migration-will-sign-again")).toBeVisible()

  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth)
  expect(scrollWidth).toBeLessThanOrEqual(390)
})
