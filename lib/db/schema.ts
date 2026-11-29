import { sql } from "drizzle-orm"
import { pgTable, text, boolean, integer, uniqueIndex, index, jsonb } from "drizzle-orm/pg-core"

// ── Users ──────────────────────────────────────────────────────────
export const users = pgTable("users", {
  id: text("id").primaryKey(),
  githubUsername: text("github_username").notNull(),
  /** Immutable GitHub account ID (string form) — used for identity matching */
  githubId: text("github_id").notNull().unique(),
  /** GitHub App user access token, encrypted at rest. Short-lived (~8h). */
  githubAccessTokenEncrypted: text("github_access_token_encrypted"),
  /** ISO expiry of the user access token (absolute timestamp). */
  githubAccessTokenExpiresAt: text("github_access_token_expires_at"),
  /** GitHub App refresh token, encrypted at rest. Long-lived (6 months). Single-use. */
  githubRefreshTokenEncrypted: text("github_refresh_token_encrypted"),
  /** ISO expiry of the refresh token. */
  githubRefreshTokenExpiresAt: text("github_refresh_token_expires_at"),
  /** Comma-separated scopes granted to the user OAuth token */
  githubTokenScopes: text("github_token_scopes"),
  /** ISO timestamp for when the user OAuth token was last updated */
  githubTokenUpdatedAt: text("github_token_updated_at"),
  /** Discriminator: 'legacy_user' (pre-refresh-token rows; treat as expired) | 'refreshable'. */
  githubTokenKind: text("github_token_kind").notNull().default("legacy_user"),
  /** GitHub email at last OAuth sync */
  email: text("email").notNull().default(""),
  /** Whether the synced email is currently verified by GitHub */
  emailVerified: boolean("email_verified").notNull().default(false),
  /** Source of current email value: profile | primary_verified | verified | any | none */
  emailSource: text("email_source").notNull().default("none"),
  avatarUrl: text("avatar_url").notNull(),
  name: text("name").notNull(),
  role: text("role").notNull().default("contributor"),
})

// ── Organizations ──────────────────────────────────────────────────
// The live CLA text lives directly on the org row together with its
// sha256 digest. Saving an edit just overwrites these two columns --
// no archive row is created until someone actually signs.
export const organizations = pgTable("organizations", {
  id: text("id").primaryKey(),
  githubOrgSlug: text("github_org_slug").notNull().unique(),
  /** GitHub installation target type: organization | user */
  githubAccountType: text("github_account_type").notNull().default("organization"),
  /** Immutable GitHub installation target account ID (string form) */
  githubAccountId: text("github_account_id"),
  name: text("name").notNull(),
  avatarUrl: text("avatar_url").notNull(),
  installedAt: text("installed_at").notNull(),
  adminUserId: text("admin_user_id")
    .notNull()
    .references(() => users.id),
  isActive: boolean("is_active").notNull().default(true),
  /** GitHub App installation ID — used to authenticate API calls for this org */
  installationId: integer("installation_id"),
  /** The current CLA markdown text */
  claText: text("cla_text").notNull().default(""),
  /** SHA-256 hex digest of claText -- null means no CLA configured yet */
  claTextSha256: text("cla_text_sha256"),
})

// ── CLA Bypass Accounts ───────────────────────────────────────────
// Org-scoped allowlist of GitHub accounts that bypass CLA enforcement.
export const orgClaBypassAccounts = pgTable(
  "org_cla_bypass_accounts",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id),
    bypassKind: text("bypass_kind").notNull().default("user"),
    githubUserId: text("github_user_id"),
    githubUsername: text("github_username").notNull(),
    actorSlug: text("actor_slug"),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("org_cla_bypass_accounts_org_kind_github_user_idx").on(
      table.orgId,
      table.bypassKind,
      table.githubUserId
    ),
    uniqueIndex("org_cla_bypass_accounts_org_kind_actor_slug_idx").on(
      table.orgId,
      table.bypassKind,
      table.actorSlug
    ),
  ]
)

// ── CLA Archives ───────────────────────────────────────────────────
// Point-in-time snapshot of the CLA text, created lazily the first
// time someone signs a particular sha256. Rapid edits with no
// signings in between produce zero archive rows.
export const claArchives = pgTable(
  "cla_archives",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id),
    sha256: text("sha256").notNull(),
    claText: text("cla_text").notNull(),
    createdAt: text("created_at").notNull(),
    /** Set when the version was brought over by a CLA Assistant migration. */
    migrationId: text("migration_id").references(() => orgMigrations.id),
    /** Gist the migrated text was fetched from (first source when several gists share it). */
    sourceGistUrl: text("source_gist_url"),
    sourceGistRevision: text("source_gist_revision"),
  },
  (table) => [
    uniqueIndex("cla_archives_org_sha256_idx").on(table.orgId, table.sha256),
    index("cla_archives_migration_id_idx").on(table.migrationId),
  ]
)

// ── CLA Signatures ─────────────────────────────────────────────────
// Links a user to the sha256 of the CLA text they signed.
// To check validity: compare signature.claSha256 vs org.claTextSha256.
export const claSignatures = pgTable(
  "cla_signatures",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    /** SHA-256 of the CLA text the user signed */
    claSha256: text("cla_sha256").notNull(),
    /** The hash the user explicitly accepted in the sign request payload */
    acceptedSha256: text("accepted_sha256").notNull(),
    /** UI/legal consent copy version shown when the user accepted; null for migrated rows */
    consentTextVersion: text("consent_text_version"),
    /** Explicit assent flag captured server-side */
    assented: boolean("assented").notNull().default(true),
    signedAt: text("signed_at").notNull(),
    /** Immutable GitHub user ID captured at signing time */
    githubUserIdAtSignature: text("github_user_id_at_signature").notNull(),
    githubUsername: text("github_username").notNull(),
    /** Email captured at the moment the signature is created */
    emailAtSignature: text("email_at_signature").notNull(),
    /** Whether the captured email was verified by GitHub */
    emailVerifiedAtSignature: boolean("email_verified_at_signature").notNull().default(false),
    /** Source of captured email: profile | primary_verified | verified | any | none */
    emailSource: text("email_source").notNull().default("none"),
    /** JWT ID tied to the authenticated session used for signing; null for migrated rows */
    sessionJti: text("session_jti"),
    /** HMAC-SHA256 hash of source IP (nullable when unavailable) */
    ipHash: text("ip_hash"),
    /** Request user-agent snapshot at signing time (nullable when unavailable) */
    userAgent: text("user_agent"),
    name: text("name").notNull(),
    avatarUrl: text("avatar_url").notNull(),
    /** signed: signed in CLA Bot. migrated: imported from CLA Assistant. */
    source: text("source").notNull().default("signed"),
    migrationId: text("migration_id").references(() => orgMigrations.id),
    /** When a migration wrote this row (signedAt keeps the original date). */
    migratedAt: text("migrated_at"),
    /** Original details from the import (repos, gist URL and revision, custom fields). */
    sourceMetadata: jsonb("source_metadata").$type<Record<string, unknown>>(),
  },
  (table) => [
    uniqueIndex("cla_signatures_org_user_sha_idx").on(table.orgId, table.userId, table.claSha256),
    index("cla_signatures_migration_id_idx").on(table.migrationId),
  ]
)

// ── Webhook Deliveries ──────────────────────────────────────────────
// Persistent delivery de-duplication for webhook events.
export const webhookDeliveries = pgTable("webhook_deliveries", {
  deliveryId: text("delivery_id").primaryKey(),
  event: text("event").notNull(),
  receivedAt: text("received_at").notNull(),
})

// ── Audit Events ────────────────────────────────────────────────────
// Append-only audit log for security/compliance-relevant actions.
export const auditEvents = pgTable("audit_events", {
  id: text("id").primaryKey(),
  eventType: text("event_type").notNull(),
  orgId: text("org_id").references(() => organizations.id),
  userId: text("user_id").references(() => users.id),
  actorGithubId: text("actor_github_id"),
  actorGithubUsername: text("actor_github_username"),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: text("created_at").notNull(),
})

// ── Org migrations ──────────────────────────────────────────────────
// One row per attempt to bring an org's CLA history over from another tool
// (today only CLA Assistant). Statuses:
//   draft → analyzing → awaiting_review → importing (⇄ import_failed)
//   → imported ⇄ catching_up → completed
// Terminal: completed, cancelled, expired, failed, undone.
export const orgMigrations = pgTable(
  "org_migrations",
  {
    id: text("id").primaryKey(),
    orgId: text("org_id")
      .notNull()
      .references(() => organizations.id),
    source: text("source").notNull().default("cla_assistant"),
    status: text("status").notNull().default("draft"),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id),
    analyzeRunId: text("analyze_run_id"),
    importRunId: text("import_run_id"),
    catchUpRunId: text("catch_up_run_id"),
    activationRecheckRunId: text("activation_recheck_run_id"),
    /** Incremented by every analyze request; stale analyze runs must match it to write. */
    analysisGeneration: integer("analysis_generation").notNull().default(0),
    /** Uploaded files: pathname, name, size, sha256 (server-computed), kind initial|catch_up. */
    files: jsonb("files").$type<Record<string, unknown>[]>().notNull().default([]),
    /** Admin choices: excluded version sha256s, current-CLA choice, acknowledgments. */
    selection: jsonb("selection").$type<Record<string, unknown>>().notNull().default({}),
    counts: jsonb("counts").$type<Record<string, unknown>>().notNull().default({}),
    previousClaText: text("previous_cla_text"),
    previousClaSha256: text("previous_cla_sha256"),
    postImportClaSha256: text("post_import_cla_sha256"),
    checklist: jsonb("checklist").$type<Record<string, unknown>>().notNull().default({}),
    catchUpSummary: jsonb("catch_up_summary").$type<Record<string, unknown>>(),
    catchUpError: text("catch_up_error"),
    error: text("error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    analyzedAt: text("analyzed_at"),
    importedAt: text("imported_at"),
    completedAt: text("completed_at"),
    expiresAt: text("expires_at"),
    filesDeletedAt: text("files_deleted_at"),
  },
  (table) => [
    index("org_migrations_org_id_idx").on(table.orgId),
    uniqueIndex("org_migrations_one_active_per_org_idx")
      .on(table.orgId)
      .where(sql`${table.status} NOT IN ('completed', 'cancelled', 'expired', 'failed', 'undone')`),
  ]
)

// Agreement versions found while analyzing a migration.
export const orgMigrationVersions = pgTable(
  "org_migration_versions",
  {
    id: text("id").primaryKey(),
    migrationId: text("migration_id")
      .notNull()
      .references(() => orgMigrations.id, { onDelete: "cascade" }),
    /** null for a revision that could not be fetched. */
    sha256: text("sha256"),
    claText: text("cla_text"),
    /** Gists sharing this text: gist URL, revision, file name. */
    sources: jsonb("sources").$type<Record<string, unknown>[]>().notNull().default([]),
    status: text("status").notNull(),
    committedAt: text("committed_at"),
    signatureCount: integer("signature_count").notNull().default(0),
    firstSignedAt: text("first_signed_at"),
    lastSignedAt: text("last_signed_at"),
  },
  (table) => [index("org_migration_versions_migration_id_idx").on(table.migrationId)]
)

// People found while analyzing a migration, with their planned result.
export const orgMigrationPeople = pgTable(
  "org_migration_people",
  {
    id: text("id").primaryKey(),
    migrationId: text("migration_id")
      .notNull()
      .references(() => orgMigrations.id, { onDelete: "cascade" }),
    usernameInFile: text("username_in_file").notNull(),
    githubUserId: text("github_user_id"),
    githubLogin: text("github_login"),
    githubCreatedAt: text("github_created_at"),
    name: text("name"),
    avatarUrl: text("avatar_url"),
    /** current | must_sign_again | skipped */
    result: text("result").notNull(),
    skipReason: text("skip_reason"),
    newestSha256: text("newest_sha256"),
    /** Planned signatures: sha256, signedAt, repos, gist URL and revision, custom fields. */
    signatures: jsonb("signatures").$type<Record<string, unknown>[]>().notNull().default([]),
    /** Signatures of this person that can't be imported (for example on a missing revision). */
    skippedSignatures: jsonb("skipped_signatures")
      .$type<Record<string, unknown>[]>()
      .notNull()
      .default([]),
    firstSignedAt: text("first_signed_at"),
  },
  (table) => [index("org_migration_people_result_idx").on(table.migrationId, table.result)]
)
