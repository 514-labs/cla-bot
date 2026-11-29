import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { defineConfig } from "@playwright/test"

const ROOT_DIR = process.cwd()

function loadEnvFile(path: string) {
  if (!existsSync(path)) return

  const fileContents = readFileSync(path, "utf8")
  for (const rawLine of fileContents.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue

    const separator = line.indexOf("=")
    if (separator <= 0) continue

    const key = line.slice(0, separator).trim()
    if (!key || process.env[key] !== undefined) continue

    let value = line.slice(separator + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (key === "VERCEL_URL" && value === "") continue
    process.env[key] = value
  }
}

loadEnvFile(resolve(ROOT_DIR, ".env.local"))

const SESSION_SECRET =
  process.env.SESSION_SECRET ?? process.env.TEST_SESSION_SECRET ?? "cla-bot-test-session-secret"
process.env.SESSION_SECRET = SESSION_SECRET
const SHELL_SAFE_SESSION_SECRET = `'${SESSION_SECRET.replaceAll("'", "'\\''")}'`

const PORT = Number.parseInt(
  process.env.TEST_PORT ?? process.env.PLAYWRIGHT_TEST_PORT ?? "3210",
  10
)
const HOST = process.env.PLAYWRIGHT_TEST_HOST ?? "127.0.0.1"
const BASE_URL =
  process.env.TEST_BASE_URL ?? process.env.PLAYWRIGHT_BASE_URL ?? `http://${HOST}:${PORT}`
const SHOULD_START_WEB_SERVER = !process.env.TEST_BASE_URL && !process.env.PLAYWRIGHT_BASE_URL
const REUSE_EXISTING_SERVER = process.env.PLAYWRIGHT_REUSE_EXISTING_SERVER === "true"
const CHANNEL = process.env.PLAYWRIGHT_CHANNEL
const REPORTER = process.env.PLAYWRIGHT_REPORTER ?? (process.env.CI ? "line" : "list")
const TEST_RESULTS_DIR = resolve(ROOT_DIR, "test-results")
const WORKFLOW_DATA_PREFIX = ".workflow-data-"
const STALE_WORKFLOW_DIR_MS = 60 * 60 * 1000

function sweepStaleWorkflowDataDirs() {
  if (!existsSync(TEST_RESULTS_DIR)) return
  const cutoff = Date.now() - STALE_WORKFLOW_DIR_MS
  try {
    for (const entry of readdirSync(TEST_RESULTS_DIR)) {
      if (!entry.startsWith(WORKFLOW_DATA_PREFIX)) continue
      const fullPath = resolve(TEST_RESULTS_DIR, entry)
      try {
        if (statSync(fullPath).mtimeMs < cutoff) {
          rmSync(fullPath, { recursive: true, force: true })
        }
      } catch {
        // Ignore entries removed concurrently by another run.
      }
    }
  } catch {
    // Ignore unreadable directory.
  }
}

const inheritedWorkflowDataDir = process.env.PLAYWRIGHT_WORKFLOW_DATA_DIR
const WORKFLOW_DATA_DIR =
  inheritedWorkflowDataDir ??
  resolve(TEST_RESULTS_DIR, `${WORKFLOW_DATA_PREFIX}${process.pid}-${Date.now()}`)
if (SHOULD_START_WEB_SERVER && !inheritedWorkflowDataDir) {
  process.env.PLAYWRIGHT_WORKFLOW_DATA_DIR = WORKFLOW_DATA_DIR
  sweepStaleWorkflowDataDirs()
  process.once("exit", () => {
    try {
      rmSync(WORKFLOW_DATA_DIR, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup on exit.
    }
  })
}
const SHELL_SAFE_WORKFLOW_DATA_DIR = `'${WORKFLOW_DATA_DIR.replaceAll("'", "'\\''")}'`

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 180_000,
  reporter: REPORTER,
  reportSlowTests: {
    max: 10,
    threshold: 20_000,
  },
  expect: {
    timeout: 10_000,
  },
  use: {
    baseURL: BASE_URL,
    ...(CHANNEL ? { channel: CHANNEL } : {}),
  },
  webServer: SHOULD_START_WEB_SERVER
    ? {
        command: `SESSION_SECRET=${SHELL_SAFE_SESSION_SECRET} ENABLE_TEST_SUPPORT=true USE_REAL_GITHUB_APP=false SEED_DATABASE=false PORT=${PORT} WORKFLOW_TARGET_WORLD=local WORKFLOW_LOCAL_DATA_DIR=${SHELL_SAFE_WORKFLOW_DATA_DIR} WORKFLOW_LOCAL_RECOVER_ACTIVE_RUNS=false pnpm dev --hostname ${HOST} --port ${PORT}`,
        url: `${BASE_URL}/api/auth/session`,
        timeout: 90_000,
        reuseExistingServer: REUSE_EXISTING_SERVER,
      }
    : undefined,
})
