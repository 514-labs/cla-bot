# CLA Assistant Migration Plan (issue #119)

Design with screenshots: https://claude.ai/artifact/XQwdQVF9Y3SrGKhXok23WQ
Task list: `planning/cla-assistant-migration-task-list.md`
Reviewed by agy (Gemini 4 Neon High): round 1 had 13 findings, all accepted; round 2 follow-ups (catch-up order, analysis generation, revoked rule) and round 3 (nullable readers, server-owned recheck run, catch-up status, undo archive rule) folded in.

## Goal

An org admin moves their org from CLA Assistant to CLA Bot without anyone re-signing and without a gap in enforcement:

1. Every CLA Assistant agreement version we can fetch from GitHub comes over as a CLA Bot version (archive), with its exact text.
2. Every signature on a fetched version comes over attached to the version that person actually signed; any missing/unreachable gist revision and its excluded signatures are shown before import (no silent drops).
3. CLA Bot is paused during the migration and turned back on at the end, while CLA Assistant keeps enforcing.
4. Nothing already in CLA Bot is deleted. Anyone who will be asked to sign again is named before the import.

Out of scope: any import source other than CLA Assistant; choosing an older CLA Bot version as current; detecting branch protection settings.

## Flow

```mermaid
flowchart LR
  A[Prepare: pause CLA Bot] --> B[Upload exports to Blob]
  B --> C[Workflow: analyze]
  C --> D[Agreements + People review]
  D -->|confirm| E[Workflow: import]
  E --> F[Go live]
```

Go live, in order. Each step unlocks when the previous one is done:

1. Catch up (recommended when time has passed since the first upload): upload a fresh export so people who signed in CLA Assistant meanwhile aren't prompted when CLA Bot turns on.
2. Turn on CLA Bot (existing activation).
3. Wait for the activation recheck run to complete. Its run id is stored server-side on the migration (`activation_recheck_run_id`), including when CLA Bot is turned on from the org page while a migration is `imported` or `catching_up`. Items 4-5 are refused (409) until that run is complete.
4. Require the CLA Bot check in branch protection (admin ticks).
5. Turn off CLA Assistant (admin ticks).
6. Final catch-up for anyone who signed in CLA Assistant during the overlap. Catch-up stays available until Finish. After its import step, the catch-up workflow re-reads `org.isActive` and triggers one org recheck run (`runClaRecheckWorkflow`) if active then (covering activation mid-catch-up too), rather than one signer sync per person (`workflows/signer-pr-sync.ts:255` lists all org PRs per signer).

## Key decisions

| Decision | Choice | Why |
| --- | --- | --- |
| Entry point | `Migrate ▾` menu in the org header, item "From CLA Assistant" | 1. Org-wide action, sits with Deactivate. 2. Room for more sources later. |
| New orgs | Dismissible callout above tabs while org has 0 signatures | No setup wizard exists; install lands on `/admin`. |
| Page | `/admin/[orgSlug]/migrate`, focused: org identity + back link only | Metrics and tabs describe state the migration is changing. |
| Pause | Required. Uses existing `setOrganizationActive(false)` | Inactive mode passes checks and removes comments (SPEC "Org deactivated"). |
| File staging | Private Vercel Blob, client upload | Exports can exceed the 4.5 MB function body limit. |
| Orchestration | Short workflows: `analyze`, `import`, and `catch-up` (one short analyze+import run for catch-up files). No hook, no long sleep. | 1. Runs are pinned to the deployment that started them; a 14-day run would miss fixes. 2. Re-analysis after a new upload is a new run. 3. Matches `workflows/cla-recheck.ts` pattern. |
| Expiry | `expires_at = analyzed_at + 14 days`, enforced lazily on read/confirm and before insert in `POST /create` | Frees the one-active-migration index without needing a sleeping run. |
| Undo | One DB transaction + durable Blob delete (`files_deleted_at` tracked and retried on failure). Only while `imported` or `import_failed`, CLA unchanged since import (or still at `previous_cla_sha256`), org paused. Deletes the migration's signatures, deletes migrated archives no other signature references, sets `migration_id = NULL` on archives it keeps | Atomic; safe rollback even after a partial import failure, without clobbering later edits, shared versions, or leaking staged exports. |
| Agreement text | `GET /gists/{id}/{revision}`, first file not named `metadata`; if `truncated`, fetch validated `raw_url` | Matches what CLA Assistant showed. Upload can't change recorded text. |
| Version identity | `sha256Hex(text)` (`lib/db/sha256.ts`); versions with equal sha merge | Same text = same CLA Bot version. |
| Current CLA after | Default latest CLA Assistant version; option keep current; no CLA saved → no choice | Otherwise every migrated person re-signs. |
| Reset | Never. Additive only, plus optional current-CLA change. | Signatures are legal records. |

## Prerequisite fixes in existing code (found in review)

1. **Signature status picks the newest row, not the current one.** `getSignatureStatus`, `getSignatureStatusForOrg`, `getSignaturesByOrg` (`lib/db/queries.ts:711-891`) take the row with the newest `signed_at` and compare its sha. `getSignaturesByOrg(orgId)` needs the org's current sha (parameter or join) to apply the fix. Migrated history can have a newer row on an old version, failing a compliant PR; re-signing hits `onConflictDoNothing` and loops. Fix: a signature on the current sha wins regardless of date (as `app/contributor/page.tsx:50-52` already does). Update SPEC.
2. **Recheck after activation skips compliant PRs.** `lib/cla/recheck-open-prs.ts:162-185` `continue`s for owners, members and current signers, leaving "CLA: Bot deactivated" or a stale failing check and prompt comment. Fix: post the right passing check and remove our prompt comment.
3. **Unconfigured-CLA comment is never removed.** `isRemovableClaPromptComment` (`lib/cla/recheck-open-prs.ts:279`, `workflows/signer-pr-sync.ts:345`, `app/api/webhook/github/route.ts:1525`) matches "CLA Bot is not configured for this repository", but the comment says "This repository has not published a Contributor License Agreement yet" (`route.ts:1513`). Fix: one shared matcher in `lib/github/comment-ownership.ts`.
4. **Signers tab loads every signature into the page.** `app/admin/[orgSlug]/page.tsx:74-79`, `app/api/orgs/[orgSlug]/route.ts`, `org-manage-client.tsx:940-1046`. A large migration makes the page heavy. Fix: server-side pagination.

## Data model (one Drizzle migration)

New tables (all queries scoped by `(id, org_id)`; prefixed `org_` so they aren't confused with Drizzle's own migrations table):

- `org_migrations`: `id`, `org_id`, `source`, `status`, `created_by_user_id`, `analyze_run_id`, `import_run_id`, `catch_up_run_id`, `activation_recheck_run_id`, `analysis_generation`, `files` jsonb (`pathname`, `name`, `size`, `sha256`, `kind`: `initial` | `catch_up`, computed server-side), `selection` jsonb (version ids, `currentChoice`), `counts` jsonb, `previous_cla_text`, `previous_cla_sha256`, `post_import_cla_sha256`, `checklist` jsonb, `error`, `catch_up_error`, `catch_up_summary` jsonb, `created_at`, `updated_at`, `analyzed_at`, `imported_at`, `completed_at`, `expires_at`, `files_deleted_at`. Partial unique index on `org_id` where `status NOT IN ('completed','cancelled','expired','failed','undone')` (so `import_failed` remains non-terminal).
- `org_migration_versions`: `id`, `migration_id`, `sha256`, `cla_text`, `sources` jsonb (gist url, revision, file name per gist sharing that text), `status` (`fetched` | `missing`), `signature_count`, `first_signed_at`, `last_signed_at`.
- `org_migration_people`: `id`, `migration_id`, `username_in_file`, `github_user_id`, `github_login`, `github_created_at`, `name`, `avatar_url`, `result` (`current` | `must_sign_again` | `skipped`), `skip_reason`, `newest_version_id`, `signatures` jsonb, `first_signed_at`.

Changed tables:

- `cla_signatures`: `source` (`signed` default | `migrated`), `migration_id` (FK, indexed), `migrated_at`, `source_metadata` jsonb (repo, gist url/revision, custom fields). `session_jti` and `consent_text_version` become nullable (null for migrated rows). Readers updated in the same PR: `tests/utils/db-reset.ts:306-313` (stops forcing NOT NULL), `lib/admin/signer-export.ts` (`formatCsvCell` accepts null and writes ""), contributor download; `accepted_sha256` = version sha; email `""`, unverified, source `none`.
- `cla_archives`: `migration_id` (FK, indexed), `source_gist_url`, `source_gist_revision`; `created_at` = version's first signature date.
- Schema probe and resets: add new tables to `REQUIRED_TABLES`/`assertMigrationsApplied` (`lib/db/migration-probe.ts`, `lib/db/index.ts`) and truncate lists (`lib/db/index.ts:171`, `tests/utils/db-reset.ts:109`).

Statuses: `draft` → `analyzing` → `awaiting_review` → `importing` (⇄ `import_failed`) → `imported` ⇄ `catching_up` → `completed`. Terminal: `completed`, `cancelled`, `expired`, `failed`, `undone`. Every transition is compare-and-set on the expected prior status. `POST /create` first expires any stale `awaiting_review` row past `expires_at` (freeing the partial unique index) and retries pending file deletes before inserting. Upload token and file registration are allowed in `draft` or `awaiting_review` for initial exports, and in `imported` for catch-up exports (409 while `analyzing`, `importing`, `import_failed`, or `catching_up`). `POST /analyze` increments `analysis_generation` and passes it, with a snapshot of the initial file list, to the run; every analyze write checks `analysis_generation = $gen`, so a stale run can't overwrite a newer one (ABA). Persisting replaces the migration's versions and people in one transaction. If `import` fails, status becomes `import_failed` (non-terminal; staged files kept): because import steps are idempotent, the admin can retry import (CAS `import_failed → importing`) or undo (allowed from `import_failed` with the same transaction rules). Catch-up transitions `imported → catching_up → imported` via one short catch-up workflow (reads the newly uploaded catch-up files, fetches any new gist revisions too, resolves new users, imports new signatures onto their fetched archives without changing the current CLA, records new versions and their signers in `catch_up_summary` so those signers show as outdated until re-signing, handles missing revisions in two passes: the catch-up request carries `acknowledgedMissingVersions`; if the workflow finds missing revisions and the request did not acknowledge them, it imports nothing, returns to `imported` with the missing revisions and affected people in `catch_up_summary`, and the admin re-runs catch-up with the acknowledgment, and re-reads `org.isActive` after import to start one `runClaRecheckWorkflow` if active). If catch-up fails, it returns `catching_up → imported` with `catch_up_error` and a `migration.catch_up_failed` audit event so the admin can retry and is never stranded. While `catching_up`, undo, finish, uploads and another catch-up return 409.

**No interactive transactions.** Production uses the Neon HTTP driver (`lib/db/index.ts`), which can't run `db.transaction`; tests use postgres-js, which can, so a transaction would pass tests and fail in production. Every "one transaction" in this plan is a single SQL statement with CTEs (`lib/db/migration-queries.ts`: `saveAnalysis`, `undoMigration`), which Postgres runs atomically on both drivers. Inside one statement every CTE sees the same snapshot, so later CTEs exclude rows earlier ones delete instead of relying on visibility.

## Import rules

1. Rows with non-empty `revoked_at` are excluded row by row. A later non-revoked row for the same user + version (CLA Assistant records a re-sign as a new row) still counts. Documented in the admin guide.
2. `signed_at` canonicalized with `new Date(raw).toISOString()`; unparseable rows rejected with file + row number.
3. Logins compared case-insensitively. `[bot]` logins skipped locally without querying.
4. Logins validated (`/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/`) and passed to GraphQL as variables; per-alias `NOT_FOUND` = unknown user; rate-limit/5xx errors rethrown.
5. Account `createdAt` later than the signature → skipped (`account_created_after_signature`, catches recycled usernames).
6. Login already on a CLA Bot `users` row with a different GitHub id → skipped (`upsertUser` throws on this in production).
7. Same person + same sha from several rows → one signature, earliest non-revoked date.
8. Person already signed that sha in CLA Bot → CLA Bot row kept, migrated row not written.
9. `repo_owner` values that don't match the org slug → warning listing them (not blocking; orgs get renamed).
10. `gist_url` must be `https://gist.github.com/[<owner>/]<id>` (owner optional) or `https://api.github.com/gists/<id>` (see rule 14); gist id `/^[0-9a-f]+$/i`; revision `/^[0-9a-f]{40}$/i`.
11. Missing or unreachable gist revisions are recorded as `missing` versions (never silently dropped): shown prominently in Agreements, their signatures listed in People as `skipped` (`missing_version`), and `POST /confirm` requires explicit admin acknowledgment (`acknowledgedMissingVersions: true`) whenever any missing version exists.
12. Batch writes use `crypto.randomUUID()` ids and `onConflictDoNothing`, so retries are safe.
13. The latest revision of every gist in the files is fetched too (`GET /gists/{id}`, its `history[0]`), even if nobody signed it yet. It counts as a version (its archive `created_at` is the revision's commit time, since nobody signed it) and decides which version becomes current, so people who only signed older revisions are asked to sign again, as CLA Assistant would.
14. Gist URLs come in two forms: `https://gist.github.com/<owner>/<id>` (owner optional; what admins link) and `https://api.github.com/gists/<id>` (used in CLA Assistant's own test fixtures). Both are accepted; nothing else is.

## Security

1. Blob upload route authorizes with `authorizeOrgAccess` inside `onBeforeGenerateToken`; pathname must be `migrations/<orgId>/<migrationId>/<safe-name>`; `addRandomSuffix`, size cap, JSON/CSV only. The upload-completed callback isn't used.
2. File registration re-checks the prefix, rejects `..`, schemes and extra slashes, and computes size + sha256 from the stored object.
3. Blob origins used by `@vercel/blob/client` added to `connect-src` in `next.config.mjs` (exact list from spike), with a test.
4. Local file-store fallback (dev/tests) resolves paths under one root and rejects traversal.
5. Staged files are deleted on `completed`, `cancelled`, `expired`, `failed`, `undone` and stamped with `files_deleted_at`. If deletion fails, `files_deleted_at` stays null, a `migration.file_delete_failed` audit event is written, and pending deletes are retried on the next migration read or `POST /create` for that org.
6. Authz failures (401/403/404) are not audited, same as signer export.

## Code layout (extend, don't duplicate)

| Area | Files |
| --- | --- |
| Pure logic | `lib/migration/cla-assistant/parse.ts`, `plan.ts`, `gist.ts` |
| Storage | `lib/migration/file-store.ts` (Blob + local) |
| GitHub | `GitHubClient.getGistRevision`, `getUsersByLogin` in `lib/github/client.ts`, `octokit-client.ts`, `mock-github-client.ts` |
| DB | `lib/db/schema.ts`, `lib/db/queries.ts` |
| Workflows | `workflows/cla-assistant-migration-analyze.ts`, `workflows/cla-assistant-migration-import.ts`, `workflows/cla-assistant-migration-catch-up.ts`; started inline from routes (no extra scheduler module) |
| API | `app/api/admin/orgs/[orgSlug]/migrations/...`: create, current (incl. versions), upload token, register file, analyze, people (paged), confirm, cancel, catch-up, checklist, undo |
| UI | `app/admin/[orgSlug]/migrate/page.tsx`, `components/admin/migration/*`, header menu + callout + banner + tags in `org-manage-client.tsx` |
| Export | `lib/admin/signer-export.ts`: `source`, `migrated_at` columns |

## Test strategy

| Layer | What |
| --- | --- |
| Unit | Parser (JSON, `;` CSV, BOM, quotes, display headers, custom fields, missing columns, bad dates); gist URL/revision validation and file pick incl. truncated; planner matrix (all import rules above); warning list; status preference fix; comment matcher; CSP includes Blob origins; export columns |
| Integration | Full API flow: create → upload (local store) → analyze → review → confirm → import. Then: PR check passes for migrated current user and for a user with an older newer-dated row; fails for must-sign-again; missing gist revision surfaced, signatures skipped (`missing_version`), confirm rejected without acknowledgment; revoked skipped; recycled username skipped; users-row login collision skipped; unticked versions; identical-sha gists merge; keep-current choice; no-CLA org; import failure transitions to `import_failed` (files kept), retry succeeds, and undo from `import_failed` rolls back cleanly; catch-up uploads in `imported`, runs `imported → catching_up → imported`, imports only new, handles new gist revisions (archived without changing current CLA, listed in summary as outdated) and missing revisions with acknowledged-skip; catch-up failure returns to `imported` with `catch_up_error` and allows retry; activation during `catching_up` records `activation_recheck_run_id` and catch-up re-reads `org.isActive` after import to recheck; undo restores CLA and is refused after a CLA edit, while active, after completed and during catch-up; undo keeps a shared archive and clears its migration_id; lazy 14-day expiry (incl. `POST /create` expiring a stale row to free the unique index); pending Blob delete retries on next read/create and audits `migration.file_delete_failed` on error; go-live items 4-5 refused before the recheck run completes; double confirm (CAS); cancel during analyze; re-upload during review; upload refused while analyzing/importing/import_failed/catching_up; stale analyze run (older generation) can't overwrite; partial-batch retry; cross-org migration id and Blob pathname rejected; path traversal rejected; 401/403/404 with no audit; audit events on success/undo/catch-up; migrated user signs in and sees and downloads their migrated CLA |
| Integration (existing flows) | Open PRs across Pause → Import → Activate converge: compliant PRs get a passing CLA Bot check and lose stale prompts |
| E2E | Header menu desktop + 360px one row; callout on org with no CLA and no signers, dismiss persists; full migration walk with fixtures; warning names people; go-live steps unlock in order; Signers/Archives tags; Signers tab pagination |
| Human-run | Create private Blob store; dry run with a real CLA Assistant export on a test org; prod smoke after each deploy |

`@workflow/vitest` is dropped: with short workflows and no sleep, integration covers them.

## Data shape confirmed against CLA Assistant's tests

`src/tests/client/controller/SettingsCtrl.spec.js` builds export rows from stored signatures: `signed_at` comes from `created_at` (ISO, may have no milliseconds), `org_cla` can be the string `"true"`/`"false"`, `gist_name` is the first non-`metadata` file of the gist, custom fields are added under their key in JSON and their `title` as the CSV header, and gist history entries carry `version` and `committed_at`.

## Spike findings (2026-11-28)

1. Gist revisions: `GET /gists/{id}/{revision}` works with no token and with a GitHub user token (checked on CLA Assistant's SAP template gist, 2 revisions). Files under 1 MB come back with `truncated: false` and `raw_url`. Decision: use the migration creator's GitHub user token (`lib/github/user-token.ts` refreshes it); no installation token needed. Unauthenticated is only 60/hour per IP, so it's not a fallback.
2. GraphQL lookup: `user(login: $uN)` aliases with variables return partial `data` plus one `NOT_FOUND` error per missing login; bots (`dependabot`) come back `NOT_FOUND` too. `databaseId` is the numeric id and `createdAt` is available. Cost 1 point per query; same user token as above.
3. Blob: `@vercel/blob` 2.9 client uploads go to `https://vercel.com/api/blob` (override `VERCEL_BLOB_API_URL`); private objects are read server-side only (`*.private.blob.vercel-storage.com`). CSP `connect-src` needs `https://vercel.com/api/blob/` only. Local fallback: same route interface, files under `tmp/migration-files/` when `BLOB_READ_WRITE_TOKEN` is unset.

## Delivery (PRs in order)

0. Prep fixes: status preference (#1), recheck convergence (#2), comment matcher (#3). Each with tests. Ships value on its own.
1. Signers tab pagination (#4).
2. Data model, parser, planner, file store, GitHub client methods (no routes).
3. Workflows, API routes, CSP, integration tests.
4. Migrate page (five steps) + e2e.
5. Org page: header menu, phone header, callout, banner, tags, export columns + e2e.
6. Docs: admin guide, SPEC, operator guide (Blob), FAQ; reply on #119.
