/**
 * Database access for org migrations (CLA Assistant imports).
 *
 * Production uses the Neon HTTP driver, which has no interactive
 * transactions. Every multi-row change that must be atomic is therefore one
 * SQL statement (CTEs), which Postgres runs atomically on every driver.
 * Status changes are compare-and-set on the expected prior status and always
 * scoped by org id.
 */

import { randomUUID } from "node:crypto"
import { and, asc, count, eq, inArray, isNull, notInArray, sql } from "drizzle-orm"
import { ensureDbReady } from "./index"
import {
  claArchives,
  claSignatures,
  orgMigrationPeople,
  orgMigrations,
  orgMigrationVersions,
  organizations,
  users,
} from "./schema"

const TERMINAL_MIGRATION_STATUSES = [
  "completed",
  "cancelled",
  "expired",
  "failed",
  "undone",
] as const

export type OrgMigration = typeof orgMigrations.$inferSelect
export type OrgMigrationVersionRow = typeof orgMigrationVersions.$inferSelect
export type OrgMigrationPersonRow = typeof orgMigrationPeople.$inferSelect

export type MigrationFile = {
  pathname: string
  name: string
  size: number
  sha256: string
  kind: "initial" | "catch_up"
  uploadedAt: string
}

const nowIso = () => new Date().toISOString()

export async function getMigrationForOrg(orgId: string, migrationId: string) {
  const db = await ensureDbReady()
  const rows = await db
    .select()
    .from(orgMigrations)
    .where(and(eq(orgMigrations.id, migrationId), eq(orgMigrations.orgId, orgId)))
    .limit(1)
  return rows[0] ?? null
}

/** The org's migration that has not reached a terminal status, if any. */
export async function getActiveMigrationForOrg(orgId: string) {
  const db = await ensureDbReady()
  const rows = await db
    .select()
    .from(orgMigrations)
    .where(
      and(
        eq(orgMigrations.orgId, orgId),
        notInArray(orgMigrations.status, [...TERMINAL_MIGRATION_STATUSES])
      )
    )
    .limit(1)
  return rows[0] ?? null
}

/** The org's most recent migration in any status. */
export async function getLatestMigrationForOrg(orgId: string) {
  const db = await ensureDbReady()
  const rows = await db
    .select()
    .from(orgMigrations)
    .where(eq(orgMigrations.orgId, orgId))
    .orderBy(sql`${orgMigrations.createdAt} desc`)
    .limit(1)
  return rows[0] ?? null
}

/**
 * Expire the org's `awaiting_review` migration once `expires_at` has passed,
 * freeing the one-active-migration index. Returns the expired row, if any.
 */
export async function expireStaleMigration(orgId: string, now = nowIso()) {
  const db = await ensureDbReady()
  const rows = await db
    .update(orgMigrations)
    .set({ status: "expired", updatedAt: now })
    .where(
      and(
        eq(orgMigrations.orgId, orgId),
        eq(orgMigrations.status, "awaiting_review"),
        sql`${orgMigrations.expiresAt} is not null and ${orgMigrations.expiresAt} < ${now}`
      )
    )
    .returning()
  return rows[0] ?? null
}

/** Insert a draft migration; returns null when the org already has an active one. */
export async function createDraftMigration(params: { orgId: string; createdByUserId: string }) {
  const db = await ensureDbReady()
  const now = nowIso()
  const rows = await db
    .insert(orgMigrations)
    .values({
      id: `mig_${randomUUID()}`,
      orgId: params.orgId,
      createdByUserId: params.createdByUserId,
      status: "draft",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning()
  return rows[0] ?? null
}

/**
 * Move a migration from one of `from` to `to`, applying `patch`, only if it is
 * still in one of those statuses. Returns the updated row, or null when the
 * status had already changed (someone else won the race).
 */
export async function transitionMigration(params: {
  orgId: string
  migrationId: string
  from: string[]
  to: string
  patch?: Partial<Omit<OrgMigration, "id" | "orgId" | "status" | "createdAt">>
  /** When set, only transition while the analysis is still at this generation. */
  expectedGeneration?: number
}) {
  const db = await ensureDbReady()
  const rows = await db
    .update(orgMigrations)
    .set({ ...params.patch, status: params.to, updatedAt: nowIso() })
    .where(
      and(
        eq(orgMigrations.id, params.migrationId),
        eq(orgMigrations.orgId, params.orgId),
        inArray(orgMigrations.status, params.from),
        params.expectedGeneration === undefined
          ? undefined
          : eq(orgMigrations.analysisGeneration, params.expectedGeneration)
      )
    )
    .returning()
  return rows[0] ?? null
}

/** Update fields without changing status, only while the status is one of `whileStatus`. */
export async function patchMigration(params: {
  orgId: string
  migrationId: string
  whileStatus: string[]
  patch: Partial<Omit<OrgMigration, "id" | "orgId" | "status" | "createdAt">>
}) {
  const db = await ensureDbReady()
  const rows = await db
    .update(orgMigrations)
    .set({ ...params.patch, updatedAt: nowIso() })
    .where(
      and(
        eq(orgMigrations.id, params.migrationId),
        eq(orgMigrations.orgId, params.orgId),
        inArray(orgMigrations.status, params.whileStatus)
      )
    )
    .returning()
  return rows[0] ?? null
}

/** Append a file record atomically, only while the status is one of `whileStatus`. */
export async function appendMigrationFile(params: {
  orgId: string
  migrationId: string
  whileStatus: string[]
  file: MigrationFile
  maxFiles: number
}) {
  const db = await ensureDbReady()
  const rows = await db
    .update(orgMigrations)
    .set({
      files: sql`${orgMigrations.files} || ${JSON.stringify([params.file])}::jsonb`,
      updatedAt: nowIso(),
    })
    .where(
      and(
        eq(orgMigrations.id, params.migrationId),
        eq(orgMigrations.orgId, params.orgId),
        inArray(orgMigrations.status, params.whileStatus),
        sql`jsonb_array_length(${orgMigrations.files}) < ${params.maxFiles}`
      )
    )
    .returning()
  return rows[0] ?? null
}

/**
 * Start a new analysis: bump the generation and move to `analyzing`, only from
 * `draft` or `awaiting_review`. Returns the row (with the new generation) or null.
 */
export async function beginAnalysis(orgId: string, migrationId: string) {
  const db = await ensureDbReady()
  const rows = await db
    .update(orgMigrations)
    .set({
      status: "analyzing",
      analysisGeneration: sql`${orgMigrations.analysisGeneration} + 1`,
      error: null,
      updatedAt: nowIso(),
    })
    .where(
      and(
        eq(orgMigrations.id, migrationId),
        eq(orgMigrations.orgId, orgId),
        inArray(orgMigrations.status, ["draft", "awaiting_review"])
      )
    )
    .returning()
  return rows[0] ?? null
}

export type AnalysisVersionInput = Omit<OrgMigrationVersionRow, "id" | "migrationId">
export type AnalysisPersonInput = Omit<OrgMigrationPersonRow, "id" | "migrationId">

/**
 * Replace the migration's analysis and move it to `awaiting_review`, in one
 * statement, only if it is still `analyzing` at `generation`. A stale run
 * (older generation) changes nothing and gets `false`.
 */
export async function saveAnalysis(params: {
  orgId: string
  migrationId: string
  generation: number
  versions: AnalysisVersionInput[]
  people: AnalysisPersonInput[]
  counts: Record<string, unknown>
  expiresAt: string
  /** Saved in the same statement, so the stored choices always match the plan. */
  selection?: Record<string, unknown>
}): Promise<boolean> {
  const db = await ensureDbReady()
  const now = nowIso()
  const versions = params.versions.map((version) => ({ id: `migv_${randomUUID()}`, ...version }))
  const people = params.people.map((person) => ({ id: `migp_${randomUUID()}`, ...person }))

  const result = await db.execute(sql`
    with guard as (
      select id from org_migrations
      where id = ${params.migrationId}
        and org_id = ${params.orgId}
        and status = 'analyzing'
        and analysis_generation = ${params.generation}
      for update
    ),
    deleted_versions as (
      delete from org_migration_versions
      where migration_id in (select id from guard)
    ),
    deleted_people as (
      delete from org_migration_people
      where migration_id in (select id from guard)
    ),
    inserted_versions as (
      insert into org_migration_versions (
        id, migration_id, sha256, cla_text, sources, status, committed_at,
        signature_count, first_signed_at, last_signed_at
      )
      select v.id, g.id, v.sha256, v.cla_text, coalesce(v.sources, '[]'::jsonb), v.status,
        v.committed_at, v.signature_count, v.first_signed_at, v.last_signed_at
      from guard g
      cross join jsonb_to_recordset(${JSON.stringify(versions.map(toVersionRecord))}::jsonb) as v(
        id text, sha256 text, cla_text text, sources jsonb, status text, committed_at text,
        signature_count integer, first_signed_at text, last_signed_at text
      )
    ),
    inserted_people as (
      insert into org_migration_people (
        id, migration_id, username_in_file, github_user_id, github_login, github_created_at,
        name, avatar_url, result, skip_reason, newest_sha256, signatures, first_signed_at
      )
      select p.id, g.id, p.username_in_file, p.github_user_id, p.github_login,
        p.github_created_at, p.name, p.avatar_url, p.result, p.skip_reason, p.newest_sha256,
        coalesce(p.signatures, '[]'::jsonb), p.first_signed_at
      from guard g
      cross join jsonb_to_recordset(${JSON.stringify(people.map(toPersonRecord))}::jsonb) as p(
        id text, username_in_file text, github_user_id text, github_login text,
        github_created_at text, name text, avatar_url text, result text, skip_reason text,
        newest_sha256 text, signatures jsonb, first_signed_at text
      )
    )
    update org_migrations
    set status = 'awaiting_review',
        counts = ${JSON.stringify(params.counts)}::jsonb,
        selection = coalesce(${params.selection ? JSON.stringify(params.selection) : null}::jsonb, selection),
        analyzed_at = ${now},
        expires_at = ${params.expiresAt},
        updated_at = ${now}
    where id in (select id from guard)
    returning id
  `)
  return rowCount(result) > 0
}

function toVersionRecord(version: AnalysisVersionInput & { id: string }) {
  return {
    id: version.id,
    sha256: version.sha256,
    cla_text: version.claText,
    sources: version.sources,
    status: version.status,
    committed_at: version.committedAt,
    signature_count: version.signatureCount,
    first_signed_at: version.firstSignedAt,
    last_signed_at: version.lastSignedAt,
  }
}

function toPersonRecord(person: AnalysisPersonInput & { id: string }) {
  return {
    id: person.id,
    username_in_file: person.usernameInFile,
    github_user_id: person.githubUserId,
    github_login: person.githubLogin,
    github_created_at: person.githubCreatedAt,
    name: person.name,
    avatar_url: person.avatarUrl,
    result: person.result,
    skip_reason: person.skipReason,
    newest_sha256: person.newestSha256,
    signatures: person.signatures,
    first_signed_at: person.firstSignedAt,
  }
}

function rowCount(result: unknown): number {
  if (Array.isArray(result)) return result.length
  const rows = (result as { rows?: unknown[] } | null)?.rows
  if (Array.isArray(rows)) return rows.length
  const counted = (result as { rowCount?: number } | null)?.rowCount
  return typeof counted === "number" ? counted : 0
}

export async function listMigrationVersions(migrationId: string) {
  const db = await ensureDbReady()
  return db
    .select()
    .from(orgMigrationVersions)
    .where(eq(orgMigrationVersions.migrationId, migrationId))
    .orderBy(sql`${orgMigrationVersions.committedAt} desc nulls last`)
}

export async function listMigrationPeoplePage(params: {
  migrationId: string
  result?: "current" | "must_sign_again" | "skipped"
  offset: number
  limit: number
}) {
  const db = await ensureDbReady()
  const where = params.result
    ? and(
        eq(orgMigrationPeople.migrationId, params.migrationId),
        eq(orgMigrationPeople.result, params.result)
      )
    : eq(orgMigrationPeople.migrationId, params.migrationId)
  const [rows, totals] = await Promise.all([
    db
      .select()
      .from(orgMigrationPeople)
      .where(where)
      .orderBy(asc(orgMigrationPeople.usernameInFile), asc(orgMigrationPeople.id))
      .limit(params.limit)
      .offset(params.offset),
    db.select({ total: count() }).from(orgMigrationPeople).where(where),
  ])
  return { rows, total: Number(totals[0]?.total ?? 0) }
}

/** Every person in the analysis, for re-planning without GitHub calls. */
export async function listAllMigrationPeople(migrationId: string) {
  const db = await ensureDbReady()
  return db
    .select()
    .from(orgMigrationPeople)
    .where(eq(orgMigrationPeople.migrationId, migrationId))
    .orderBy(asc(orgMigrationPeople.id))
}

/** Every person planned for import (not skipped), for the import workflow. */
export async function listImportablePeople(migrationId: string) {
  const db = await ensureDbReady()
  return db
    .select()
    .from(orgMigrationPeople)
    .where(
      and(
        eq(orgMigrationPeople.migrationId, migrationId),
        sql`${orgMigrationPeople.result} <> 'skipped'`
      )
    )
    .orderBy(asc(orgMigrationPeople.id))
}

/** CLA Bot signers of this org with every CLA version they signed. */
export async function getExistingSignersForOrg(orgId: string) {
  const db = await ensureDbReady()
  const rows = await db
    .select({
      githubUserId: users.githubId,
      login: users.githubUsername,
      sha256s: sql<string[]>`array_agg(distinct ${claSignatures.claSha256})`,
    })
    .from(claSignatures)
    .innerJoin(users, eq(users.id, claSignatures.userId))
    .where(eq(claSignatures.orgId, orgId))
    .groupBy(users.githubId, users.githubUsername)
  return rows
}

/** Lower-case login → GitHub id for existing CLA Bot users with those logins. */
export async function getUserGithubIdsByLogin(logins: string[]) {
  const map = new Map<string, string>()
  if (logins.length === 0) return map
  const db = await ensureDbReady()
  const lowered = [...new Set(logins.map((login) => login.toLowerCase()))]
  const rows = await db
    .select({ login: users.githubUsername, githubId: users.githubId })
    .from(users)
    .where(inArray(sql`lower(${users.githubUsername})`, lowered))
  for (const row of rows) map.set(row.login.toLowerCase(), row.githubId)
  return map
}

export type MigratedUserInput = {
  githubUserId: string
  login: string
  name: string
  avatarUrl: string
}

/**
 * Ensure a `users` row exists for each migrated person (no tokens), keyed by
 * GitHub id. Existing rows are left untouched. Returns GitHub id → user id.
 */
export async function ensureMigratedUsers(people: MigratedUserInput[]) {
  const db = await ensureDbReady()
  if (people.length > 0) {
    await db
      .insert(users)
      .values(
        people.map((person) => ({
          id: `user_${randomUUID()}`,
          githubId: person.githubUserId,
          githubUsername: person.login,
          avatarUrl: person.avatarUrl,
          name: person.name || person.login,
          role: "contributor",
        }))
      )
      .onConflictDoNothing({ target: users.githubId })
  }
  const ids = people.map((person) => person.githubUserId)
  const map = new Map<string, string>()
  if (ids.length === 0) return map
  const rows = await db
    .select({ id: users.id, githubId: users.githubId })
    .from(users)
    .where(inArray(users.githubId, ids))
  for (const row of rows) map.set(row.githubId, row.id)
  return map
}

export type MigratedArchiveInput = {
  sha256: string
  claText: string
  createdAt: string
  sourceGistUrl: string | null
  sourceGistRevision: string | null
}

/** Insert archives for migrated versions; existing versions (same sha) are kept as they are. */
export async function insertMigratedArchives(params: {
  orgId: string
  migrationId: string
  archives: MigratedArchiveInput[]
}) {
  if (params.archives.length === 0) return
  const db = await ensureDbReady()
  await db
    .insert(claArchives)
    .values(
      params.archives.map((archive) => ({
        id: `archive_${randomUUID()}`,
        orgId: params.orgId,
        sha256: archive.sha256,
        claText: archive.claText,
        createdAt: archive.createdAt,
        migrationId: params.migrationId,
        sourceGistUrl: archive.sourceGistUrl,
        sourceGistRevision: archive.sourceGistRevision,
      }))
    )
    .onConflictDoNothing({ target: [claArchives.orgId, claArchives.sha256] })
}

export type MigratedSignatureInput = {
  userId: string
  githubUserId: string
  githubUsername: string
  name: string
  avatarUrl: string
  claSha256: string
  signedAt: string
  sourceMetadata: Record<string, unknown>
}

/** Insert migrated signatures; a person's existing signature on the same version wins. */
export async function insertMigratedSignatures(params: {
  orgId: string
  migrationId: string
  migratedAt: string
  signatures: MigratedSignatureInput[]
}) {
  if (params.signatures.length === 0) return 0
  const db = await ensureDbReady()
  const rows = await db
    .insert(claSignatures)
    .values(
      params.signatures.map((signature) => ({
        id: `sig_${randomUUID()}`,
        orgId: params.orgId,
        userId: signature.userId,
        claSha256: signature.claSha256,
        acceptedSha256: signature.claSha256,
        consentTextVersion: null,
        assented: true,
        signedAt: signature.signedAt,
        githubUserIdAtSignature: signature.githubUserId,
        githubUsername: signature.githubUsername,
        emailAtSignature: "",
        emailVerifiedAtSignature: false,
        emailSource: "none",
        sessionJti: null,
        ipHash: null,
        userAgent: null,
        name: signature.name,
        avatarUrl: signature.avatarUrl,
        source: "migrated",
        migrationId: params.migrationId,
        migratedAt: params.migratedAt,
        sourceMetadata: signature.sourceMetadata,
      }))
    )
    .onConflictDoNothing({
      target: [claSignatures.orgId, claSignatures.userId, claSignatures.claSha256],
    })
    .returning()
  return rows.length
}

/** Set the org's current CLA to a migrated version's text. */
export async function setOrganizationClaFromMigration(params: {
  orgId: string
  claText: string
  claSha256: string
}) {
  const db = await ensureDbReady()
  const rows = await db
    .update(organizations)
    .set({ claText: params.claText, claTextSha256: params.claSha256 })
    .where(eq(organizations.id, params.orgId))
    .returning()
  return rows[0] ?? null
}

/**
 * Undo an imported migration in one statement: delete its signatures, delete
 * migrated archives no remaining signature uses, detach the archives it keeps,
 * restore the previous CLA when the current CLA is still the one the import
 * set, and mark the migration `undone`. Only from `imported` or
 * `import_failed`, and only while the org's CLA is unchanged since import.
 * Returns false when any condition failed.
 */
export async function undoMigration(params: { orgId: string; migrationId: string }) {
  const db = await ensureDbReady()
  const now = nowIso()
  const result = await db.execute(sql`
    with guard as (
      select m.id, m.previous_cla_text, m.previous_cla_sha256, m.post_import_cla_sha256
      from org_migrations m
      join organizations o on o.id = m.org_id
      where m.id = ${params.migrationId}
        and m.org_id = ${params.orgId}
        and m.status in ('imported', 'import_failed')
        and o.is_active = false
        and (
          o.cla_text_sha256 is not distinct from m.post_import_cla_sha256
          or o.cla_text_sha256 is not distinct from m.previous_cla_sha256
        )
      for update of m, o
    ),
    deleted_signatures as (
      delete from cla_signatures
      where migration_id in (select id from guard)
      returning cla_sha256
    ),
    deleted_archives as (
      delete from cla_archives a
      where a.migration_id in (select id from guard)
        and not exists (
          select 1 from cla_signatures s
          where s.org_id = a.org_id and s.cla_sha256 = a.sha256
            and (s.migration_id is null or s.migration_id not in (select id from guard))
        )
      returning a.id
    ),
    detached_archives as (
      update cla_archives a
      set migration_id = null
      where a.migration_id in (select id from guard)
        and a.id not in (select id from deleted_archives)
      returning a.id
    ),
    restored_cla as (
      update organizations o
      set cla_text = coalesce(g.previous_cla_text, ''),
          cla_text_sha256 = g.previous_cla_sha256
      from guard g
      where o.id = ${params.orgId}
        and o.cla_text_sha256 is not distinct from g.post_import_cla_sha256
      returning o.id
    )
    update org_migrations
    set status = 'undone', updated_at = ${now}
    where id in (select id from guard)
    returning id,
      (select count(*) from deleted_signatures) as deleted_signatures,
      (select count(*) from deleted_archives) as deleted_archives,
      (select count(*) from detached_archives) as detached_archives
  `)
  return rowCount(result) > 0
}

/** Terminal migrations whose staged files have not been deleted yet. */
export async function listMigrationsWithPendingFileDeletes(orgId: string) {
  const db = await ensureDbReady()
  return db
    .select()
    .from(orgMigrations)
    .where(
      and(
        eq(orgMigrations.orgId, orgId),
        inArray(orgMigrations.status, [...TERMINAL_MIGRATION_STATUSES]),
        isNull(orgMigrations.filesDeletedAt)
      )
    )
}

export async function markMigrationFilesDeleted(orgId: string, migrationId: string) {
  const db = await ensureDbReady()
  await db
    .update(orgMigrations)
    .set({ filesDeletedAt: nowIso() })
    .where(and(eq(orgMigrations.id, migrationId), eq(orgMigrations.orgId, orgId)))
}
