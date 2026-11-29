/**
 * In-memory mock store for CLA Assistant migration GitHub calls when
 * `USE_REAL_GITHUB_APP=false` (local dev and integration tests).
 *
 * Stored on `globalThis` so Next.js API routes (including `/api/test-support`)
 * and Workflow SDK step workers share the same state inside one server process.
 */

import type { ResolvedAccount } from "./plan"

type MockMigrationGistRevisionInput = {
  gistId: string
  gistUrl?: string
  revision: string
  fileName: string
  text: string
  /** ISO 8601 timestamp when this revision was committed. */
  committedAt: string
  /** Explicitly mark this revision as the gist's head (latest) revision. */
  isHead?: boolean
}

type MockMigrationGitHubMethod = "getGistRevision" | "getGistHead" | "getUsersByLogin"

type MockMigrationGitHubFailure = {
  status?: number
  message?: string
  /** Number of calls to fail before clearing; omit to fail until reset. */
  times?: number
}

export type SeedMockMigrationGitHubInput = {
  gists?: MockMigrationGistRevisionInput[]
  users?: ResolvedAccount[]
  failures?: Partial<Record<MockMigrationGitHubMethod, MockMigrationGitHubFailure | null>>
  /** User IDs for which `getMigrationGitHubToken` should return `null`. */
  missingTokenUserIds?: string[]
}

type StoredRevision = {
  revision: string
  fileName: string
  text: string
  committedAt: string
}

type StoredGist = {
  gistUrl: string
  headRevision: string | null
  explicitHead: boolean
  revisions: Map<string, StoredRevision>
}

type MigrationGitHubMockState = {
  gists: Map<string, StoredGist>
  users: Map<string, ResolvedAccount>
  failures: Map<MockMigrationGitHubMethod, MockMigrationGitHubFailure>
  missingTokenUserIds: Set<string>
}

const VALID_METHODS = new Set<MockMigrationGitHubMethod>([
  "getGistRevision",
  "getGistHead",
  "getUsersByLogin",
])

const globalForMock = globalThis as unknown as {
  __claBotMigrationGitHubMock?: MigrationGitHubMockState
}

function getState(): MigrationGitHubMockState {
  if (!globalForMock.__claBotMigrationGitHubMock) {
    globalForMock.__claBotMigrationGitHubMock = {
      gists: new Map(),
      users: new Map(),
      failures: new Map(),
      missingTokenUserIds: new Set(),
    }
  }
  return globalForMock.__claBotMigrationGitHubMock
}

/** Reset all seeded migration gists, users, failures, and token overrides. */
export function resetMockMigrationGitHub(): void {
  const state = getState()
  state.gists.clear()
  state.users.clear()
  state.failures.clear()
  state.missingTokenUserIds.clear()
}

/** Seed or update mock migration GitHub fixtures (callable from `/api/test-support`). */
export function seedMockMigrationGitHub(input: SeedMockMigrationGitHubInput): void {
  if (input.failures) {
    for (const method of Object.keys(input.failures)) {
      if (!VALID_METHODS.has(method as MockMigrationGitHubMethod)) {
        throw new Error(
          `Unknown mock migration GitHub method "${method}". Valid: ${[...VALID_METHODS].join(", ")}`
        )
      }
    }
  }

  const state = getState()

  if (input.gists) {
    for (const entry of input.gists) {
      const gistId = entry.gistId.trim().toLowerCase()
      const revision = entry.revision.trim().toLowerCase()
      const committedAt = new Date(entry.committedAt).toISOString()
      const gistUrl = entry.gistUrl?.trim() || `https://gist.github.com/${gistId}`

      const stored = state.gists.get(gistId) ?? {
        gistUrl,
        headRevision: null,
        explicitHead: false,
        revisions: new Map(),
      }
      if (entry.gistUrl?.trim()) {
        stored.gistUrl = entry.gistUrl.trim()
      }
      stored.revisions.set(revision, {
        revision,
        fileName: entry.fileName,
        text: entry.text,
        committedAt,
      })

      if (entry.isHead) {
        stored.headRevision = revision
        stored.explicitHead = true
      } else if (!stored.explicitHead) {
        let latest: StoredRevision | null = null
        for (const candidate of stored.revisions.values()) {
          if (!latest || candidate.committedAt >= latest.committedAt) {
            latest = candidate
          }
        }
        stored.headRevision = latest?.revision ?? null
      }

      state.gists.set(gistId, stored)
    }
  }

  if (input.users) {
    for (const user of input.users) {
      const key = user.login.trim().toLowerCase()
      state.users.set(key, {
        githubUserId: String(user.githubUserId),
        login: user.login,
        name: user.name,
        avatarUrl: user.avatarUrl,
        createdAt: new Date(user.createdAt).toISOString(),
      })
    }
  }

  if (input.failures) {
    for (const [method, failure] of Object.entries(input.failures)) {
      const typedMethod = method as MockMigrationGitHubMethod
      if (failure === null || failure === undefined) {
        state.failures.delete(typedMethod)
      } else {
        state.failures.set(typedMethod, {
          ...(typeof failure.status === "number" ? { status: failure.status } : {}),
          ...(typeof failure.message === "string" ? { message: failure.message } : {}),
          ...(typeof failure.times === "number" ? { times: failure.times } : {}),
        })
      }
    }
  }

  if (input.missingTokenUserIds) {
    state.missingTokenUserIds.clear()
    for (const userId of input.missingTokenUserIds) {
      state.missingTokenUserIds.add(userId)
    }
  }
}

export function consumeMockMigrationFailure(
  method: MockMigrationGitHubMethod
): { status: number; message: string } | null {
  const state = getState()
  const failure = state.failures.get(method)
  if (!failure) return null

  if (typeof failure.times === "number") {
    if (failure.times <= 1) {
      state.failures.delete(method)
    } else {
      state.failures.set(method, { ...failure, times: failure.times - 1 })
    }
  }

  return {
    status: failure.status ?? 500,
    message: failure.message ?? `Injected mock migration GitHub failure for ${method}`,
  }
}

export function getMockMigrationGist(gistId: string): StoredGist | undefined {
  return getState().gists.get(gistId.trim().toLowerCase())
}

export function getMockMigrationUser(lowerLogin: string): ResolvedAccount | null {
  return getState().users.get(lowerLogin) ?? null
}

export function isMockMigrationTokenMissing(userId: string): boolean {
  return getState().missingTokenUserIds.has(userId)
}
