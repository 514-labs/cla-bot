# CLA Assistant Migration Task List

Plan: `planning/cla-assistant-migration-plan.md`. Check items off as they land. Each PR runs `pnpm lint`, `tsc`, `knip`, unit, integration, e2e and `pnpm build` before merge.

## Spike (no merge) - done 2026-11-28, findings in the plan

- [x] Fetch a gist revision (`GET /gists/{id}/{sha}`) with the installation token, an admin user token, and no token. Record what works and rate limits. Check `truncated` + `raw_url` on a >1 MB file.
- [x] GraphQL batch of 100 `user(login: $uN)` aliases with variables and the installation token. Confirm per-alias `NOT_FOUND` handling in `@octokit/graphql` and that `createdAt` is returned.
- [x] `@vercel/blob` 2.x private client upload (`handleUpload` + `upload`): record the exact browser origins for CSP; design the local fallback when `BLOB_READ_WRITE_TOKEN` is unset.
- [x] Write findings into the plan's "Risks" section.

## PR 0: prep fixes in existing code

- [x] Signature status prefers a signature on the current sha over newer non-current ones in `getSignatureStatus`, `getSignatureStatusForOrg`, `getSignaturesByOrg` (`lib/db/queries.ts`; the last one takes the org's current sha). Update SPEC. Integration test: user with an older current-sha row and a newer old-sha row passes the PR check and isn't asked to re-sign.
- [x] `lib/cla/recheck-open-prs.ts`: when active, owners, members and current signers get the right passing check if their PR has none, a failing one, or "CLA: Bot deactivated", and our prompt comment is removed. Integration test: open PRs across deactivate → activate converge.
- [x] One `isRemovableClaPromptComment` in `lib/github/comment-ownership.ts`, matching the real unconfigured-CLA text; used by `recheck-open-prs.ts`, `workflows/signer-pr-sync.ts`, `app/api/webhook/github/route.ts`. Unit test on each comment template.

## PR 1: Signers tab pagination

- [x] Server-side paging for signers in `app/admin/[orgSlug]/page.tsx` and `app/api/orgs/[orgSlug]/route.ts`; counts still exact. Keep Current/Outdated grouping.
- [x] E2E: page size respected, next page loads, counts in header and tabs unchanged.

## PR 2 + 3 (one PR: nothing imports the PR 2 modules until the routes exist, so knip would fail a separate PR 2): data model, pure logic, workflows, API

- [x] Drizzle migration: `migrations` (incl. `analysis_generation`, run ids incl. `catch_up_run_id` and `activation_recheck_run_id`, `import_failed` and `catching_up` statuses, `post_import_cla_sha256`, `catch_up_error`, `catch_up_summary`, `expires_at`, `files_deleted_at`), `migration_versions`, `migration_people`; partial unique index (terminal: completed, cancelled, expired, failed, undone; `import_failed` is non-terminal). `cla_signatures`: `source`, `migration_id` (indexed), `migrated_at`, `source_metadata`; `session_jti` and `consent_text_version` nullable. `cla_archives`: `migration_id` (indexed), `source_gist_url`, `source_gist_revision`.
- [x] Add new tables to `REQUIRED_TABLES` / `assertMigrationsApplied` and both truncate lists.
- [x] Nullable `session_jti` / `consent_text_version` readers: `tests/utils/db-reset.ts:306-313` stops forcing NOT NULL; `formatCsvCell` accepts `string | boolean | null` and writes ""; contributor download and SPEC handle null. Unit test for null cells.
- [x] `lib/migration/cla-assistant/parse.ts`: JSON + `;` CSV, BOM, quotes, display headers, custom fields, `revoked_at: ""`, canonical `signed_at`; errors name file, row and column.
- [x] `lib/migration/cla-assistant/gist.ts`: strict `gist_url`/id/revision validation; first non-`metadata` file; truncated handling.
- [x] `lib/migration/cla-assistant/plan.ts`: all import rules in the plan (revoked per row, case-insensitive logins, bots, unknown, recycled username, login collision, dedupe earliest date, already signed, identical-sha merge, unticked versions, missing revisions, repo_owner warning, no-CLA org, keep-current choice, warning list).
- [x] `lib/migration/file-store.ts`: Blob + local impls; prefix and traversal checks; server-side size + sha256.
- [x] `GitHubClient.getGistRevision`, `getUsersByLogin` in client, octokit and mock clients; test-support can seed gists and users.
- [x] Fixtures `tests/fixtures/cla-assistant/` built from CLA Assistant's export code (JSON, CSV, multi-repo, multi-version, revoked + re-signed, bot, custom fields, wrong owner, bad date).
- [x] Unit tests for parse, gist, plan, file-store path checks.

## PR 3: workflows, API, security

- [x] `workflows/cla-assistant-migration-analyze.ts`: snapshot initial files, read, fetch versions, resolve users in chunks of 100, plan, persist in one transaction guarded by `analysis_generation`; → `awaiting_review`, `expires_at`.
- [x] `workflows/cla-assistant-migration-import.ts`: CAS `awaiting_review | import_failed → importing`; archives, users, signatures in batches with random ids and `onConflictDoNothing`; set current CLA; record `post_import_cla_sha256`; audit; → `imported`. On error, transitions `importing → import_failed` (non-terminal; staged files kept) so admin can retry import or undo.
- [x] `workflows/cla-assistant-migration-catch-up.ts`: single short analyze+import workflow (CAS `imported → catching_up → imported`); reads catch-up files uploaded while `imported`, fetches/records any new gist revisions (archived without changing current CLA; listed with their signers in `catch_up_summary` as outdated until re-signing), applies the acknowledged-skip rule to missing revisions, resolves new users, imports new signatures, and re-reads `org.isActive` after import to start one `runClaRecheckWorkflow` if active. On error, returns `catching_up → imported` with `catch_up_error` + `migration.catch_up_failed` audit event so admin can retry.
- [x] Routes (all `authorizeOrgAccess`, all queries `(id, org_id)`): create (expires stale `awaiting_review` rows past `expires_at` + retries pending file deletes before insert), current (with versions, retries pending file deletes), upload token (auth in `onBeforeGenerateToken`, status gate: `draft` | `awaiting_review` for initial, `imported` for catch-up; 409 while `analyzing` | `importing` | `import_failed` | `catching_up`), register file (same status gate, prefix check), analyze (generation++), people (paged, filter), confirm (lazy expiry, CAS `awaiting_review → importing`, requires `acknowledgedMissingVersions` when any version is `missing`), retry import (CAS `import_failed → importing`), cancel, catch-up (409 unless `imported`; accepts `acknowledgedMissingVersions`, and a run that finds unacknowledged missing revisions imports nothing and reports them in `catch_up_summary` for a re-run), checklist, undo (transaction; only `imported` or `import_failed`, CLA sha unchanged, org paused; deletes unreferenced migrated archives, clears `migration_id` on kept ones).
- [x] Go-live unlock rules enforced server-side: activation (migrate page or `toggleOrganizationActiveAction` while a migration is `imported` or `catching_up`) stores `activation_recheck_run_id`; checklist items 4–5 return 409 until that run is complete.
- [x] Staged files deleted on completed, cancelled, expired, failed, undone (kept during `import_failed`); record `files_deleted_at`, audit `migration.file_delete_failed` on failure, and retry pending deletes on next migration read or `create`.
- [x] CSP `connect-src` gains Blob origins; unit test on the header.
- [x] Audit events: started, analyzed, imported, import_failed, caught_up, catch_up_failed, undone, failed, expired, file_delete_failed, CLA changed by migration. None on 401/403/404.
- [x] Integration tests: every row of the plan's integration list.

## PR 4: migrate page

- [x] `app/admin/[orgSlug]/migrate/page.tsx`: focused shell (back link, identity, Paused badge).
- [x] Prepare: enforcement status, Pause (existing action), Continue gated on paused.
- [x] Upload: instructions, multi-file client upload, file summaries, analysis progress polling, uploads disabled while analyzing.
- [x] Agreements: version table with text toggle, untick, missing revisions shown prominently (no silent drop), repo_owner warning, current-CLA choice with counts, named warning box; no choice when org has no CLA.
- [x] People: tiles, filters, paged list (missing-version signatures listed as `skipped` with `missing_version` reason), confirmation checkbox (explicitly acknowledges missing versions when present), Import (with Retry import / Undo recovery UI on `import_failed`).
- [x] Go live: ordered checklist with optional pre-activation catch-up, Turn on CLA Bot, wait for recheck, require check, turn off CLA Assistant, final catch-up (shows `catch_up_summary` incl. new versions/outdated signers, missing-version skip acknowledgment, and `catch_up_error` retry); Undo (asks to pause first when active); Finish.
- [x] Phone: "Step N of 5", stacked layouts, no horizontal scroll at 360px.
- [x] E2E: full walk with fixtures; warning names people; go-live unlocks in order.

## PR 5: org page

- [x] Header `Migrate ▾` menu (Radix, like `SignerExportMenu`).
- [x] Phone header: three equal buttons on one row, "Copy link" below `sm`.
- [x] New-org callout: button aligned with text, ✕ top right; shown at 0 signatures; dismissal per org in `localStorage`.
- [x] Banner while a migration isn't finished.
- [x] Tags: "CLA Assistant" on migrated signers, "From CLA Assistant" on migrated archives.
- [x] Export: `source`, `migrated_at` (CSV + JSON); null-safe evidence columns.
- [x] E2E: menu at desktop and 360px (`scrollWidth <= 360`); callout on an org with no CLA and no signers, dismiss persists; tags after import.

## PR 6: docs

- [x] `docs/admin/migrate-from-cla-assistant.md` (incl. revoked rule, recycled usernames, go-live order); FAQ; SPEC page row, behavior, scenarios.
- [x] `docs/operator/deploy-on-my-infrastructure.md`: Blob store requirement.
- [x] Reply on #119 once shipped.

## Follow-ups

- [x] Flaky integration test (fixed in #136) "Webhook: DB statements for a PR check stay within budget": about 1 run in 3 locally, an extra `audit_events` insert from an earlier test lands in the counting window even though `reset` settles tracked deferred writes. Find the untracked write.

## Human-run

- [x] Create a private Blob store and connect it to the Vercel project (Production + Preview).
- [x] Dry run on a test org with a real CLA Assistant export (ChambreSonore, 2026-11-29).
- [ ] Prod smoke after each deploy.
