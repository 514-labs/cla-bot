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
  setOrganizationClaFromMigration,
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

export type MigrationImportWorkflowInput = {
  orgId: string
  migrationId: string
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

  let actor: AuditActor | null = null

  try {
    const plan = await prepareImportStep(input.orgId, input.migrationId)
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
      insertedSignatures,
      archiveCount: plan.archivesToInsert.length,
      actor,
    })

    return {
      status: "imported",
      insertedSignatures,
      archiveCount: plan.archivesToInsert.length,
      postImportClaSha256: plan.postImportClaSha256,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown migration import failure"
    await failImportStep({
      orgId: input.orgId,
      migrationId: input.migrationId,
      error: message,
      actor,
    })
    return { status: "import_failed", error: message }
  }
}

async function prepareImportStep(
  orgId: string,
  migrationId: string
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
    loadAuditActor(migration.createdByUserId),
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

async function finalizeImportStep(params: {
  orgId: string
  migrationId: string
  targetCurrentCla: { claText: string; claSha256: string } | null
  postImportClaSha256: string | null
  previousClaSha256: string | null
  importedAt: string
  insertedSignatures: number
  archiveCount: number
  actor: AuditActor
}) {
  "use step"

  if (params.targetCurrentCla) {
    await setOrganizationClaFromMigration({
      orgId: params.orgId,
      claText: params.targetCurrentCla.claText,
      claSha256: params.targetCurrentCla.claSha256,
    })

    await createAuditEvent({
      eventType: "organization.cla_changed_by_migration",
      orgId: params.orgId,
      userId: params.actor.userId,
      actorGithubId: params.actor.githubId,
      actorGithubUsername: params.actor.githubUsername,
      payload: {
        migrationId: params.migrationId,
        previousClaSha256: params.previousClaSha256,
        newClaSha256: params.targetCurrentCla.claSha256,
      },
    })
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

  if (!transitioned) return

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
}) {
  "use step"

  const updated = await transitionMigration({
    orgId: params.orgId,
    migrationId: params.migrationId,
    from: ["importing"],
    to: "import_failed",
    patch: { error: params.error },
  })

  if (!updated) return

  const actor = params.actor ?? (await loadAuditActor(updated.createdByUserId))
  await createAuditEvent({
    eventType: "migration.import_failed",
    orgId: params.orgId,
    userId: actor.userId,
    actorGithubId: actor.githubId,
    actorGithubUsername: actor.githubUsername,
    payload: {
      migrationId: params.migrationId,
      error: params.error,
    },
  })
}
