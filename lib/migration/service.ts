/**
 * Org migration service: the state machine behind the "Migrate from CLA
 * Assistant" API. Routes authorize the admin (`authorizeOrgAccess`) and pass
 * the org and actor in; every function here re-scopes by org id and moves
 * status only with compare-and-set transitions.
 */

import { getRun, start } from "workflow/api"
import { trackWorkflowRun } from "@/lib/deferred-writes"
import { createAuditEvent, getOrganizationById } from "@/lib/db/queries"
import {
  appendMigrationFile,
  beginAnalysis,
  createDraftMigration,
  expireStaleMigration,
  getActiveMigrationForOrg,
  getExistingSignersForOrg,
  getLatestMigrationForOrg,
  getMigrationForOrg,
  getUserGithubIdsByLogin,
  listAllMigrationPeople,
  listMigrationPeoplePage,
  listMigrationsWithPendingFileDeletes,
  listMigrationVersions,
  type MigrationFile,
  markMigrationFilesDeleted,
  type OrgMigration,
  patchMigration,
  saveAnalysis,
  transitionMigration,
  undoMigration,
} from "@/lib/db/migration-queries"
import { parseClaAssistantExport } from "@/lib/migration/cla-assistant/parse"
import { type CurrentChoice, planMigration } from "@/lib/migration/cla-assistant/plan"
import {
  buildPlanInputFromStored,
  plannedPeopleToRows,
  plannedVersionsToRows,
} from "@/lib/migration/cla-assistant/workflow-steps"
import { getMigrationFileStore, isValidMigrationPathname } from "@/lib/migration/file-store"
import { resolvePaginationBounds } from "@/lib/pagination"
import { runMigrationAnalyzeWorkflow } from "@/workflows/cla-assistant-migration-analyze"
import { runMigrationCatchUpWorkflow } from "@/workflows/cla-assistant-migration-catch-up"
import { runMigrationImportWorkflow } from "@/workflows/cla-assistant-migration-import"

export const MIGRATION_REVIEW_DAYS = 14
export const MAX_MIGRATION_FILES = 10
export const MAX_MIGRATION_FILE_BYTES = 20 * 1024 * 1024

type Org = NonNullable<Awaited<ReturnType<typeof getOrganizationById>>>
type Actor = { id: string; githubId?: string | null; githubUsername?: string | null }

export type ServiceResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string }

const ok = <T>(value: T): ServiceResult<T> => ({ ok: true, value })
type Failure = { ok: false; status: number; error: string }
const fail = (status: number, error: string): Failure => ({ ok: false, status, error })

type Selection = {
  excludedSha256s: string[]
  currentChoice: CurrentChoice
  acknowledgedMissingVersions?: boolean
}

function selectionOf(migration: OrgMigration): Selection {
  const raw = (migration.selection ?? {}) as Partial<Selection>
  return {
    excludedSha256s: Array.isArray(raw.excludedSha256s) ? raw.excludedSha256s : [],
    currentChoice: raw.currentChoice === "keep_current" ? "keep_current" : "latest_migrated",
    acknowledgedMissingVersions: raw.acknowledgedMissingVersions === true,
  }
}

function filesOf(migration: OrgMigration, kind?: MigrationFile["kind"]): MigrationFile[] {
  const files = (migration.files ?? []) as unknown as MigrationFile[]
  return kind ? files.filter((file) => file.kind === kind) : files
}

function audit(org: Org, actor: Actor | null, eventType: string, payload: Record<string, unknown>) {
  return createAuditEvent({
    eventType,
    orgId: org.id,
    userId: actor?.id ?? null,
    actorGithubId: actor?.githubId ?? null,
    actorGithubUsername: actor?.githubUsername ?? null,
    payload,
  })
}

/**
 * Housekeeping on every read and create: expire a review past its deadline
 * and retry deleting staged files of finished migrations.
 */
async function tidy(org: Org) {
  const expired = await expireStaleMigration(org.id)
  if (expired) await audit(org, null, "migration.expired", { migrationId: expired.id })

  const pending = await listMigrationsWithPendingFileDeletes(org.id)
  const store = getMigrationFileStore()
  for (const migration of pending) {
    try {
      for (const file of filesOf(migration)) await store.delete(file.pathname)
      await markMigrationFilesDeleted(org.id, migration.id)
    } catch (error) {
      await audit(org, null, "migration.file_delete_failed", {
        migrationId: migration.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

export async function getMigrationOverview(org: Org) {
  await tidy(org)
  const migration =
    (await getActiveMigrationForOrg(org.id)) ?? (await getLatestMigrationForOrg(org.id))
  const uploadMode = getMigrationFileStore().kind
  if (!migration) return ok({ migration: null, versions: [], uploadMode })
  const versions = await listMigrationVersions(migration.id)
  const recheckDone = ["imported", "catching_up"].includes(migration.status)
    ? await activationRecheckDone(migration)
    : false
  return ok({ migration: publicMigration(migration), versions, uploadMode, recheckDone })
}

/** The fields the admin UI needs; run ids stay server-side. */
function publicMigration(migration: OrgMigration) {
  return {
    id: migration.id,
    status: migration.status,
    files: filesOf(migration).map(({ name, size, kind, uploadedAt }) => ({
      name,
      size,
      kind,
      uploadedAt,
    })),
    selection: selectionOf(migration),
    counts: migration.counts,
    checklist: migration.checklist,
    catchUpSummary: migration.catchUpSummary,
    catchUpError: migration.catchUpError,
    error: migration.error,
    createdAt: migration.createdAt,
    analyzedAt: migration.analyzedAt,
    importedAt: migration.importedAt,
    completedAt: migration.completedAt,
    expiresAt: migration.expiresAt,
  }
}

export async function createMigration(org: Org, actor: Actor) {
  await tidy(org)
  const existing = await getActiveMigrationForOrg(org.id)
  if (existing) return ok({ migration: publicMigration(existing), created: false })
  const created = await createDraftMigration({ orgId: org.id, createdByUserId: actor.id })
  if (!created) {
    const raced = await getActiveMigrationForOrg(org.id)
    if (raced) return ok({ migration: publicMigration(raced), created: false })
    return fail(409, "Another migration is already in progress for this organization.")
  }
  await audit(org, actor, "migration.started", { migrationId: created.id })
  return ok({ migration: publicMigration(created), created: true })
}

const INITIAL_UPLOAD_STATUSES = ["draft", "awaiting_review"]
const CATCH_UP_UPLOAD_STATUSES = ["imported"]

export function migrationPathPrefix(orgId: string, migrationId: string) {
  return `migrations/${orgId}/${migrationId}/`
}

/** Checks before issuing an upload token or accepting a direct upload. */
export async function checkUploadAllowed(
  org: Org,
  migrationId: string,
  kind: MigrationFile["kind"]
): Promise<ServiceResult<OrgMigration>> {
  const migration = await getMigrationForOrg(org.id, migrationId)
  if (!migration) return fail(404, "Migration not found.")
  const allowed = kind === "initial" ? INITIAL_UPLOAD_STATUSES : CATCH_UP_UPLOAD_STATUSES
  if (!allowed.includes(migration.status)) {
    return fail(409, `Files can't be added while the migration is ${migration.status}.`)
  }
  if (filesOf(migration).length >= MAX_MIGRATION_FILES) {
    return fail(409, `A migration takes at most ${MAX_MIGRATION_FILES} files.`)
  }
  return ok(migration)
}

/**
 * Record an uploaded file. Size and checksum come from the stored object, and
 * the file is parsed right away so an unreadable export is rejected (and
 * deleted) before analysis.
 */
export async function registerMigrationFile(
  org: Org,
  actor: Actor,
  migrationId: string,
  input: { pathname: string; name: string; kind: MigrationFile["kind"] }
) {
  const allowed = await checkUploadAllowed(org, migrationId, input.kind)
  if (!allowed.ok) return allowed
  const prefix = migrationPathPrefix(org.id, migrationId)
  if (!isValidMigrationPathname(input.pathname) || !input.pathname.startsWith(prefix)) {
    return fail(400, "Invalid file path.")
  }

  const store = getMigrationFileStore()
  let stored: Awaited<ReturnType<typeof store.read>>
  try {
    stored = await store.read(input.pathname)
  } catch {
    return fail(404, "Uploaded file not found.")
  }
  if (stored.size > MAX_MIGRATION_FILE_BYTES) {
    await store.delete(input.pathname).catch(() => undefined)
    return fail(413, "The file is too large.")
  }
  const name = input.name.trim().slice(0, 200) || "export"
  const parsed = parseClaAssistantExport(name, new TextDecoder().decode(stored.bytes))
  if (!parsed.ok) {
    await store.delete(input.pathname).catch(() => undefined)
    return fail(422, parsed.error)
  }

  const file: MigrationFile = {
    pathname: input.pathname,
    name,
    size: stored.size,
    sha256: stored.sha256,
    kind: input.kind,
    uploadedAt: new Date().toISOString(),
  }
  const updated = await appendMigrationFile({
    orgId: org.id,
    migrationId,
    whileStatus: input.kind === "initial" ? INITIAL_UPLOAD_STATUSES : CATCH_UP_UPLOAD_STATUSES,
    file,
  })
  if (!updated) return fail(409, "The migration changed while the file was uploading. Try again.")
  await audit(org, actor, "migration.file_added", {
    migrationId,
    name,
    kind: input.kind,
    sha256: stored.sha256,
    size: stored.size,
    signatureRows: parsed.rows.length,
  })
  return ok({
    migration: publicMigration(updated),
    file: {
      name,
      size: stored.size,
      kind: input.kind,
      format: parsed.format,
      rows: parsed.rows.length,
    },
  })
}

export async function startMigrationAnalysis(org: Org, actor: Actor, migrationId: string) {
  const current = await getMigrationForOrg(org.id, migrationId)
  if (!current) return fail(404, "Migration not found.")
  if (filesOf(current, "initial").length === 0)
    return fail(400, "Upload at least one export first.")
  const migration = await beginAnalysis(org.id, migrationId)
  if (!migration) return fail(409, `The migration is ${current.status}; it can't be analyzed now.`)

  const run = await start(runMigrationAnalyzeWorkflow, [
    {
      orgId: org.id,
      migrationId,
      generation: migration.analysisGeneration,
      files: filesOf(migration, "initial"),
      selection: selectionOf(migration),
    },
  ])
  trackWorkflowRun(run)
  await patchMigration({
    orgId: org.id,
    migrationId,
    whileStatus: ["analyzing"],
    patch: { analyzeRunId: run.runId },
  })
  await audit(org, actor, "migration.analysis_started", {
    migrationId,
    generation: migration.analysisGeneration,
  })
  return ok({ migration: publicMigration(migration) })
}

/**
 * Apply the admin's choices on the Agreements step and re-plan right away
 * from the stored analysis (re-parsed files, stored versions and accounts).
 * No GitHub calls, so it runs inside the request.
 */
export async function updateMigrationSelection(
  org: Org,
  actor: Actor,
  migrationId: string,
  input: { excludedSha256s: string[]; currentChoice: CurrentChoice }
) {
  const migration = await getMigrationForOrg(org.id, migrationId)
  if (!migration) return fail(404, "Migration not found.")
  if (migration.status !== "awaiting_review") {
    return fail(409, "Choices can only change while the migration is being reviewed.")
  }
  const versions = await listMigrationVersions(migrationId)
  const knownShas = new Set(versions.map((version) => version.sha256).filter(Boolean))
  if (input.excludedSha256s.some((sha) => !knownShas.has(sha))) {
    return fail(400, "Unknown agreement version.")
  }

  const begun = await beginAnalysis(org.id, migrationId)
  if (!begun) return fail(409, "The migration changed. Reload and try again.")
  const selection: Selection = {
    excludedSha256s: [...new Set(input.excludedSha256s)],
    currentChoice: input.currentChoice,
  }

  try {
    const store = getMigrationFileStore()
    const rows = []
    for (const file of filesOf(begun, "initial")) {
      const stored = await store.read(file.pathname)
      const parsed = parseClaAssistantExport(file.name, new TextDecoder().decode(stored.bytes))
      if (!parsed.ok) throw new Error(parsed.error)
      rows.push(...parsed.rows)
    }
    const people = await listAllMigrationPeople(migrationId)
    const freshOrg = await getOrganizationById(org.id)
    const input = buildPlanInputFromStored({
      rows,
      versions,
      people,
      existingSigners: await getExistingSignersForOrg(org.id),
      existingUserIdsByLogin: await getUserGithubIdsByLogin(rows.map((row) => row.userName)),
      orgSlug: org.githubOrgSlug,
      orgCurrentSha256: freshOrg?.claTextSha256 ?? null,
      selection,
    })
    const plan = planMigration(input)
    const saved = await saveAnalysis({
      orgId: org.id,
      migrationId,
      generation: begun.analysisGeneration,
      versions: plannedVersionsToRows(plan),
      people: plannedPeopleToRows(plan),
      counts: {
        ...plan.counts,
        willSignAgain: plan.willSignAgain,
        foreignRepoOwners: plan.foreignRepoOwners,
        newCurrentSha256: plan.newCurrentSha256,
      },
      expiresAt: begun.expiresAt ?? reviewDeadline(),
    })
    if (!saved) return fail(409, "The migration changed. Reload and try again.")
    await patchMigration({
      orgId: org.id,
      migrationId,
      whileStatus: ["awaiting_review"],
      patch: { selection },
    })
  } catch (error) {
    await transitionMigration({
      orgId: org.id,
      migrationId,
      from: ["analyzing"],
      to: "awaiting_review",
      patch: { error: error instanceof Error ? error.message : String(error) },
    })
    return fail(500, "Couldn't apply the change. Try again.")
  }

  await audit(org, actor, "migration.selection_changed", { migrationId, ...selection })
  return getMigrationOverview(org)
}

export function reviewDeadline(now = Date.now()) {
  return new Date(now + MIGRATION_REVIEW_DAYS * 24 * 60 * 60 * 1000).toISOString()
}

export async function getMigrationPeople(
  org: Org,
  migrationId: string,
  input: { result?: "current" | "must_sign_again" | "skipped"; page?: number; pageSize?: number }
) {
  const migration = await getMigrationForOrg(org.id, migrationId)
  if (!migration) return fail(404, "Migration not found.")
  const first = await listMigrationPeoplePage({
    migrationId,
    result: input.result,
    offset: 0,
    limit: 0,
  })
  const bounds = resolvePaginationBounds({
    page: input.page,
    pageSize: input.pageSize,
    totalItems: first.total,
  })
  const page = await listMigrationPeoplePage({
    migrationId,
    result: input.result,
    offset: bounds.offset,
    limit: bounds.pageSize,
  })
  return ok({
    people: page.rows,
    page: bounds.page,
    pageSize: bounds.pageSize,
    totalPages: bounds.totalPages,
    total: page.total,
  })
}

export async function confirmMigration(
  org: Org,
  actor: Actor,
  migrationId: string,
  input: { acknowledgedMissingVersions: boolean }
) {
  await tidy(org)
  const migration = await getMigrationForOrg(org.id, migrationId)
  if (!migration) return fail(404, "Migration not found.")
  if (migration.status !== "awaiting_review") {
    return fail(409, `The migration is ${migration.status}; it can't be imported now.`)
  }
  const versions = await listMigrationVersions(migrationId)
  if (
    versions.some((version) => version.status === "missing") &&
    !input.acknowledgedMissingVersions
  ) {
    return fail(400, "Confirm that you've seen the agreement versions that couldn't be fetched.")
  }
  const freshOrg = await getOrganizationById(org.id)
  if (!freshOrg) return fail(404, "Organization not found.")

  const importing = await transitionMigration({
    orgId: org.id,
    migrationId,
    from: ["awaiting_review"],
    to: "importing",
    patch: {
      previousClaText: freshOrg.claText,
      previousClaSha256: freshOrg.claTextSha256,
      selection: {
        ...selectionOf(migration),
        acknowledgedMissingVersions: input.acknowledgedMissingVersions,
      },
      error: null,
    },
  })
  if (!importing) return fail(409, "The migration changed. Reload and try again.")
  return startImport(org, actor, importing)
}

async function startImport(org: Org, actor: Actor, migration: OrgMigration) {
  const run = await start(runMigrationImportWorkflow, [
    { orgId: org.id, migrationId: migration.id },
  ])
  trackWorkflowRun(run)
  await patchMigration({
    orgId: org.id,
    migrationId: migration.id,
    whileStatus: ["importing"],
    patch: { importRunId: run.runId },
  })
  await audit(org, actor, "migration.import_started", { migrationId: migration.id })
  return ok({ migration: publicMigration(migration) })
}

export async function retryMigrationImport(org: Org, actor: Actor, migrationId: string) {
  const importing = await transitionMigration({
    orgId: org.id,
    migrationId,
    from: ["import_failed"],
    to: "importing",
    patch: { error: null },
  })
  if (!importing) return fail(409, "Only a failed import can be retried.")
  return startImport(org, actor, importing)
}

export async function cancelMigration(org: Org, actor: Actor, migrationId: string) {
  const cancelled = await transitionMigration({
    orgId: org.id,
    migrationId,
    from: ["draft", "analyzing", "awaiting_review"],
    to: "cancelled",
  })
  if (!cancelled) return fail(409, "Only a migration that hasn't been imported can be cancelled.")
  await audit(org, actor, "migration.cancelled", { migrationId })
  await tidy(org)
  return ok({ migration: publicMigration(cancelled) })
}

export async function startMigrationCatchUp(
  org: Org,
  actor: Actor,
  migrationId: string,
  input: { acknowledgedMissingVersions: boolean }
) {
  const migration = await getMigrationForOrg(org.id, migrationId)
  if (!migration) return fail(404, "Migration not found.")
  const files = filesOf(migration, "catch_up")
  if (files.length === 0) return fail(400, "Upload a fresh CLA Assistant export first.")
  const catchingUp = await transitionMigration({
    orgId: org.id,
    migrationId,
    from: ["imported"],
    to: "catching_up",
    patch: { catchUpError: null },
  })
  if (!catchingUp) return fail(409, "Catch-up is only available after the import.")

  const run = await start(runMigrationCatchUpWorkflow, [
    {
      orgId: org.id,
      migrationId,
      files,
      acknowledgedMissingVersions: input.acknowledgedMissingVersions,
    },
  ])
  trackWorkflowRun(run)
  await patchMigration({
    orgId: org.id,
    migrationId,
    whileStatus: ["catching_up", "imported"],
    patch: { catchUpRunId: run.runId },
  })
  await audit(org, actor, "migration.catch_up_started", { migrationId, files: files.length })
  return ok({ migration: publicMigration(catchingUp) })
}

type Checklist = {
  requiredCheck?: boolean
  claAssistantOff?: boolean
}

/** Whether the recheck started when CLA Bot was turned back on has finished. */
async function activationRecheckDone(migration: OrgMigration) {
  if (!migration.activationRecheckRunId) return false
  try {
    const status = await getRun(migration.activationRecheckRunId).status
    return status === "completed"
  } catch {
    return false
  }
}

export async function updateMigrationChecklist(
  org: Org,
  actor: Actor,
  migrationId: string,
  input: Checklist
) {
  const migration = await getMigrationForOrg(org.id, migrationId)
  if (!migration) return fail(404, "Migration not found.")
  if (migration.status !== "imported")
    return fail(409, "The checklist is available after the import.")
  const freshOrg = await getOrganizationById(org.id)
  if (!freshOrg?.isActive || !(await activationRecheckDone(migration))) {
    return fail(409, "Turn CLA Bot on and wait for open pull requests to be rechecked first.")
  }
  const checklist = { ...(migration.checklist as Checklist), ...input }
  const updated = await patchMigration({
    orgId: org.id,
    migrationId,
    whileStatus: ["imported"],
    patch: { checklist },
  })
  if (!updated) return fail(409, "The migration changed. Reload and try again.")
  await audit(org, actor, "migration.checklist_updated", { migrationId, ...input })
  return ok({ migration: publicMigration(updated) })
}

export async function finishMigration(org: Org, actor: Actor, migrationId: string) {
  const migration = await getMigrationForOrg(org.id, migrationId)
  if (!migration) return fail(404, "Migration not found.")
  const checklist = migration.checklist as Checklist
  if (!checklist.requiredCheck || !checklist.claAssistantOff) {
    return fail(409, "Finish the switch-over checklist first.")
  }
  const completed = await transitionMigration({
    orgId: org.id,
    migrationId,
    from: ["imported"],
    to: "completed",
    patch: { completedAt: new Date().toISOString() },
  })
  if (!completed) return fail(409, "The migration changed. Reload and try again.")
  await audit(org, actor, "migration.completed", { migrationId })
  await tidy(org)
  return ok({ migration: publicMigration(completed) })
}

export async function undoMigrationForOrg(org: Org, actor: Actor, migrationId: string) {
  const migration = await getMigrationForOrg(org.id, migrationId)
  if (!migration) return fail(404, "Migration not found.")
  const freshOrg = await getOrganizationById(org.id)
  if (freshOrg?.isActive) return fail(409, "Pause CLA Bot before undoing the migration.")
  const undone = await undoMigration({ orgId: org.id, migrationId })
  if (!undone) {
    return fail(
      409,
      "This migration can't be undone: it isn't imported, or the CLA changed since the import."
    )
  }
  await audit(org, actor, "migration.undone", { migrationId })
  await tidy(org)
  const after = await getMigrationForOrg(org.id, migrationId)
  return ok({ migration: after ? publicMigration(after) : null })
}

/**
 * Called when CLA Bot is turned on: remember the recheck run on an imported
 * or catching-up migration so go-live steps can wait for it.
 */
export async function recordActivationRecheck(orgId: string, runId: string | null) {
  if (!runId) return
  const migration = await getActiveMigrationForOrg(orgId)
  if (!migration || !["imported", "catching_up"].includes(migration.status)) return
  await patchMigration({
    orgId,
    migrationId: migration.id,
    whileStatus: ["imported", "catching_up"],
    patch: { activationRecheckRunId: runId },
  })
}
