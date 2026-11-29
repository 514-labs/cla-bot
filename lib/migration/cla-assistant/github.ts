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
const GIST_HISTORY_INLINE_LIMIT = 30
const GIST_COMMITS_PAGE_SIZE = 100
const MAX_GIST_COMMITS_PAGES = 10
const MOCK_USER_TOKEN = "mock-migration-user-token"

type MigrationGitHubOptions = {
  fetchImpl?: typeof fetch
  gistUrl?: string
  /** Pre-fetched revision -> ISO 8601 committedAt map from a full-gist fetch. */
  committedAtByRevision?: ReadonlyMap<string, string>
}

type GitHubGistHistoryEntry = {
  version?: string
  committed_at?: string
}

type GitHubGistPayload = {
  html_url?: string
  files?: Record<string, GistFile> | null
  history?: GitHubGistHistoryEntry[] | null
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

function buildCommittedAtByRevision(
  history: readonly GitHubGistHistoryEntry[] | null | undefined
): Map<string, string> {
  const map = new Map<string, string>()
  if (!history) return map
  for (const entry of history) {
    const version = entry.version?.trim().toLowerCase()
    const committedAt = canonicalIsoTimestamp(entry.committed_at)
    if (version && isValidGistRevision(version) && committedAt && !map.has(version)) {
      map.set(version, committedAt)
    }
  }
  return map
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
 * absent from the gist's commit history, or contains no agreement file. Throws
 * `MigrationGitHubError` on auth, rate-limit, server, or untrusted `raw_url` errors.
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

  let explicitCommittedAt: string | undefined
  if (options?.committedAtByRevision) {
    const mapped = options.committedAtByRevision.get(normalizedRevision)
    const canonical = canonicalIsoTimestamp(mapped)
    if (!canonical) {
      return { status: "missing", gistUrl: fallbackUrl, revision: normalizedRevision }
    }
    explicitCommittedAt = canonical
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
      committedAt: explicitCommittedAt ?? entry.committedAt,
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
    explicitCommittedAt,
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
  options?: Omit<MigrationGitHubOptions, "committedAtByRevision">
): Promise<FetchedGistVersion> {
  const { head } = await getGistVersions(token, gistId, [], options)
  return head
}

/**
 * Fetch a gist's head plus all requested revisions using a single full-gist
 * `GET /gists/{id}` call to build the authoritative `revision -> committedAt`
 * map. Reuses the head payload when the head revision is requested, paginates
 * `/gists/{id}/commits` if older revisions fall past GitHub's inline history
 * window, and marks any revision absent from history as `missing` without
 * guessing a commit date.
 */
export async function getGistVersions(
  token: string,
  gistId: string,
  revisions: readonly string[],
  options?: Omit<MigrationGitHubOptions, "committedAtByRevision">
): Promise<{
  head: FetchedGistVersion
  versions: Map<string, FetchedGistVersion>
  committedAtByRevision: Map<string, string>
}> {
  const normalizedGistId = gistId.trim().toLowerCase()
  const fallbackUrl = options?.gistUrl?.trim() || defaultGistUrl(normalizedGistId)
  const uniqueRevisions = [...new Set(revisions.map((rev) => rev.trim().toLowerCase()))]
  const versions = new Map<string, FetchedGistVersion>()
  const committedAtByRevision = new Map<string, string>()

  if (!GIST_ID_RE.test(normalizedGistId)) {
    for (const rev of uniqueRevisions) {
      versions.set(rev, { status: "missing", gistUrl: fallbackUrl, revision: rev })
    }
    return {
      head: { status: "missing", gistUrl: fallbackUrl, revision: "" },
      versions,
      committedAtByRevision,
    }
  }

  if (shouldUseMock(options?.fetchImpl)) {
    const failure = consumeMockMigrationFailure("getGistHead")
    if (failure) {
      throw new MigrationGitHubError(failure.message, failure.status)
    }
    const stored = getMockMigrationGist(normalizedGistId)
    const resolvedUrl = options?.gistUrl?.trim() || stored?.gistUrl || fallbackUrl
    if (!stored) {
      for (const rev of uniqueRevisions) {
        versions.set(rev, { status: "missing", gistUrl: resolvedUrl, revision: rev })
      }
      return {
        head: { status: "missing", gistUrl: resolvedUrl, revision: "" },
        versions,
        committedAtByRevision,
      }
    }

    for (const [rev, entry] of stored.revisions) {
      committedAtByRevision.set(rev, entry.committedAt)
    }

    const headEntry = stored.headRevision ? stored.revisions.get(stored.headRevision) : undefined
    const head: FetchedGistVersion = headEntry
      ? {
          status: "fetched",
          gistUrl: resolvedUrl,
          revision: headEntry.revision,
          fileName: headEntry.fileName,
          text: headEntry.text,
          sha256: await sha256Hex(headEntry.text),
          committedAt: headEntry.committedAt,
        }
      : { status: "missing", gistUrl: resolvedUrl, revision: "" }

    for (const rev of uniqueRevisions) {
      if (head.status === "fetched" && head.revision === rev) {
        versions.set(rev, head)
        continue
      }
      if (!isValidGistRevision(rev) || !committedAtByRevision.has(rev)) {
        versions.set(rev, { status: "missing", gistUrl: resolvedUrl, revision: rev })
        continue
      }
      versions.set(
        rev,
        await getGistRevision(token, normalizedGistId, rev, {
          gistUrl: resolvedUrl,
          committedAtByRevision,
        })
      )
    }

    return { head, versions, committedAtByRevision }
  }

  const fetchFn = options?.fetchImpl ?? fetch
  const baseApiUrl = getGitHubApiBaseUrl()
  const url = `${baseApiUrl}/gists/${encodeURIComponent(normalizedGistId)}`
  const response = await fetchFn(url, {
    method: "GET",
    headers: githubHeaders(token),
  })

  if (response.status === 404) {
    for (const rev of uniqueRevisions) {
      versions.set(rev, { status: "missing", gistUrl: fallbackUrl, revision: rev })
    }
    return {
      head: { status: "missing", gistUrl: fallbackUrl, revision: "" },
      versions,
      committedAtByRevision,
    }
  }
  if (!response.ok) {
    throw new MigrationGitHubError(
      `GitHub gist head fetch failed (${response.status}) for ${normalizedGistId}`,
      response.status
    )
  }

  const payload = (await response.json()) as GitHubGistPayload
  const resolvedUrl = options?.gistUrl?.trim() || payload.html_url || fallbackUrl
  for (const [rev, committedAt] of buildCommittedAtByRevision(payload.history)) {
    committedAtByRevision.set(rev, committedAt)
  }

  const validRequested = uniqueRevisions.filter((rev) => isValidGistRevision(rev))
  const hasUnresolvedRequested = () => validRequested.some((rev) => !committedAtByRevision.has(rev))
  if (hasUnresolvedRequested() && (payload.history?.length ?? 0) >= GIST_HISTORY_INLINE_LIMIT) {
    for (let page = 1; page <= MAX_GIST_COMMITS_PAGES && hasUnresolvedRequested(); page += 1) {
      const commitsUrl = `${baseApiUrl}/gists/${encodeURIComponent(normalizedGistId)}/commits?per_page=${GIST_COMMITS_PAGE_SIZE}&page=${page}`
      const commitsResponse = await fetchFn(commitsUrl, {
        method: "GET",
        headers: githubHeaders(token),
      })
      if (commitsResponse.status === 404) break
      if (!commitsResponse.ok) {
        throw new MigrationGitHubError(
          `GitHub gist commits fetch failed (${commitsResponse.status}) for ${normalizedGistId}`,
          commitsResponse.status
        )
      }
      const entries = (await commitsResponse.json()) as GitHubGistHistoryEntry[]
      if (!Array.isArray(entries) || entries.length === 0) break
      for (const [rev, committedAt] of buildCommittedAtByRevision(entries)) {
        if (!committedAtByRevision.has(rev)) {
          committedAtByRevision.set(rev, committedAt)
        }
      }
      if (entries.length < GIST_COMMITS_PAGE_SIZE) break
    }
  }

  const headRevisionRaw = payload.history?.[0]?.version?.trim().toLowerCase() ?? ""
  const head: FetchedGistVersion = isValidGistRevision(headRevisionRaw)
    ? await parseFetchedGistPayload({
        payload,
        gistId: normalizedGistId,
        expectedRevision: headRevisionRaw,
        explicitGistUrl: resolvedUrl,
        explicitCommittedAt: committedAtByRevision.get(headRevisionRaw),
        fetchFn,
      })
    : { status: "missing", gistUrl: resolvedUrl, revision: "" }

  for (const rev of uniqueRevisions) {
    if (!isValidGistRevision(rev) || !committedAtByRevision.has(rev)) {
      versions.set(rev, { status: "missing", gistUrl: resolvedUrl, revision: rev })
      continue
    }
    if (head.status === "fetched" && head.revision === rev) {
      versions.set(rev, head)
      continue
    }
    versions.set(
      rev,
      await getGistRevision(token, normalizedGistId, rev, {
        fetchImpl: fetchFn,
        gistUrl: resolvedUrl,
        committedAtByRevision,
      })
    )
  }

  return { head, versions, committedAtByRevision }
}

async function parseFetchedGistPayload(params: {
  payload: GitHubGistPayload
  gistId: string
  expectedRevision: string
  explicitGistUrl?: string
  explicitCommittedAt?: string
  fetchFn: typeof fetch
}): Promise<FetchedGistVersion> {
  const { payload, gistId, expectedRevision, explicitGistUrl, explicitCommittedAt, fetchFn } =
    params
  const gistUrl = explicitGistUrl?.trim() || payload.html_url || defaultGistUrl(gistId)

  const matchingHistory = payload.history?.find(
    (entry) => entry.version?.trim().toLowerCase() === expectedRevision
  )
  const committedAt =
    canonicalIsoTimestamp(explicitCommittedAt) ??
    canonicalIsoTimestamp(matchingHistory?.committed_at)

  if (!committedAt) {
    return { status: "missing", gistUrl, revision: expectedRevision }
  }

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
