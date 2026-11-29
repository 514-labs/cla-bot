import { parseGistId } from "./gist"
import type { ClaAssistantSignatureRow } from "./parse"

/**
 * Pure planning step of a CLA Assistant migration: given the parsed export
 * rows, the agreement versions fetched from GitHub and the resolved GitHub
 * accounts, decide which versions and signatures are imported and what each
 * person's CLA status will be afterwards. No I/O happens here.
 */

export type GistVersionKey = string

/** `${gistId}:${revision}` (both lower-case). */
export function gistVersionKey(gistId: string, revision: string): GistVersionKey {
  return `${gistId.toLowerCase()}:${revision.toLowerCase()}`
}

export type FetchedGistVersion =
  | {
      status: "fetched"
      gistUrl: string
      revision: string
      fileName: string
      text: string
      sha256: string
      /** When this revision was committed to the gist, ISO 8601. */
      committedAt: string
    }
  | { status: "missing"; gistUrl: string; revision: string }

export type ResolvedAccount = {
  githubUserId: string
  login: string
  name: string
  avatarUrl: string
  /** When the GitHub account was created, ISO 8601. */
  createdAt: string
}

export type ExistingClaBotSigner = {
  githubUserId: string
  login: string
  /** CLA versions this person already signed in CLA Bot for this org. */
  sha256s: string[]
}

export type CurrentChoice = "latest_migrated" | "keep_current"

export type MigrationPlanInput = {
  orgSlug: string
  /** The org's current CLA version in CLA Bot, null when no CLA is saved. */
  orgCurrentSha256: string | null
  rows: ClaAssistantSignatureRow[]
  /** Keyed by `gistVersionKey`. Rows whose key is absent are treated as missing. */
  versions: Map<GistVersionKey, FetchedGistVersion>
  /**
   * The latest revision of every gist in the files. CLA Assistant asks for that
   * revision, so it is a version (possibly with no signers yet) and decides
   * which version becomes current.
   */
  gistHeads: FetchedGistVersion[]
  /** Keyed by lower-case login. `null` means GitHub has no such user. */
  accounts: Map<string, ResolvedAccount | null>
  /** Lower-case login → GitHub id of an existing CLA Bot user row with that login. */
  existingUserIdsByLogin: Map<string, string>
  existingSigners: ExistingClaBotSigner[]
  /** sha256 values the admin unticked. */
  excludedSha256s: Set<string>
  currentChoice: CurrentChoice
}

type PlannedVersion = {
  sha256: string
  text: string
  sources: { gistUrl: string; revision: string; fileName: string }[]
  committedAt: string
  signatureCount: number
  firstSignedAt: string | null
  lastSignedAt: string | null
  excluded: boolean
}

export type MissingVersion = {
  gistUrl: string
  revision: string
  signatureCount: number
}

type SkipReason =
  | "bot_account"
  | "github_user_not_found"
  | "username_belongs_to_other_account"
  | "account_created_after_signature"
  | "revoked"
  | "missing_version"
  | "version_excluded"

type PlannedSignature = {
  sha256: string
  /** Earliest non-revoked date for this person and version. */
  signedAt: string
  repos: string[]
  gistUrl: string
  revision: string
  customFields: Record<string, string>
  /** True when the person already signed this version in CLA Bot; not written again. */
  alreadyInClaBot: boolean
}

type SkippedSignature = {
  gistUrl: string
  revision: string
  signedAt: string
  reason: "revoked" | "missing_version" | "version_excluded"
}

type PlannedPerson = {
  usernameInFile: string
  account: ResolvedAccount | null
  result: "current" | "must_sign_again" | "skipped"
  skipReason: SkipReason | null
  signatures: PlannedSignature[]
  /** Rows of this person that are not imported, with why (also for people who are imported). */
  skippedSignatures: SkippedSignature[]
  newestSha256: string | null
  firstSignedAt: string
}

export type MigrationPlan = {
  versions: PlannedVersion[]
  missingVersions: MissingVersion[]
  people: PlannedPerson[]
  /** The CLA version that is current after import, or null when there is none. */
  newCurrentSha256: string | null
  /** CLA Bot signers who are current today and will be asked to sign again. */
  willSignAgain: { githubUserId: string; login: string }[]
  /** `repo_owner` values in the files that differ from the org slug. */
  foreignRepoOwners: string[]
  counts: {
    signatureRows: number
    people: number
    current: number
    mustSignAgain: number
    skipped: number
    signaturesToWrite: number
  }
}

type Draft = {
  usernameInFile: string
  login: string
  rows: ClaAssistantSignatureRow[]
}

export function planMigration(input: MigrationPlanInput): MigrationPlan {
  const versionsBySha = new Map<string, PlannedVersion>()
  const missingByKey = new Map<GistVersionKey, MissingVersion>()

  const versionOf = (row: ClaAssistantSignatureRow) => {
    const key = rowVersionKey(row)
    return key ? input.versions.get(key) : undefined
  }

  for (const row of input.rows) {
    const version = versionOf(row)
    if (!version || version.status === "missing") {
      const key = rowVersionKey(row) ?? `${row.gistUrl}:${row.gistVersion}`
      const missing = missingByKey.get(key) ?? {
        gistUrl: row.gistUrl,
        revision: row.gistVersion,
        signatureCount: 0,
      }
      missing.signatureCount += 1
      missingByKey.set(key, missing)
      continue
    }
    const planned = versionsBySha.get(version.sha256) ?? {
      sha256: version.sha256,
      text: version.text,
      sources: [],
      committedAt: version.committedAt,
      signatureCount: 0,
      firstSignedAt: row.signedAt,
      lastSignedAt: row.signedAt,
      excluded: input.excludedSha256s.has(version.sha256),
    }
    if (
      !planned.sources.some(
        (source) => source.gistUrl === version.gistUrl && source.revision === version.revision
      )
    ) {
      planned.sources.push({
        gistUrl: version.gistUrl,
        revision: version.revision,
        fileName: version.fileName,
      })
    }
    if (version.committedAt > planned.committedAt) planned.committedAt = version.committedAt
    planned.signatureCount += 1
    if (!planned.firstSignedAt || row.signedAt < planned.firstSignedAt) {
      planned.firstSignedAt = row.signedAt
    }
    if (!planned.lastSignedAt || row.signedAt > planned.lastSignedAt) {
      planned.lastSignedAt = row.signedAt
    }
    versionsBySha.set(version.sha256, planned)
  }

  for (const head of input.gistHeads) {
    if (head.status !== "fetched") continue
    const planned = versionsBySha.get(head.sha256) ?? {
      sha256: head.sha256,
      text: head.text,
      sources: [],
      committedAt: head.committedAt,
      signatureCount: 0,
      firstSignedAt: null,
      lastSignedAt: null,
      excluded: input.excludedSha256s.has(head.sha256),
    }
    if (
      !planned.sources.some(
        (source) => source.gistUrl === head.gistUrl && source.revision === head.revision
      )
    ) {
      planned.sources.push({
        gistUrl: head.gistUrl,
        revision: head.revision,
        fileName: head.fileName,
      })
    }
    if (head.committedAt > planned.committedAt) planned.committedAt = head.committedAt
    versionsBySha.set(head.sha256, planned)
  }

  const versions = [...versionsBySha.values()].sort((a, b) =>
    b.committedAt.localeCompare(a.committedAt)
  )
  const latestIncluded = versions.find((version) => !version.excluded) ?? null
  const newCurrentSha256 =
    input.orgCurrentSha256 && input.currentChoice === "keep_current"
      ? input.orgCurrentSha256
      : (latestIncluded?.sha256 ?? input.orgCurrentSha256)

  const existingByGithubId = new Map(
    input.existingSigners.map((signer) => [signer.githubUserId, new Set(signer.sha256s)])
  )

  const drafts = new Map<string, Draft>()
  for (const row of input.rows) {
    const login = row.userName.trim().toLowerCase()
    const draft = drafts.get(login) ?? { usernameInFile: row.userName.trim(), login, rows: [] }
    draft.rows.push(row)
    drafts.set(login, draft)
  }

  const people: PlannedPerson[] = []
  for (const draft of drafts.values()) {
    people.push(
      planPerson(draft, input, versionOf, versionsBySha, existingByGithubId, newCurrentSha256)
    )
  }
  people.sort((a, b) => a.usernameInFile.localeCompare(b.usernameInFile))

  const migratedShasByGithubId = new Map<string, Set<string>>()
  for (const person of people) {
    if (person.result === "skipped" || !person.account) continue
    migratedShasByGithubId.set(
      person.account.githubUserId,
      new Set(person.signatures.map((signature) => signature.sha256))
    )
  }

  const willSignAgain =
    input.orgCurrentSha256 && newCurrentSha256 && newCurrentSha256 !== input.orgCurrentSha256
      ? input.existingSigners
          .filter((signer) => signer.sha256s.includes(input.orgCurrentSha256 as string))
          .filter(
            (signer) =>
              !signer.sha256s.includes(newCurrentSha256) &&
              !migratedShasByGithubId.get(signer.githubUserId)?.has(newCurrentSha256)
          )
          .map((signer) => ({ githubUserId: signer.githubUserId, login: signer.login }))
          .sort((a, b) => a.login.localeCompare(b.login))
      : []

  const orgSlug = input.orgSlug.toLowerCase()
  const foreignRepoOwners = [
    ...new Set(
      input.rows
        .map((row) => row.repoOwner.trim())
        .filter((owner) => owner.length > 0 && owner.toLowerCase() !== orgSlug)
    ),
  ].sort()

  const counted = (result: PlannedPerson["result"]) =>
    people.filter((person) => person.result === result).length

  return {
    versions,
    missingVersions: [...missingByKey.values()],
    people,
    newCurrentSha256,
    willSignAgain,
    foreignRepoOwners,
    counts: {
      signatureRows: input.rows.length,
      people: people.length,
      current: counted("current"),
      mustSignAgain: counted("must_sign_again"),
      skipped: counted("skipped"),
      signaturesToWrite: people
        .filter((person) => person.result !== "skipped")
        .reduce(
          (total, person) =>
            total + person.signatures.filter((signature) => !signature.alreadyInClaBot).length,
          0
        ),
    },
  }
}

function planPerson(
  draft: Draft,
  input: MigrationPlanInput,
  versionOf: (row: ClaAssistantSignatureRow) => FetchedGistVersion | undefined,
  versionsBySha: Map<string, PlannedVersion>,
  existingByGithubId: Map<string, Set<string>>,
  newCurrentSha256: string | null
): PlannedPerson {
  const account = input.accounts.get(draft.login) ?? null
  const firstSignedAt = draft.rows.reduce(
    (earliest, row) => (row.signedAt < earliest ? row.signedAt : earliest),
    draft.rows[0]?.signedAt ?? ""
  )
  const skippedSignatures: SkippedSignature[] = []
  for (const row of draft.rows) {
    const version = versionOf(row)
    const reason =
      row.revokedAt !== null
        ? "revoked"
        : version?.status !== "fetched"
          ? "missing_version"
          : versionsBySha.get(version.sha256)?.excluded
            ? "version_excluded"
            : null
    if (reason) {
      skippedSignatures.push({
        gistUrl: row.gistUrl,
        revision: row.gistVersion,
        signedAt: row.signedAt,
        reason,
      })
    }
  }
  const skipped = (skipReason: SkipReason): PlannedPerson => ({
    usernameInFile: draft.usernameInFile,
    account,
    result: "skipped",
    skipReason,
    signatures: [],
    skippedSignatures,
    newestSha256: null,
    firstSignedAt,
  })

  if (draft.login.endsWith("[bot]")) return skipped("bot_account")
  if (!account) return skipped("github_user_not_found")
  const existingId = input.existingUserIdsByLogin.get(draft.login)
  if (existingId !== undefined && existingId !== account.githubUserId) {
    return skipped("username_belongs_to_other_account")
  }

  const live = draft.rows.filter((row) => row.revokedAt === null)
  if (live.length === 0) return skipped("revoked")
  if (live.some((row) => account.createdAt > row.signedAt)) {
    return skipped("account_created_after_signature")
  }

  const fetched = live.filter((row) => versionOf(row)?.status === "fetched")
  if (fetched.length === 0) return skipped("missing_version")
  const included = fetched.filter((row) => {
    const version = versionOf(row)
    return version?.status === "fetched" && !versionsBySha.get(version.sha256)?.excluded
  })
  if (included.length === 0) return skipped("version_excluded")

  const existing = existingByGithubId.get(account.githubUserId) ?? new Set<string>()
  const bySha = new Map<string, PlannedSignature>()
  for (const row of included) {
    const version = versionOf(row)
    if (version?.status !== "fetched") continue
    const signature = bySha.get(version.sha256)
    const repo = [row.repoOwner, row.repoName].filter(Boolean).join("/")
    if (!signature) {
      bySha.set(version.sha256, {
        sha256: version.sha256,
        signedAt: row.signedAt,
        repos: repo ? [repo] : [],
        gistUrl: row.gistUrl,
        revision: row.gistVersion,
        customFields: row.customFields,
        alreadyInClaBot: existing.has(version.sha256),
      })
      continue
    }
    if (repo && !signature.repos.includes(repo)) signature.repos.push(repo)
    if (row.signedAt < signature.signedAt) {
      signature.signedAt = row.signedAt
      signature.gistUrl = row.gistUrl
      signature.revision = row.gistVersion
      signature.customFields = row.customFields
    }
  }

  const signatures = [...bySha.values()].sort((a, b) => a.signedAt.localeCompare(b.signedAt))
  const newest = signatures[signatures.length - 1] ?? null
  const isCurrent =
    newCurrentSha256 !== null && (bySha.has(newCurrentSha256) || existing.has(newCurrentSha256))

  return {
    usernameInFile: draft.usernameInFile,
    account,
    result: isCurrent ? "current" : "must_sign_again",
    skipReason: null,
    signatures,
    skippedSignatures,
    newestSha256: newest?.sha256 ?? null,
    firstSignedAt,
  }
}

function rowVersionKey(row: ClaAssistantSignatureRow): GistVersionKey | null {
  const gistId = parseGistId(row.gistUrl)
  if (!gistId) return null
  return gistVersionKey(gistId, row.gistVersion.trim())
}
