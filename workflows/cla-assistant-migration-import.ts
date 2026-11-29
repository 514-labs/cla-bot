import { sql } from "drizzle-orm"
import { FatalError } from "workflow"
import { ensureDbReady } from "@/lib/db"
import {
  ensureMigratedUsers,
  getMigrationForOrg,
  insertMigratedArchives,
  insertMigratedSignatures,
  listImportablePeople,
  listMigrationVersions,
  type MigratedArchiveInput,
  type MigratedUserInput,
  patchMigration,
  transitionMigration,
} from "@/lib/db/migration-queries"
import { createAuditEvent, getOrganizationById } from "@/lib/db/queries"
import {
  type AuditActor,
  buildImportPayloads,
  loadAuditActor,
  type PendingSignatureForImport,
} from "@/lib/migration/cla-assistant/workflow-steps"

const IMPORT_BATCH_SIZE = 500

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = []
  for (let offset = 0; offset < items.length; offset += size) {
    chunks.push(items.slice(offset, offset + size))
  }
  return chunks
}

function rowCount(result: unknown): number {
  if (Array.isArray(result)) return result.length
  const rows = (result as { rows?: unknown[] } | null)?.rows
  if (Array.isArray(rows)) return rows.length
  const counted = (result as { rowCount?: number } | null)?.rowCount
  return typeof counted === "number" ? counted : 0
}

export type MigrationImportWorkflowInput = {
  orgId: string
  migrationId: string
  actor?: AuditActor
}

export type MigrationImportWorkflowResult =
  | {
      status: "imported"
      insertedSignatures: number
      archiveCount: number
      postImportClaSha256: string | null
    }
  | {
      status: "skipped"
    }
  | {
      status: "import_failed"
      error: string
    }

export async function runMigrationImportWorkflow(
  input: MigrationImportWorkflowInput
): Promise<MigrationImportWorkflowResult> {
  "use workflow"

  let actor: AuditActor | null = input.actor ?? null
  let finalized: {
    insertedSignatures: number
    archiveCount: number
    targetCurrentClaSha256: string | null
    postImportClaSha256: string | null
    previousClaSha256: string | null
  }

  try {
    const plan = await prepareImportStep(input.orgId, input.migrationId, input.actor)
    if (!plan.ok) {
      return { status: "skipped" }
    }
    actor = plan.actor

    const userIdByGithubId: Record<string, string> = {}
    for (const userBatch of chunk(plan.usersToEnsure, IMPORT_BATCH_SIZE)) {
      const resolved = await ensureUsersBatchStep(userBatch)
      Object.assign(userIdByGithubId, resolved)
    }

    await insertArchivesStep(input.orgId, input.migrationId, plan.archivesToInsert)

    let insertedSignatures = 0
    const migratedAt = plan.migratedAt
    for (const sigBatch of chunk(plan.signaturesToInsert, IMPORT_BATCH_SIZE)) {
      insertedSignatures += await insertSignaturesBatchStep({
        orgId: input.orgId,
        migrationId: input.migrationId,
        migratedAt,
        signatures: sigBatch,
        userIdByGithubId,
      })
    }

    await finalizeImportStep({
      orgId: input.orgId,
      migrationId: input.migrationId,
      targetCurrentCla: plan.targetCurrentCla,
      postImportClaSha256: plan.postImportClaSha256,
      previousClaSha256: plan.previousClaSha256,
      importedAt: migratedAt,
    })

    finalized = {
      insertedSignatures,
      archiveCount: plan.archivesToInsert.length,
      targetCurrentClaSha256: plan.targetCurrentCla?.claSha256 ?? null,
      postImportClaSha256: plan.postImportClaSha256,
      previousClaSha256: plan.previousClaSha256,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown migration import failure"
    const failed = await failImportStep({
      orgId: input.orgId,
      migrationId: input.migrationId,
      error: message,
      actor,
    })
    if (failed.transitioned) {
      try {
        await recordImportFailedAuditStep({
          orgId: input.orgId,
          migrationId: input.migrationId,
          error: message,
          actor: failed.actor,
        })
      } catch (auditError) {
        console.error("[migration] failed to record migration.import_failed audit:", auditError)
      }
    }
    return { status: "import_failed", error: message }
  }

  try {
    await recordImportAuditStep({
      orgId: input.orgId,
      migrationId: input.migrationId,
      previousClaSha256: finalized.previousClaSha256,
      newClaSha256: finalized.targetCurrentClaSha256,
      postImportClaSha256: finalized.postImportClaSha256,
      insertedSignatures: finalized.insertedSignatures,
      archiveCount: finalized.archiveCount,
      actor,
    })
  } catch (auditError) {
    console.error("[migration] failed to record migration.imported audit events:", auditError)
  }

  return {
    status: "imported",
    insertedSignatures: finalized.insertedSignatures,
    archiveCount: finalized.archiveCount,
    postImportClaSha256: finalized.postImportClaSha256,
  }
}

async function prepareImportStep(
  orgId: string,
  migrationId: string,
  inputActor?: AuditActor
): Promise<
  | { ok: false }
  | {
      ok: true
      actor: AuditActor
      migratedAt: string
      usersToEnsure: MigratedUserInput[]
      archivesToInsert: MigratedArchiveInput[]
      signaturesToInsert: PendingSignatureForImport[]
      targetCurrentCla: { claText: string; claSha256: string } | null
      postImportClaSha256: string | null
      previousClaSha256: string | null
    }
> {
  "use step"

  const [org, migration] = await Promise.all([
    getOrganizationById(orgId),
    getMigrationForOrg(orgId, migrationId),
  ])
  if (!org || !migration || migration.status !== "importing") {
    return { ok: false }
  }

  const [versions, people, actor] = await Promise.all([
    listMigrationVersions(migrationId),
    listImportablePeople(migrationId),
    inputActor ? Promise.resolve(inputActor) : loadAuditActor(migration.createdByUserId),
  ])

  const migratedAt = new Date().toISOString()
  const payloads = buildImportPayloads({
    org,
    migration,
    versions,
    people,
    nowIso: migratedAt,
  })

  if (payloads.previousClaSnapshot) {
    await patchMigration({
      orgId,
      migrationId,
      whileStatus: ["importing"],
      patch: payloads.previousClaSnapshot,
    })
  }

  return {
    ok: true,
    actor,
    migratedAt,
    usersToEnsure: payloads.usersToEnsure,
    archivesToInsert: payloads.archivesToInsert,
    signaturesToInsert: payloads.signaturesToInsert,
    targetCurrentCla: payloads.targetCurrentCla,
    postImportClaSha256: payloads.postImportClaSha256,
    previousClaSha256: payloads.previousClaSnapshot
      ? payloads.previousClaSnapshot.previousClaSha256
      : migration.previousClaSha256,
  }
}

async function ensureUsersBatchStep(people: MigratedUserInput[]): Promise<Record<string, string>> {
  "use step"
  const map = await ensureMigratedUsers(people)
  return Object.fromEntries(map)
}

async function insertArchivesStep(
  orgId: string,
  migrationId: string,
  archives: MigratedArchiveInput[]
) {
  "use step"
  await insertMigratedArchives({ orgId, migrationId, archives })
}

async function insertSignaturesBatchStep(params: {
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
 * Atomically apply the org's new CLA (guarded by CAS on `previousClaSha256`)
 * and transition `importing -> imported` with `postImportClaSha256` in a single
 * SQL statement. This prevents both clobbering concurrent CLA edits and leaving
 * a partial CLA write without `postImportClaSha256` (which would block undo).
 */
async function finalizeImportStep(params: {
  orgId: string
  migrationId: string
  targetCurrentCla: { claText: string; claSha256: string } | null
  postImportClaSha256: string | null
  previousClaSha256: string | null
  importedAt: string
}) {
  "use step"

  if (params.targetCurrentCla) {
    const db = await ensureDbReady()
    const now = new Date().toISOString()
    const result = await db.execute(sql`
      with guard as (
        select m.id, m.org_id
        from org_migrations m
        join organizations o on o.id = m.org_id
        where m.id = ${params.migrationId}
          and m.org_id = ${params.orgId}
          and m.status = 'importing'
          and (
            o.cla_text_sha256 is not distinct from ${params.previousClaSha256}
            or (
              m.post_import_cla_sha256 is not distinct from ${params.targetCurrentCla.claSha256}
              and o.cla_text_sha256 is not distinct from ${params.targetCurrentCla.claSha256}
            )
          )
        for update of m, o
      ),
      updated_org as (
        update organizations o
        set cla_text = ${params.targetCurrentCla.claText},
            cla_text_sha256 = ${params.targetCurrentCla.claSha256}
        from guard g
        where o.id = g.org_id
        returning o.id
      )
      update org_migrations m
      set status = 'imported',
          post_import_cla_sha256 = ${params.postImportClaSha256},
          imported_at = ${params.importedAt},
          error = null,
          updated_at = ${now}
      from updated_org u
      where m.id in (select id from guard)
      returning m.id
    `)

    if (rowCount(result) > 0) return

    const [org, migration] = await Promise.all([
      getOrganizationById(params.orgId),
      getMigrationForOrg(params.orgId, params.migrationId),
    ])
    if (
      migration?.status === "importing" &&
      org &&
      org.claTextSha256 !== params.previousClaSha256
    ) {
      throw new FatalError(
        "The organization's CLA changed while the import was running. Undo or retry after resolving the conflict."
      )
    }
    throw new FatalError("Migration is no longer importing; unable to finalize import.")
  }

  const transitioned = await transitionMigration({
    orgId: params.orgId,
    migrationId: params.migrationId,
    from: ["importing"],
    to: "imported",
    patch: {
      postImportClaSha256: params.postImportClaSha256,
      importedAt: params.importedAt,
      error: null,
    },
  })

  if (!transitioned) {
    throw new FatalError("Migration is no longer importing; unable to finalize import.")
  }
}

async function recordImportAuditStep(params: {
  orgId: string
  migrationId: string
  previousClaSha256: string | null
  newClaSha256: string | null
  postImportClaSha256: string | null
  insertedSignatures: number
  archiveCount: number
  actor: AuditActor
}) {
  "use step"

  if (params.newClaSha256) {
    await createAuditEvent({
      eventType: "organization.cla_changed_by_migration",
      orgId: params.orgId,
      userId: params.actor.userId,
      actorGithubId: params.actor.githubId,
      actorGithubUsername: params.actor.githubUsername,
      payload: {
        migrationId: params.migrationId,
        previousClaSha256: params.previousClaSha256,
        newClaSha256: params.newClaSha256,
      },
    })
  }

  await createAuditEvent({
    eventType: "migration.imported",
    orgId: params.orgId,
    userId: params.actor.userId,
    actorGithubId: params.actor.githubId,
    actorGithubUsername: params.actor.githubUsername,
    payload: {
      migrationId: params.migrationId,
      insertedSignatures: params.insertedSignatures,
      archiveCount: params.archiveCount,
      postImportClaSha256: params.postImportClaSha256,
    },
  })
}

async function failImportStep(params: {
  orgId: string
  migrationId: string
  error: string
  actor: AuditActor | null
}): Promise<{ transitioned: false } | { transitioned: true; actor: AuditActor }> {
  "use step"

  const updated = await transitionMigration({
    orgId: params.orgId,
    migrationId: params.migrationId,
    from: ["importing"],
    to: "import_failed",
    patch: { error: params.error },
  })

  if (!updated) return { transitioned: false }

  const actor = params.actor ?? (await loadAuditActor(updated.createdByUserId))
  return { transitioned: true, actor }
}
failImportStep.maxRetries = 5

async function recordImportFailedAuditStep(params: {
  orgId: string
  migrationId: string
  error: string
  actor: AuditActor
}) {
  "use step"

  await createAuditEvent({
    eventType: "migration.import_failed",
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
