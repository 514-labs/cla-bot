/**
 * Pure and step-level helpers shared by the CLA Assistant migration workflows
 * (`analyze`, `import`, `catch-up`) and synchronous re-planning in the service
 * layer.
 */

import type {
  AnalysisPersonInput,
  AnalysisVersionInput,
  MigratedArchiveInput,
  MigratedSignatureInput,
  MigratedUserInput,
  MigrationFile,
  OrgMigration,
  OrgMigrationPersonRow,
  OrgMigrationVersionRow,
} from "@/lib/db/migration-queries"
import { getUserById } from "@/lib/db/queries"
import { getMigrationFileStore } from "@/lib/migration/file-store"
import { parseGistId } from "./gist"
import { getGistVersions, getUsersByLogin } from "./github"
import { type ClaAssistantSignatureRow, parseClaAssistantExport } from "./parse"
import {
  type CurrentChoice,
  type ExistingClaBotSigner,
  type FetchedGistVersion,
  type GistVersionKey,
  gistVersionKey,
  type MigrationPlan,
  type MigrationPlanInput,
  type ResolvedAccount,
} from "./plan"

export const ANALYSIS_EXPIRY_MS = 14 * 24 * 60 * 60 * 1000

export type MigrationSelection = {
  excludedSha256s: string[]
  currentChoice: CurrentChoice
}

type StoredVersionSource = {
  gistUrl: string
  revision: string
  fileName?: string
  isHead?: boolean
}

type StoredPlannedSignature = {
  sha256: string
  signedAt: string
  repos: string[]
  gistUrl: string
  revision: string
  customFields: Record<string, string>
  alreadyInClaBot?: boolean
}

export type AuditActor = {
  userId: string
  githubId: string | null
  githubUsername: string | null
}

export function normalizeSelection(
  raw: Record<string, unknown> | null | undefined
): MigrationSelection {
  const excludedRaw = raw?.excludedSha256s
  const excludedSha256s = Array.isArray(excludedRaw)
    ? excludedRaw.filter((value): value is string => typeof value === "string" && value.length > 0)
    : []
  const currentChoice: CurrentChoice =
    raw?.currentChoice === "keep_current" ? "keep_current" : "latest_migrated"
  return { excludedSha256s, currentChoice }
}

/** Read and parse staged migration export files from the file store. */
export async function readAndParseMigrationFiles(
  files: readonly MigrationFile[]
): Promise<ClaAssistantSignatureRow[]> {
  if (files.length === 0) {
    throw new Error("No CLA Assistant export files have been uploaded for this migration.")
  }

  const store = getMigrationFileStore()
  const decoder = new TextDecoder("utf-8")
  const rows: ClaAssistantSignatureRow[] = []

  for (const file of files) {
    const { bytes } = await store.read(file.pathname)
    const content = decoder.decode(bytes)
    const parsed = parseClaAssistantExport(file.name, content)
    if (!parsed.ok) {
      throw new Error(parsed.error)
    }
    rows.push(...parsed.rows)
  }

  return rows
}

/**
 * Fetch every referenced gist's head plus all signed revisions using one
 * full-gist fetch per unique gist. Returns plain serializable arrays suitable
 * for Workflow SDK step boundaries.
 */
export async function fetchGistsForRows(
  token: string,
  rows: readonly ClaAssistantSignatureRow[]
): Promise<{
  versions: Array<[GistVersionKey, FetchedGistVersion]>
  gistHeads: FetchedGistVersion[]
}> {
  const byGistId = new Map<string, { gistUrl: string; revisions: Set<string> }>()

  for (const row of rows) {
    const gistId = parseGistId(row.gistUrl)
    if (!gistId) continue
    const entry = byGistId.get(gistId) ?? {
      gistUrl: row.gistUrl.trim(),
      revisions: new Set<string>(),
    }
    entry.revisions.add(row.gistVersion.trim().toLowerCase())
    byGistId.set(gistId, entry)
  }

  const versions = new Map<GistVersionKey, FetchedGistVersion>()
  const gistHeads: FetchedGistVersion[] = []

  for (const [gistId, { gistUrl, revisions }] of byGistId) {
    const fetched = await getGistVersions(token, gistId, [...revisions], { gistUrl })
    gistHeads.push(fetched.head)
    for (const [revision, version] of fetched.versions) {
      versions.set(gistVersionKey(gistId, revision), version)
    }
  }

  return {
    versions: [...versions.entries()],
    gistHeads,
  }
}

/** Resolve all unique usernames from export rows via batched GraphQL lookups. */
export async function resolveAccountsForRows(
  token: string,
  rows: readonly ClaAssistantSignatureRow[]
): Promise<Array<[string, ResolvedAccount | null]>> {
  const uniqueUserNames = [...new Set(rows.map((row) => row.userName.trim()))]
  const resolved = await getUsersByLogin(token, uniqueUserNames)
  return [...resolved.entries()]
}

/** Convert planned fetched + missing versions into `org_migration_versions` rows. */
export function plannedVersionsToRows(
  plan: MigrationPlan,
  gistHeads: readonly FetchedGistVersion[] = []
): AnalysisVersionInput[] {
  const headKeys = new Set<GistVersionKey>()
  for (const head of gistHeads) {
    if (head.status !== "fetched") continue
    const gistId = parseGistId(head.gistUrl)
    if (gistId) {
      headKeys.add(gistVersionKey(gistId, head.revision))
    }
  }

  return [
    ...plan.versions.map(
      (version): AnalysisVersionInput => ({
        sha256: version.sha256,
        claText: version.text,
        sources: version.sources.map((source) => {
          const gistId = parseGistId(source.gistUrl)
          const isHead = gistId ? headKeys.has(gistVersionKey(gistId, source.revision)) : false
          return {
            gistUrl: source.gistUrl,
            revision: source.revision,
            fileName: source.fileName,
            ...(isHead ? { isHead: true } : {}),
          }
        }),
        status: "fetched",
        committedAt: version.committedAt,
        signatureCount: version.signatureCount,
        firstSignedAt: version.firstSignedAt,
        lastSignedAt: version.lastSignedAt,
      })
    ),
    ...plan.missingVersions.map(
      (missing): AnalysisVersionInput => ({
        sha256: null,
        claText: null,
        sources: [{ gistUrl: missing.gistUrl, revision: missing.revision }],
        status: "missing",
        committedAt: null,
        signatureCount: missing.signatureCount,
        firstSignedAt: null,
        lastSignedAt: null,
      })
    ),
  ]
}

/** Convert planned people into `org_migration_people` rows. */
export function plannedPeopleToRows(plan: MigrationPlan): AnalysisPersonInput[] {
  return plan.people.map((person) => ({
    usernameInFile: person.usernameInFile,
    githubUserId: person.account?.githubUserId ?? null,
    githubLogin: person.account?.login ?? null,
    githubCreatedAt: person.account?.createdAt ?? null,
    name: person.account?.name ?? null,
    avatarUrl: person.account?.avatarUrl ?? null,
    result: person.result,
    skipReason: person.skipReason,
    newestSha256: person.newestSha256,
    signatures: person.signatures as unknown as Record<string, unknown>[],
    firstSignedAt: person.firstSignedAt || null,
  }))
}

/**
 * Convert a `MigrationPlan` and fetched gist heads into the rows persisted by
 * `saveAnalysis`, preserving enough metadata (including 0-signature heads,
 * missing revisions, and resolved account fields) to rebuild the plan later
 * without calling GitHub.
 */
export function buildAnalysisRowsFromPlan(
  plan: MigrationPlan,
  gistHeads: readonly FetchedGistVersion[]
): {
  versions: AnalysisVersionInput[]
  people: AnalysisPersonInput[]
  counts: Record<string, unknown>
} {
  const versions = plannedVersionsToRows(plan, gistHeads)
  const people = plannedPeopleToRows(plan)

  const counts: Record<string, unknown> = {
    ...plan.counts,
    fetchedVersions: plan.versions.length,
    missingVersions: plan.missingVersions.length,
    newCurrentSha256: plan.newCurrentSha256,
    willSignAgainCount: plan.willSignAgain.length,
    willSignAgain: plan.willSignAgain,
    foreignRepoOwners: plan.foreignRepoOwners,
  }

  return { versions, people, counts }
}

/**
 * Rebuild a `MigrationPlanInput` synchronously from stored DB analysis rows
 * (`org_migration_versions`, `org_migration_people`) and parsed export rows —
 * requiring zero GitHub API calls when the admin unticks a version or changes
 * `currentChoice`.
 */
export function buildPlanInputFromStored(params: {
  rows: ClaAssistantSignatureRow[]
  versions: OrgMigrationVersionRow[]
  people: OrgMigrationPersonRow[]
  existingSigners: ExistingClaBotSigner[]
  existingUserIdsByLogin: Map<string, string>
  orgSlug: string
  orgCurrentSha256: string | null
  selection: MigrationSelection
}): MigrationPlanInput {
  const versionsMap = new Map<GistVersionKey, FetchedGistVersion>()
  const gistHeads: FetchedGistVersion[] = []

  for (const row of params.versions) {
    const sources = parseStoredSources(row.sources)
    if (row.status === "fetched" && row.sha256 && row.claText !== null && row.committedAt) {
      let addedHeadForRow = false
      for (const source of sources) {
        const fetched: FetchedGistVersion = {
          status: "fetched",
          gistUrl: source.gistUrl,
          revision: source.revision,
          fileName: source.fileName ?? "",
          text: row.claText,
          sha256: row.sha256,
          committedAt: row.committedAt,
        }
        const gistId = parseGistId(source.gistUrl)
        if (gistId && source.revision) {
          versionsMap.set(gistVersionKey(gistId, source.revision), fetched)
        }
        if (source.isHead) {
          gistHeads.push(fetched)
          addedHeadForRow = true
        }
      }
      // Preserve 0-signature fetched versions (gist heads with no signers) even
      // if stored sources didn't carry an explicit `isHead` flag.
      if (!addedHeadForRow && row.signatureCount === 0 && sources.length > 0) {
        const primary = sources[0]
        gistHeads.push({
          status: "fetched",
          gistUrl: primary.gistUrl,
          revision: primary.revision,
          fileName: primary.fileName ?? "",
          text: row.claText,
          sha256: row.sha256,
          committedAt: row.committedAt,
        })
      }
      continue
    }

    for (const source of sources) {
      const gistId = parseGistId(source.gistUrl)
      if (gistId && source.revision) {
        versionsMap.set(gistVersionKey(gistId, source.revision), {
          status: "missing",
          gistUrl: source.gistUrl,
          revision: source.revision,
        })
      }
    }
  }

  const accounts = new Map<string, ResolvedAccount | null>()
  for (const person of params.people) {
    const key = person.usernameInFile.trim().toLowerCase()
    if (person.githubUserId !== null) {
      accounts.set(key, {
        githubUserId: person.githubUserId,
        login: person.githubLogin ?? person.usernameInFile,
        name: person.name ?? person.githubLogin ?? person.usernameInFile,
        avatarUrl: person.avatarUrl ?? "",
        createdAt: person.githubCreatedAt ?? "",
      })
    } else {
      accounts.set(key, null)
    }
  }

  return {
    orgSlug: params.orgSlug,
    orgCurrentSha256: params.orgCurrentSha256,
    rows: params.rows,
    versions: versionsMap,
    gistHeads,
    accounts,
    existingUserIdsByLogin: params.existingUserIdsByLogin,
    existingSigners: params.existingSigners,
    excludedSha256s: new Set(params.selection.excludedSha256s),
    currentChoice: params.selection.currentChoice,
  }
}

function parseStoredSources(raw: unknown): StoredVersionSource[] {
  if (!Array.isArray(raw)) return []
  const sources: StoredVersionSource[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue
    const record = entry as Record<string, unknown>
    const gistUrl = typeof record.gistUrl === "string" ? record.gistUrl : ""
    const revision = typeof record.revision === "string" ? record.revision : ""
    if (!gistUrl && !revision) continue
    sources.push({
      gistUrl,
      revision,
      ...(typeof record.fileName === "string" ? { fileName: record.fileName } : {}),
      ...(record.isHead === true ? { isHead: true } : {}),
    })
  }
  return sources
}

function parseStoredSignatures(raw: unknown): StoredPlannedSignature[] {
  if (!Array.isArray(raw)) return []
  const signatures: StoredPlannedSignature[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue
    const record = entry as Record<string, unknown>
    if (typeof record.sha256 !== "string" || typeof record.signedAt !== "string") continue
    signatures.push({
      sha256: record.sha256,
      signedAt: record.signedAt,
      repos: Array.isArray(record.repos)
        ? record.repos.filter((repo): repo is string => typeof repo === "string")
        : [],
      gistUrl: typeof record.gistUrl === "string" ? record.gistUrl : "",
      revision: typeof record.revision === "string" ? record.revision : "",
      customFields:
        record.customFields && typeof record.customFields === "object"
          ? (record.customFields as Record<string, string>)
          : {},
      alreadyInClaBot: record.alreadyInClaBot === true,
    })
  }
  return signatures
}

export type PendingSignatureForImport = Omit<MigratedSignatureInput, "userId">

/**
 * Derive idempotent users, archives, signatures, and current-CLA update from a
 * migration's persisted analysis rows and confirmed selection.
 */
export function buildImportPayloads(params: {
  org: { claText: string; claTextSha256: string | null }
  migration: OrgMigration
  versions: OrgMigrationVersionRow[]
  people: OrgMigrationPersonRow[]
  nowIso?: string
}): {
  usersToEnsure: MigratedUserInput[]
  archivesToInsert: MigratedArchiveInput[]
  signaturesToInsert: PendingSignatureForImport[]
  targetCurrentCla: { claText: string; claSha256: string } | null
  postImportClaSha256: string | null
  previousClaSnapshot: { previousClaText: string; previousClaSha256: string | null } | null
} {
  const selection = normalizeSelection(params.migration.selection)
  const excluded = new Set(selection.excludedSha256s)
  const fallbackNow = params.nowIso ?? new Date().toISOString()

  const includedVersions = params.versions
    .filter(
      (version): version is OrgMigrationVersionRow & { sha256: string; claText: string } =>
        version.status === "fetched" &&
        version.sha256 !== null &&
        version.claText !== null &&
        !excluded.has(version.sha256)
    )
    .sort((a, b) => (b.committedAt ?? "").localeCompare(a.committedAt ?? ""))

  const archivesToInsert: MigratedArchiveInput[] = includedVersions.map((version) => {
    const firstSource = parseStoredSources(version.sources)[0]
    return {
      sha256: version.sha256,
      claText: version.claText,
      createdAt: version.firstSignedAt ?? version.committedAt ?? fallbackNow,
      sourceGistUrl: firstSource?.gistUrl ?? null,
      sourceGistRevision: firstSource?.revision ?? null,
    }
  })

  const includedShas = new Set(includedVersions.map((version) => version.sha256))
  const usersByGithubId = new Map<string, MigratedUserInput>()
  const signaturesToInsert: PendingSignatureForImport[] = []

  for (const person of params.people) {
    if (person.result === "skipped" || !person.githubUserId) continue
    const login = person.githubLogin ?? person.usernameInFile
    const name = person.name ?? login
    const avatarUrl = person.avatarUrl ?? ""

    const eligibleSignatures = parseStoredSignatures(person.signatures).filter(
      (signature) => !signature.alreadyInClaBot && includedShas.has(signature.sha256)
    )
    if (eligibleSignatures.length === 0) continue

    if (!usersByGithubId.has(person.githubUserId)) {
      usersByGithubId.set(person.githubUserId, {
        githubUserId: person.githubUserId,
        login,
        name,
        avatarUrl,
      })
    }

    for (const signature of eligibleSignatures) {
      signaturesToInsert.push({
        githubUserId: person.githubUserId,
        githubUsername: login,
        name,
        avatarUrl,
        claSha256: signature.sha256,
        signedAt: signature.signedAt,
        sourceMetadata: {
          repos: signature.repos,
          gistUrl: signature.gistUrl,
          revision: signature.revision,
          customFields: signature.customFields,
        },
      })
    }
  }

  // On retry from `import_failed`, `previousClaSha256` preserves what the org
  // had before attempt 1 (even if attempt 1 already updated `organizations`).
  const hasSnapshot =
    params.migration.previousClaText !== null || params.migration.previousClaSha256 !== null
  const preImportSha = hasSnapshot ? params.migration.previousClaSha256 : params.org.claTextSha256
  const previousClaSnapshot = hasSnapshot
    ? null
    : {
        previousClaText: params.org.claText,
        previousClaSha256: params.org.claTextSha256,
      }

  const latestIncluded = includedVersions[0] ?? null
  const keepCurrent = Boolean(preImportSha) && selection.currentChoice === "keep_current"
  const targetVersion = keepCurrent ? null : latestIncluded
  const targetCurrentCla =
    targetVersion && targetVersion.sha256 !== preImportSha
      ? { claText: targetVersion.claText, claSha256: targetVersion.sha256 }
      : null
  const postImportClaSha256 = targetVersion ? targetVersion.sha256 : preImportSha

  return {
    usersToEnsure: [...usersByGithubId.values()],
    archivesToInsert,
    signaturesToInsert,
    targetCurrentCla,
    postImportClaSha256,
    previousClaSnapshot,
  }
}

export async function loadAuditActor(userId: string): Promise<AuditActor> {
  const user = await getUserById(userId)
  return {
    userId,
    githubId: user?.githubId ?? null,
    githubUsername: user?.githubUsername ?? null,
  }
}
