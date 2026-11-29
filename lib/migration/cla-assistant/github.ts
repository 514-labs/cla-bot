/**
 * GitHub access for CLA Assistant migrations.
 *
 * Uses the migration creator's GitHub user token (refreshed via
 * `lib/github/user-token.ts`) to fetch gist agreement revisions, gist heads,
 * and batched GitHub user profiles via GraphQL. When `USE_REAL_GITHUB_APP` is
 * not `"true"` outside production (and no custom `fetchImpl` is injected),
 * reads from the in-memory mock store seeded through `/api/test-support`.
 */

import { sha256Hex } from "@/lib/db/sha256"
import { getGitHubApiBaseUrl } from "@/lib/github/base-urls"
import { getValidUserAccessToken } from "@/lib/github/user-token"
import { type GistFile, isTrustedGistRawUrl, isValidGistRevision, pickAgreementFile } from "./gist"
import {
  consumeMockMigrationFailure,
  getMockMigrationGist,
  getMockMigrationUser,
  isMockMigrationTokenMissing,
} from "./mock-github"
import type { FetchedGistVersion, ResolvedAccount } from "./plan"

const GIST_ID_RE = /^[0-9a-f]+$/i
const VALID_GITHUB_LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const GRAPHQL_BATCH_SIZE = 100
const MOCK_USER_TOKEN = "mock-migration-user-token"

type MigrationGitHubOptions = {
  fetchImpl?: typeof fetch
  gistUrl?: string
}

type GitHubGistHistoryEntry = {
  version?: string
  committed_at?: string
}

type GitHubGistPayload = {
  html_url?: string
  files?: Record<string, GistFile> | null
  history?: GitHubGistHistoryEntry[] | null
  updated_at?: string
  created_at?: string
}

type GraphQLUserNode = {
  databaseId: number | null
  login: string
  name: string | null
  avatarUrl: string
  createdAt: string
}

type GraphQLErrorItem = {
  type?: string
  path?: Array<string | number>
  message?: string
}

type GraphQLUsersResponse = {
  data?: Record<string, GraphQLUserNode | null> | null
  errors?: GraphQLErrorItem[]
}

export class MigrationGitHubError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = "MigrationGitHubError"
    this.status = status
  }
}

export function isValidGitHubLogin(login: string): boolean {
  const trimmed = login.trim()
  if (!trimmed || trimmed.toLowerCase().endsWith("[bot]")) return false
  return VALID_GITHUB_LOGIN_RE.test(trimmed)
}

function shouldUseMock(fetchImpl?: typeof fetch): boolean {
  if (fetchImpl) return false
  if (process.env.NODE_ENV === "production") return false
  return process.env.USE_REAL_GITHUB_APP !== "true"
}

function defaultGistUrl(gistId: string): string {
  return `https://gist.github.com/${gistId}`
}

function githubHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "cla-bot",
    ...extra,
  }
}

function canonicalIsoTimestamp(raw: string | undefined): string | null {
  if (!raw) return null
  const ms = Date.parse(raw)
  if (Number.isNaN(ms)) return null
  return new Date(ms).toISOString()
}

/**
 * Resolve a valid GitHub user access token for the migration creator.
 * Outside production when `USE_REAL_GITHUB_APP !== "true"`, returns a mock
 * token unless the user ID was marked missing via `/api/test-support`.
 */
export async function getMigrationGitHubToken(userId: string): Promise<string | null> {
  if (shouldUseMock()) {
    return isMockMigrationTokenMissing(userId) ? null : MOCK_USER_TOKEN
  }
  return getValidUserAccessToken(userId)
}

/**
 * Fetch a specific revision of a GitHub gist and extract its agreement file.
 * Returns `{ status: "missing", ... }` when the gist/revision is invalid, 404,
 * or contains no agreement file. Throws `MigrationGitHubError` on auth,
 * rate-limit, server, or untrusted `raw_url` errors.
 */
export async function getGistRevision(
  token: string,
  gistId: string,
  revision: string,
  options?: MigrationGitHubOptions
): Promise<FetchedGistVersion> {
  const normalizedGistId = gistId.trim().toLowerCase()
  const normalizedRevision = revision.trim().toLowerCase()
  const fallbackUrl = options?.gistUrl?.trim() || defaultGistUrl(normalizedGistId)

  if (!GIST_ID_RE.test(normalizedGistId) || !isValidGistRevision(normalizedRevision)) {
    return { status: "missing", gistUrl: fallbackUrl, revision: normalizedRevision }
  }

  if (shouldUseMock(options?.fetchImpl)) {
    const failure = consumeMockMigrationFailure("getGistRevision")
    if (failure) {
      throw new MigrationGitHubError(failure.message, failure.status)
    }
    const stored = getMockMigrationGist(normalizedGistId)
    const entry = stored?.revisions.get(normalizedRevision)
    if (!stored || !entry) {
      return {
        status: "missing",
        gistUrl: options?.gistUrl?.trim() || stored?.gistUrl || fallbackUrl,
        revision: normalizedRevision,
      }
    }
    return {
      status: "fetched",
      gistUrl: options?.gistUrl?.trim() || stored.gistUrl,
      revision: normalizedRevision,
      fileName: entry.fileName,
      text: entry.text,
      sha256: await sha256Hex(entry.text),
      committedAt: entry.committedAt,
    }
  }

  const fetchFn = options?.fetchImpl ?? fetch
  const url = `${getGitHubApiBaseUrl()}/gists/${encodeURIComponent(normalizedGistId)}/${encodeURIComponent(normalizedRevision)}`
  const response = await fetchFn(url, {
    method: "GET",
    headers: githubHeaders(token),
  })

  if (response.status === 404) {
    return { status: "missing", gistUrl: fallbackUrl, revision: normalizedRevision }
  }
  if (!response.ok) {
    throw new MigrationGitHubError(
      `GitHub gist revision fetch failed (${response.status}) for ${normalizedGistId}@${normalizedRevision}`,
      response.status
    )
  }

  const payload = (await response.json()) as GitHubGistPayload
  return parseFetchedGistPayload({
    payload,
    gistId: normalizedGistId,
    expectedRevision: normalizedRevision,
    explicitGistUrl: options?.gistUrl,
    fetchFn,
  })
}

/**
 * Fetch the latest (head) revision of a GitHub gist (`history[0]`) and extract
 * its agreement file the same way as `getGistRevision`.
 */
export async function getGistHead(
  token: string,
  gistId: string,
  options?: MigrationGitHubOptions
): Promise<FetchedGistVersion> {
  const normalizedGistId = gistId.trim().toLowerCase()
  const fallbackUrl = options?.gistUrl?.trim() || defaultGistUrl(normalizedGistId)

  if (!GIST_ID_RE.test(normalizedGistId)) {
    return { status: "missing", gistUrl: fallbackUrl, revision: "" }
  }

  if (shouldUseMock(options?.fetchImpl)) {
    const failure = consumeMockMigrationFailure("getGistHead")
    if (failure) {
      throw new MigrationGitHubError(failure.message, failure.status)
    }
    const stored = getMockMigrationGist(normalizedGistId)
    const headEntry = stored?.headRevision ? stored.revisions.get(stored.headRevision) : undefined
    if (!stored || !headEntry) {
      return {
        status: "missing",
        gistUrl: options?.gistUrl?.trim() || stored?.gistUrl || fallbackUrl,
        revision: "",
      }
    }
    return {
      status: "fetched",
      gistUrl: options?.gistUrl?.trim() || stored.gistUrl,
      revision: headEntry.revision,
      fileName: headEntry.fileName,
      text: headEntry.text,
      sha256: await sha256Hex(headEntry.text),
      committedAt: headEntry.committedAt,
    }
  }

  const fetchFn = options?.fetchImpl ?? fetch
  const url = `${getGitHubApiBaseUrl()}/gists/${encodeURIComponent(normalizedGistId)}`
  const response = await fetchFn(url, {
    method: "GET",
    headers: githubHeaders(token),
  })

  if (response.status === 404) {
    return { status: "missing", gistUrl: fallbackUrl, revision: "" }
  }
  if (!response.ok) {
    throw new MigrationGitHubError(
      `GitHub gist head fetch failed (${response.status}) for ${normalizedGistId}`,
      response.status
    )
  }

  const payload = (await response.json()) as GitHubGistPayload
  const headRevisionRaw = payload.history?.[0]?.version?.trim().toLowerCase() ?? ""
  if (!isValidGistRevision(headRevisionRaw)) {
    const resolvedUrl = options?.gistUrl?.trim() || payload.html_url || fallbackUrl
    return { status: "missing", gistUrl: resolvedUrl, revision: "" }
  }

  return parseFetchedGistPayload({
    payload,
    gistId: normalizedGistId,
    expectedRevision: headRevisionRaw,
    explicitGistUrl: options?.gistUrl,
    fetchFn,
  })
}

async function parseFetchedGistPayload(params: {
  payload: GitHubGistPayload
  gistId: string
  expectedRevision: string
  explicitGistUrl?: string
  fetchFn: typeof fetch
}): Promise<FetchedGistVersion> {
  const { payload, gistId, expectedRevision, explicitGistUrl, fetchFn } = params
  const gistUrl = explicitGistUrl?.trim() || payload.html_url || defaultGistUrl(gistId)

  const picked = pickAgreementFile(payload.files ?? {})
  if (!picked) {
    return { status: "missing", gistUrl, revision: expectedRevision }
  }

  let text: string
  if (picked.file.truncated) {
    const rawUrl = picked.file.raw_url
    if (typeof rawUrl !== "string" || !isTrustedGistRawUrl(rawUrl)) {
      throw new MigrationGitHubError(
        `Refusing to fetch untrusted raw_url for gist ${gistId}@${expectedRevision}`,
        400
      )
    }
    const rawResponse = await fetchFn(rawUrl, {
      method: "GET",
      headers: { "User-Agent": "cla-bot" },
    })
    if (rawResponse.status === 404) {
      return { status: "missing", gistUrl, revision: expectedRevision }
    }
    if (!rawResponse.ok) {
      throw new MigrationGitHubError(
        `GitHub raw gist fetch failed (${rawResponse.status}) for ${gistId}@${expectedRevision}`,
        rawResponse.status
      )
    }
    text = await rawResponse.text()
  } else if (typeof picked.file.content === "string") {
    text = picked.file.content
  } else {
    return { status: "missing", gistUrl, revision: expectedRevision }
  }

  const matchingHistory = payload.history?.find(
    (entry) => entry.version?.trim().toLowerCase() === expectedRevision
  )
  const committedAt =
    canonicalIsoTimestamp(matchingHistory?.committed_at) ??
    canonicalIsoTimestamp(payload.history?.[0]?.committed_at) ??
    canonicalIsoTimestamp(payload.updated_at) ??
    canonicalIsoTimestamp(payload.created_at)

  if (!committedAt) {
    throw new MigrationGitHubError(
      `GitHub gist response missing committed_at for ${gistId}@${expectedRevision}`,
      502
    )
  }

  return {
    status: "fetched",
    gistUrl,
    revision: expectedRevision,
    fileName: picked.file.filename ?? picked.name,
    text,
    sha256: await sha256Hex(text),
    committedAt,
  }
}

/**
 * Batch-resolve GitHub user accounts by login using GraphQL aliases (`u0..u99`)
 * with variables. Keys in the returned Map are lower-case trimmed logins.
 *
 * - Invalid logins and `[bot]` logins resolve to `null` without querying GitHub.
 * - Per-alias `NOT_FOUND` GraphQL errors resolve that login to `null`.
 * - Any other HTTP or GraphQL error (rate limit, 5xx, auth) is rethrown.
 */
export async function getUsersByLogin(
  token: string,
  logins: readonly string[],
  options?: { fetchImpl?: typeof fetch }
): Promise<Map<string, ResolvedAccount | null>> {
  const results = new Map<string, ResolvedAccount | null>()
  const validLogins: string[] = []
  const seenValid = new Set<string>()

  for (const rawLogin of logins) {
    const normalized = rawLogin.trim().toLowerCase()
    if (!isValidGitHubLogin(normalized)) {
      results.set(normalized, null)
      continue
    }
    if (!seenValid.has(normalized)) {
      seenValid.add(normalized)
      validLogins.push(normalized)
    }
  }

  if (validLogins.length === 0) {
    return results
  }

  if (shouldUseMock(options?.fetchImpl)) {
    const failure = consumeMockMigrationFailure("getUsersByLogin")
    if (failure) {
      throw new MigrationGitHubError(failure.message, failure.status)
    }
    for (const login of validLogins) {
      results.set(login, getMockMigrationUser(login))
    }
    return results
  }

  const fetchFn = options?.fetchImpl ?? fetch
  const endpoint = `${getGitHubApiBaseUrl()}/graphql`

  for (let offset = 0; offset < validLogins.length; offset += GRAPHQL_BATCH_SIZE) {
    const batch = validLogins.slice(offset, offset + GRAPHQL_BATCH_SIZE)
    const variableDefs: string[] = []
    const fieldSelections: string[] = []
    const variables: Record<string, string> = {}
    const aliasToLogin = new Map<string, string>()

    batch.forEach((login, index) => {
      const alias = `u${index}`
      variableDefs.push(`$${alias}: String!`)
      fieldSelections.push(
        `${alias}: user(login: $${alias}) { databaseId login name avatarUrl createdAt }`
      )
      variables[alias] = login
      aliasToLogin.set(alias, login)
    })

    const query = `query(${variableDefs.join(", ")}) {\n  ${fieldSelections.join("\n  ")}\n}`
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers: githubHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({ query, variables }),
    })

    if (!response.ok) {
      throw new MigrationGitHubError(
        `GitHub GraphQL user lookup failed (${response.status})`,
        response.status
      )
    }

    const payload = (await response.json()) as GraphQLUsersResponse
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const unexpectedErrors = payload.errors.filter((err) => {
        const alias =
          Array.isArray(err.path) && err.path.length === 1 && typeof err.path[0] === "string"
            ? err.path[0]
            : null
        return !(err.type === "NOT_FOUND" && alias !== null && aliasToLogin.has(alias))
      })
      if (unexpectedErrors.length > 0) {
        const first = unexpectedErrors[0]
        const status = first?.type === "RATE_LIMITED" ? 429 : 502
        throw new MigrationGitHubError(
          `GitHub GraphQL error (${first?.type ?? "UNKNOWN"}): ${first?.message ?? "Unknown GraphQL error"}`,
          status
        )
      }
    }

    if (!payload.data) {
      throw new MigrationGitHubError("GitHub GraphQL response missing data object", 502)
    }

    for (const [alias, login] of aliasToLogin) {
      const node = payload.data[alias]
      if (!node || node.databaseId === null || node.databaseId === undefined) {
        results.set(login, null)
        continue
      }
      const createdAt = canonicalIsoTimestamp(node.createdAt)
      if (!createdAt) {
        throw new MigrationGitHubError(
          `GitHub GraphQL user "${node.login}" has invalid createdAt: ${node.createdAt}`,
          502
        )
      }
      results.set(login, {
        githubUserId: String(node.databaseId),
        login: node.login,
        name: node.name?.trim() || node.login,
        avatarUrl: node.avatarUrl,
        createdAt,
      })
    }
  }

  return results
}
