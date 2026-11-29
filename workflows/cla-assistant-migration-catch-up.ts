import { and, eq, sql } from "drizzle-orm"
import { start } from "workflow/api"
import { getAppBaseUrl } from "@/lib/cla/signing"
import { ensureDbReady } from "@/lib/db"
import { trackWorkflowRun } from "@/lib/deferred-writes"
import { orgMigrations } from "@/lib/db/schema"
import {
  ensureMigratedUsers,
  getExistingSignersForOrg,
  getMigrationForOrg,
  getUserGithubIdsByLogin,
  insertMigratedArchives,
  insertMigratedSignatures,
  listMigrationVersions,
  type MigratedArchiveInput,
  type MigratedUserInput,
  type MigrationFile,
  transitionMigration,
} from "@/lib/db/migration-queries"
import { createAuditEvent, getArchivesByOrg, getOrganizationById } from "@/lib/db/queries"
import { getMigrationGitHubToken } from "@/lib/migration/cla-assistant/github"
import type { ClaAssistantSignatureRow } from "@/lib/migration/cla-assistant/parse"
import {
  type FetchedGistVersion,
  type GistVersionKey,
  type MissingVersion,
  planMigration,
  type ResolvedAccount,
} from "@/lib/migration/cla-assistant/plan"
import {
  type AuditActor,
  fetchGistsForRows,
  loadAuditActor,
  type PendingSignatureForImport,
  readAndParseMigrationFiles,
  resolveAccountsForRows,
} from "@/lib/migration/cla-assistant/workflow-steps"
import { runClaRecheckWorkflow } from "@/workflows/cla-recheck"

const CATCH_UP_BATCH_SIZE = 500

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let offset = 0; offset < items.length; offset += size) {
    chunks.push(items.slice(offset, offset + size))
  }
  return chunks
}

export type MigrationCatchUpWorkflowInput = {
  orgId: string
  migrationId: string
  files: MigrationFile[]
  acknowledgedMissingVersions: boolean
  appBaseUrl?: string
  actor?: AuditActor
}

type CatchUpNewVersionSummary = {
  sha256: string
  sources: { gistUrl: string; revision: string; fileName: string }[]
  committedAt: string
  signers: string[]
}

type CatchUpSummary = {
  status: "completed" | "needs_acknowledgment"
  importedSignatures: number
  newVersions: CatchUpNewVersionSummary[]
  missingVersions: MissingVersion[]
  skippedDueToMissingVersion: string[]
  recheckRunId: string | null
  completedAt: string | null
}

export type MigrationCatchUpWorkflowResult =
  | {
      status: "completed" | "needs_acknowledgment"
      summary: CatchUpSummary
    }
  | {
      status: "skipped"
    }
  | {
      status: "failed"
      error: string
    }

export async function runMigrationCatchUpWorkflow(
  input: MigrationCatchUpWorkflowInput
): Promise<MigrationCatchUpWorkflowResult> {
  "use workflow"

  let actor: AuditActor | null = input.actor ?? null
  let finalized: { transitioned: boolean; summary: CatchUpSummary }

  try {
    const context = await loadCatchUpContextStep(input.orgId, input.migrationId, input.actor)
    if (!context.ok) {
      return { status: "skipped" }
    }
    actor = context.actor

    const rows = await parseCatchUpFilesStep(input.files)
    const gists = await fetchCatchUpGistsStep(context.token, rows)
    const accounts = await resolveCatchUpAccountsStep(context.token, rows)

    const planned = await planCatchUpStep({
      orgId: input.orgId,
      migrationId: input.migrationId,
      rows,
      versions: gists.versions,
      gistHeads: gists.gistHeads,
      accounts,
      acknowledgedMissingVersions: input.acknowledgedMissingVersions,
    })

    if (planned.needsAcknowledgment) {
      const summary: CatchUpSummary = {
        status: "needs_acknowledgment",
        importedSignatures: 0,
        newVersions: [],
        missingVersions: planned.missingVersions,
        skippedDueToMissingVersion: planned.skippedDueToMissingVersion,
        recheckRunId: null,
        completedAt: null,
      }
      await recordCatchUpNeedsAckStep({
        orgId: input.orgId,
        migrationId: input.migrationId,
        summary,
      })
      return { status: "needs_acknowledgment", summary }
    }

    const userIdByGithubId: Record<string, string> = {}
    for (const userBatch of chunk(planned.usersToEnsure, CATCH_UP_BATCH_SIZE)) {
      const resolved = await ensureCatchUpUsersBatchStep(userBatch)
      Object.assign(userIdByGithubId, resolved)
    }

    await insertCatchUpArchivesStep(input.orgId, input.migrationId, planned.archivesToInsert)

    let importedSignatures = 0
    for (const sigBatch of chunk(planned.signaturesToInsert, CATCH_UP_BATCH_SIZE)) {
      importedSignatures += await insertCatchUpSignaturesBatchStep({
        orgId: input.orgId,
        migrationId: input.migrationId,
        migratedAt: planned.nowIso,
        signatures: sigBatch,
        userIdByGithubId,
      })
    }

    const recheck = await startCatchUpRecheckStep({
      orgId: input.orgId,
      migrationId: input.migrationId,
      appBaseUrl: input.appBaseUrl,
      actor,
    })
    if (!recheck.ok) {
      return { status: "skipped" }
    }

    finalized = await finalizeCatchUpStep({
      orgId: input.orgId,
      migrationId: input.migrationId,
      importedSignatures,
      newVersions: planned.newVersions,
      missingVersions: planned.missingVersions,
      skippedDueToMissingVersion: planned.skippedDueToMissingVersion,
      recheckRunId: recheck.recheckRunId,
      completedAt: planned.nowIso,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown migration catch-up failure"
    const failed = await failCatchUpStep({
      orgId: input.orgId,
      migrationId: input.migrationId,
      error: message,
      actor,
    })
    if (failed.transitioned) {
      try {
        await recordCatchUpFailedAuditStep({
          orgId: input.orgId,
          migrationId: input.migrationId,
          error: message,
          actor: failed.actor,
        })
      } catch (auditError) {
        console.error("[migration] failed to record migration.catch_up_failed audit:", auditError)
      }
    }
    return { status: "failed", error: message }
  }

  if (!finalized.transitioned) {
    return { status: "skipped" }
  }

  try {
    await recordCatchUpAuditStep({
      orgId: input.orgId,
      migrationId: input.migrationId,
      summary: finalized.summary,
      actor,
    })
  } catch (auditError) {
    console.error("[migration] failed to record migration.caught_up audit:", auditError)
  }

  return { status: "completed", summary: finalized.summary }
}

async function loadCatchUpContextStep(
  orgId: string,
  migrationId: string,
  inputActor?: AuditActor
): Promise<{ ok: false } | { ok: true; token: string; actor: AuditActor }> {
  "use step"

  const [org, migration] = await Promise.all([
    getOrganizationById(orgId),
    getMigrationForOrg(orgId, migrationId),
  ])
  if (!org || !migration || migration.status !== "catching_up") {
    return { ok: false }
  }

  const actor = inputActor ?? (await loadAuditActor(migration.createdByUserId))
  const token = await getMigrationGitHubToken(migration.createdByUserId)
  if (!token) {
    throw new Error("Your GitHub session needs to be refreshed before running catch-up.")
  }

  return { ok: true, token, actor }
}

async function parseCatchUpFilesStep(files: MigrationFile[]): Promise<ClaAssistantSignatureRow[]> {
  "use step"
  return readAndParseMigrationFiles(files)
}

async function fetchCatchUpGistsStep(
  token: string,
  rows: ClaAssistantSignatureRow[]
): Promise<{
  versions: Array<[GistVersionKey, FetchedGistVersion]>
  gistHeads: FetchedGistVersion[]
}> {
  "use step"
  return fetchGistsForRows(token, rows)
}

async function resolveCatchUpAccountsStep(
  token: string,
  rows: ClaAssistantSignatureRow[]
): Promise<Array<[string, ResolvedAccount | null]>> {
  "use step"
  return resolveAccountsForRows(token, rows)
}

async function planCatchUpStep(params: {
  orgId: string
  migrationId: string
  rows: ClaAssistantSignatureRow[]
  versions: Array<[GistVersionKey, FetchedGistVersion]>
  gistHeads: FetchedGistVersion[]
  accounts: Array<[string, ResolvedAccount | null]>
  acknowledgedMissingVersions: boolean
}): Promise<{
  needsAcknowledgment: boolean
  nowIso: string
  usersToEnsure: MigratedUserInput[]
  archivesToInsert: MigratedArchiveInput[]
  signaturesToInsert: PendingSignatureForImport[]
  newVersions: CatchUpNewVersionSummary[]
  missingVersions: MissingVersion[]
  skippedDueToMissingVersion: string[]
}> {
  "use step"

  const org = await getOrganizationById(params.orgId)
  if (!org) {
    throw new Error(`Organization "${params.orgId}" not found during catch-up.`)
  }

  const uniqueLogins = [...new Set(params.rows.map((row) => row.userName.trim().toLowerCase()))]
  const [existingSigners, existingUserIdsByLogin, existingArchives, initialVersions] =
    await Promise.all([
      getExistingSignersForOrg(params.orgId),
      getUserGithubIdsByLogin(uniqueLogins),
      getArchivesByOrg(params.orgId),
      listMigrationVersions(params.migrationId),
    ])

  const plan = planMigration({
    orgSlug: org.githubOrgSlug,
    orgCurrentSha256: org.claTextSha256,
    rows: params.rows,
    versions: new Map(params.versions),
    gistHeads: params.gistHeads,
    accounts: new Map(params.accounts),
    existingUserIdsByLogin,
    existingSigners,
    excludedSha256s: new Set(),
    // Catch-up archives new gist revisions without ever changing the org's current CLA.
    currentChoice: "keep_current",
  })

  const nowIso = new Date().toISOString()
  const skippedDueToMissingVersion = plan.people
    .filter((person) => person.skipReason === "missing_version")
    .map((person) => person.usernameInFile)

  if (plan.missingVersions.length > 0 && !params.acknowledgedMissingVersions) {
    return {
      needsAcknowledgment: true,
      nowIso,
      usersToEnsure: [],
      archivesToInsert: [],
      signaturesToInsert: [],
      newVersions: [],
      missingVersions: plan.missingVersions,
      skippedDueToMissingVersion,
    }
  }

  // Versions that already existed before catch-up: any CLA Bot archive from
  // before this migration, plus versions that were part of the initial import.
  // Archives written by an earlier failed catch-up attempt (same migrationId,
  // not in initialVersions) are excluded here so retries still report them.
  const initialVersionShas = new Set(
    initialVersions
      .map((version) => version.sha256)
      .filter((sha): sha is string => typeof sha === "string" && sha.length > 0)
  )
  const preCatchUpArchiveShas = new Set(
    existingArchives
      .filter(
        (archive) =>
          archive.migrationId !== params.migrationId || initialVersionShas.has(archive.sha256)
      )
      .map((archive) => archive.sha256)
  )

  const archivesToInsert: MigratedArchiveInput[] = plan.versions.map((version) => ({
    sha256: version.sha256,
    claText: version.text,
    createdAt: version.firstSignedAt ?? version.committedAt ?? nowIso,
    sourceGistUrl: version.sources[0]?.gistUrl ?? null,
    sourceGistRevision: version.sources[0]?.revision ?? null,
  }))

  const usersByGithubId = new Map<string, MigratedUserInput>()
  const signaturesToInsert: PendingSignatureForImport[] = []
  const signersByVersionSha = new Map<string, Set<string>>()

  for (const person of plan.people) {
    if (person.result === "skipped" || !person.account) continue
    const { githubUserId, login, name, avatarUrl } = person.account

    // Only list signers who still must sign again on newly archived versions
    // (people who already signed the org's current CLA don't need to re-sign).
    // Checking all signatures on the person (even if an earlier partial
    // catch-up attempt already wrote their row) preserves reporting across retries.
    if (person.result === "must_sign_again") {
      for (const signature of person.signatures) {
        const set = signersByVersionSha.get(signature.sha256) ?? new Set<string>()
        set.add(login)
        signersByVersionSha.set(signature.sha256, set)
      }
    }

    const newSigs = person.signatures.filter((signature) => !signature.alreadyInClaBot)
    if (newSigs.length === 0) continue

    if (!usersByGithubId.has(githubUserId)) {
      usersByGithubId.set(githubUserId, { githubUserId, login, name, avatarUrl })
    }

    for (const signature of newSigs) {
      signaturesToInsert.push({
        githubUserId,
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

  const newVersions: CatchUpNewVersionSummary[] = plan.versions
    .filter((version) => !preCatchUpArchiveShas.has(version.sha256))
    .map((version) => ({
      sha256: version.sha256,
      sources: version.sources,
      committedAt: version.committedAt,
      signers: [...(signersByVersionSha.get(version.sha256) ?? [])].sort(),
    }))

  return {
    needsAcknowledgment: false,
    nowIso,
    usersToEnsure: [...usersByGithubId.values()],
    archivesToInsert,
    signaturesToInsert,
    newVersions,
    missingVersions: plan.missingVersions,
    skippedDueToMissingVersion,
  }
}

async function recordCatchUpNeedsAckStep(params: {
  orgId: string
  migrationId: string
  summary: CatchUpSummary
}) {
  "use step"
  await transitionMigration({
    orgId: params.orgId,
    migrationId: params.migrationId,
    from: ["catching_up"],
    to: "imported",
    patch: {
      catchUpSummary: params.summary as unknown as Record<string, unknown>,
      catchUpError: null,
    },
  })
}

async function ensureCatchUpUsersBatchStep(
  people: MigratedUserInput[]
): Promise<Record<string, string>> {
  "use step"
  const map = await ensureMigratedUsers(people)
  return Object.fromEntries(map)
}

async function insertCatchUpArchivesStep(
  orgId: string,
  migrationId: string,
  archives: MigratedArchiveInput[]
) {
  "use step"
  await insertMigratedArchives({ orgId, migrationId, archives })
}

async function insertCatchUpSignaturesBatchStep(params: {
  orgId: string
  migrationId: string
  migratedAt: string
  signatures: PendingSignatureForImport[]
  userIdByGithubId: Record<string, string>
}): Promise<number> {
  "use step"

  const rows = params.signatures.map((signature) => {
    const userId = params.userIdByGithubId[signature.githubUserId]
    if (!userId) {
      throw new Error(`Missing ensured user ID for GitHub user ${signature.githubUserId}`)
    }
    return { ...signature, userId }
  })

  return insertMigratedSignatures({
    orgId: params.orgId,
    migrationId: params.migrationId,
    migratedAt: params.migratedAt,
    signatures: rows,
  })
}

/**
 * Start PR recheck for an active org in its own checkpointed step so:
 * - transient start failures retry (and surface as catch-up failure if exhausted)
 * - once started, the workflow checkpoints `recheckRunId` and never double-starts
 *   recheck if `finalizeCatchUpStep` or auditing retries afterwards.
 */
async function startCatchUpRecheckStep(params: {
  orgId: string
  migrationId: string
  appBaseUrl?: string
  actor: AuditActor
}): Promise<{ ok: false } | { ok: true; recheckRunId: string | null }> {
  "use step"

  const [freshOrg, migration] = await Promise.all([
    getOrganizationById(params.orgId),
    getMigrationForOrg(params.orgId, params.migrationId),
  ])
  if (migration?.status !== "catching_up") {
    return { ok: false }
  }
  if (!freshOrg?.isActive) {
    return { ok: true, recheckRunId: null }
  }

  const run = await start(runClaRecheckWorkflow, [
    {
      orgSlug: freshOrg.githubOrgSlug,
      orgId: freshOrg.id,
      claSha256: freshOrg.claTextSha256,
      appBaseUrl: params.appBaseUrl ?? getAppBaseUrl(),
      actor: params.actor,
    },
  ])
  trackWorkflowRun(run)
  return { ok: true, recheckRunId: run.runId }
}
startCatchUpRecheckStep.maxRetries = 5

async function finalizeCatchUpStep(params: {
  orgId: string
  migrationId: string
  importedSignatures: number
  newVersions: CatchUpNewVersionSummary[]
  missingVersions: MissingVersion[]
  skippedDueToMissingVersion: string[]
  recheckRunId: string | null
  completedAt: string
}): Promise<{ transitioned: boolean; summary: CatchUpSummary }> {
  "use step"

  const summary: CatchUpSummary = {
    status: "completed",
    importedSignatures: params.importedSignatures,
    newVersions: params.newVersions,
    missingVersions: params.missingVersions,
    skippedDueToMissingVersion: params.skippedDueToMissingVersion,
    recheckRunId: params.recheckRunId,
    completedAt: params.completedAt,
  }

  const db = await ensureDbReady()
  const now = new Date().toISOString()
  const updated = await db
    .update(orgMigrations)
    .set({
      status: "imported",
      catchUpSummary: summary as unknown as Record<string, unknown>,
      catchUpError: null,
      updatedAt: now,
      ...(params.recheckRunId
        ? {
            activationRecheckRunId: sql`coalesce(${orgMigrations.activationRecheckRunId}, ${params.recheckRunId})`,
          }
        : {}),
    })
    .where(
      and(
        eq(orgMigrations.id, params.migrationId),
        eq(orgMigrations.orgId, params.orgId),
        eq(orgMigrations.status, "catching_up")
      )
    )
    .returning()

  return { transitioned: updated.length > 0, summary }
}
finalizeCatchUpStep.maxRetries = 5

async function recordCatchUpAuditStep(params: {
  orgId: string
  migrationId: string
  summary: CatchUpSummary
  actor: AuditActor
}) {
  "use step"

  await createAuditEvent({
    eventType: "migration.caught_up",
    orgId: params.orgId,
    userId: params.actor.userId,
    actorGithubId: params.actor.githubId,
    actorGithubUsername: params.actor.githubUsername,
    payload: {
      migrationId: params.migrationId,
      importedSignatures: params.summary.importedSignatures,
      newVersionCount: params.summary.newVersions.length,
      missingVersionCount: params.summary.missingVersions.length,
      recheckRunId: params.summary.recheckRunId,
    },
  })
}
recordCatchUpAuditStep.maxRetries = 5

async function failCatchUpStep(params: {
  orgId: string
  migrationId: string
  error: string
  actor: AuditActor | null
}): Promise<{ transitioned: false } | { transitioned: true; actor: AuditActor }> {
  "use step"

  const updated = await transitionMigration({
    orgId: params.orgId,
    migrationId: params.migrationId,
    from: ["catching_up"],
    to: "imported",
    patch: { catchUpError: params.error },
  })

  if (!updated) return { transitioned: false }

  const actor = params.actor ?? (await loadAuditActor(updated.createdByUserId))
  return { transitioned: true, actor }
}
failCatchUpStep.maxRetries = 5

async function recordCatchUpFailedAuditStep(params: {
  orgId: string
  migrationId: string
  error: string
  actor: AuditActor
}) {
  "use step"

  await createAuditEvent({
    eventType: "migration.catch_up_failed",
    orgId: params.orgId,
    userId: params.actor.userId,
    actorGithubId: params.actor.githubId,
    actorGithubUsername: params.actor.githubUsername,
    payload: {
      migrationId: params.migrationId,
      error: params.error,
    },
  })
}
