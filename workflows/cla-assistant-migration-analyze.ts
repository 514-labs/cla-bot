import {
  getExistingSignersForOrg,
  getMigrationForOrg,
  getUserGithubIdsByLogin,
  type MigrationFile,
  saveAnalysis,
  transitionMigration,
} from "@/lib/db/migration-queries"
import { createAuditEvent, getOrganizationById } from "@/lib/db/queries"
import { getMigrationGitHubToken } from "@/lib/migration/cla-assistant/github"
import type { ClaAssistantSignatureRow } from "@/lib/migration/cla-assistant/parse"
import {
  type CurrentChoice,
  type FetchedGistVersion,
  type GistVersionKey,
  planMigration,
  type ResolvedAccount,
} from "@/lib/migration/cla-assistant/plan"
import {
  ANALYSIS_EXPIRY_MS,
  type AuditActor,
  buildAnalysisRowsFromPlan,
  fetchGistsForRows,
  loadAuditActor,
  readAndParseMigrationFiles,
  resolveAccountsForRows,
} from "@/lib/migration/cla-assistant/workflow-steps"

export type MigrationAnalyzeWorkflowInput = {
  orgId: string
  migrationId: string
  generation: number
  files: MigrationFile[]
  selection: {
    excludedSha256s: string[]
    currentChoice: CurrentChoice
  }
}

export type MigrationAnalyzeWorkflowResult =
  | {
      status: "awaiting_review"
      counts: Record<string, unknown>
    }
  | {
      status: "stale"
    }
  | {
      status: "failed"
      error: string
    }

export async function runMigrationAnalyzeWorkflow(
  input: MigrationAnalyzeWorkflowInput
): Promise<MigrationAnalyzeWorkflowResult> {
  "use workflow"

  let actor: AuditActor | null = null
  let persisted:
    | {
        saved: true
        counts: Record<string, unknown>
        auditPayload: {
          counts: Record<string, unknown>
          fetchedVersions: number
          missingVersions: number
          expiresAt: string
        }
      }
    | { saved: false }

  try {
    const context = await loadAnalyzeContextStep(input.orgId, input.migrationId, input.generation)
    if (!context.ok) {
      return { status: "stale" }
    }
    actor = context.actor

    const rows = await parseAnalyzeFilesStep(input.files)
    const gists = await fetchAnalyzeGistsStep(context.token, rows)
    const accounts = await resolveAnalyzeAccountsStep(context.token, rows)

    persisted = await planAndSaveAnalysisStep({
      orgId: input.orgId,
      migrationId: input.migrationId,
      generation: input.generation,
      rows,
      versions: gists.versions,
      gistHeads: gists.gistHeads,
      accounts,
      selection: input.selection,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown migration analysis failure"
    await failAnalysisStep({
      orgId: input.orgId,
      migrationId: input.migrationId,
      generation: input.generation,
      error: message,
      actor,
    })
    return { status: "failed", error: message }
  }

  if (!persisted.saved) {
    return { status: "stale" }
  }

  try {
    await recordAnalyzedAuditStep({
      orgId: input.orgId,
      migrationId: input.migrationId,
      generation: input.generation,
      actor,
      payload: persisted.auditPayload,
    })
  } catch (auditError) {
    console.error("[migration] failed to record migration.analyzed audit event:", auditError)
  }

  return {
    status: "awaiting_review",
    counts: persisted.counts,
  }
}

async function loadAnalyzeContextStep(
  orgId: string,
  migrationId: string,
  generation: number
): Promise<{ ok: false } | { ok: true; token: string; actor: AuditActor }> {
  "use step"

  const [org, migration] = await Promise.all([
    getOrganizationById(orgId),
    getMigrationForOrg(orgId, migrationId),
  ])
  if (
    !org ||
    !migration ||
    migration.status !== "analyzing" ||
    migration.analysisGeneration !== generation
  ) {
    return { ok: false }
  }

  const actor = await loadAuditActor(migration.createdByUserId)
  const token = await getMigrationGitHubToken(migration.createdByUserId)
  if (!token) {
    throw new Error("Your GitHub session needs to be refreshed before analyzing this migration.")
  }

  return { ok: true, token, actor }
}

async function parseAnalyzeFilesStep(files: MigrationFile[]): Promise<ClaAssistantSignatureRow[]> {
  "use step"
  return readAndParseMigrationFiles(files)
}

async function fetchAnalyzeGistsStep(
  token: string,
  rows: ClaAssistantSignatureRow[]
): Promise<{
  versions: Array<[GistVersionKey, FetchedGistVersion]>
  gistHeads: FetchedGistVersion[]
}> {
  "use step"
  return fetchGistsForRows(token, rows)
}

async function resolveAnalyzeAccountsStep(
  token: string,
  rows: ClaAssistantSignatureRow[]
): Promise<Array<[string, ResolvedAccount | null]>> {
  "use step"
  return resolveAccountsForRows(token, rows)
}

async function planAndSaveAnalysisStep(params: {
  orgId: string
  migrationId: string
  generation: number
  rows: ClaAssistantSignatureRow[]
  versions: Array<[GistVersionKey, FetchedGistVersion]>
  gistHeads: FetchedGistVersion[]
  accounts: Array<[string, ResolvedAccount | null]>
  selection: {
    excludedSha256s: string[]
    currentChoice: CurrentChoice
  }
}): Promise<
  | { saved: false }
  | {
      saved: true
      counts: Record<string, unknown>
      auditPayload: {
        counts: Record<string, unknown>
        fetchedVersions: number
        missingVersions: number
        expiresAt: string
      }
    }
> {
  "use step"

  const org = await getOrganizationById(params.orgId)
  if (!org) return { saved: false }

  const uniqueLogins = [...new Set(params.rows.map((row) => row.userName.trim().toLowerCase()))]
  const [existingSigners, existingUserIdsByLogin] = await Promise.all([
    getExistingSignersForOrg(params.orgId),
    getUserGithubIdsByLogin(uniqueLogins),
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
    excludedSha256s: new Set(params.selection.excludedSha256s),
    currentChoice: params.selection.currentChoice,
  })

  const { versions, people, counts } = buildAnalysisRowsFromPlan(plan, params.gistHeads)
  const expiresAt = new Date(Date.now() + ANALYSIS_EXPIRY_MS).toISOString()

  const saved = await saveAnalysis({
    orgId: params.orgId,
    migrationId: params.migrationId,
    generation: params.generation,
    versions,
    people,
    counts,
    expiresAt,
  })

  if (!saved) {
    return { saved: false }
  }

  return {
    saved: true,
    counts,
    auditPayload: {
      counts: plan.counts,
      fetchedVersions: plan.versions.length,
      missingVersions: plan.missingVersions.length,
      expiresAt,
    },
  }
}

async function recordAnalyzedAuditStep(params: {
  orgId: string
  migrationId: string
  generation: number
  actor: AuditActor
  payload: {
    counts: Record<string, unknown>
    fetchedVersions: number
    missingVersions: number
    expiresAt: string
  }
}) {
  "use step"

  await createAuditEvent({
    eventType: "migration.analyzed",
    orgId: params.orgId,
    userId: params.actor.userId,
    actorGithubId: params.actor.githubId,
    actorGithubUsername: params.actor.githubUsername,
    payload: {
      migrationId: params.migrationId,
      generation: params.generation,
      ...params.payload,
    },
  })
}

async function failAnalysisStep(params: {
  orgId: string
  migrationId: string
  generation: number
  error: string
  actor: AuditActor | null
}) {
  "use step"

  const updated = await transitionMigration({
    orgId: params.orgId,
    migrationId: params.migrationId,
    from: ["analyzing"],
    to: "draft",
    expectedGeneration: params.generation,
    patch: { error: params.error },
  })

  if (!updated) return

  const actor = params.actor ?? (await loadAuditActor(updated.createdByUserId))
  await createAuditEvent({
    eventType: "migration.analyze_failed",
    orgId: params.orgId,
    userId: actor.userId,
    actorGithubId: actor.githubId,
    actorGithubUsername: actor.githubUsername,
    payload: {
      migrationId: params.migrationId,
      generation: params.generation,
      error: params.error,
    },
  })
}
