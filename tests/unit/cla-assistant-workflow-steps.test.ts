import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))
vi.mock("@/lib/db/queries", () => ({ getUserById: vi.fn() }))

import type {
  OrgMigration,
  OrgMigrationPersonRow,
  OrgMigrationVersionRow,
} from "@/lib/db/migration-queries"
import { parseClaAssistantExport } from "@/lib/migration/cla-assistant/parse"
import {
  type FetchedGistVersion,
  gistVersionKey,
  planMigration,
  type ResolvedAccount,
} from "@/lib/migration/cla-assistant/plan"
import {
  buildAnalysisRowsFromPlan,
  buildImportPayloads,
  buildPlanInputFromStored,
  normalizeSelection,
} from "@/lib/migration/cla-assistant/workflow-steps"

const GIST_ID = "a1b2c3d4e5f6"
const GIST_URL = `https://gist.github.com/acme/${GIST_ID}`
const REV_1 = "1111111111111111111111111111111111111111"
const REV_2 = "2222222222222222222222222222222222222222"
const REV_HEAD_UNUSED = "3333333333333333333333333333333333333333"
const REV_MISSING = "4444444444444444444444444444444444444444"

const SHA_1 = "sha_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const SHA_2 = "sha_v2_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const SHA_HEAD = "sha_v3_ccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

function makeSampleRows() {
  const json = JSON.stringify([
    {
      user_name: "alice",
      repo_owner: "fiveonefour",
      repo_name: "sdk",
      gist_name: "CLA.md",
      gist_url: GIST_URL,
      gist_version: REV_1,
      signed_at: "2024-02-01T10:00:00Z",
      revoked_at: null,
      org_cla: true,
    },
    {
      user_name: "bob",
      repo_owner: "fiveonefour",
      repo_name: "sdk",
      gist_name: "CLA.md",
      gist_url: GIST_URL,
      gist_version: REV_2,
      signed_at: "2024-06-01T10:00:00Z",
      revoked_at: null,
      org_cla: true,
    },
    {
      user_name: "ghost",
      repo_owner: "fiveonefour",
      repo_name: "sdk",
      gist_name: "CLA.md",
      gist_url: GIST_URL,
      gist_version: REV_2,
      signed_at: "2024-06-05T10:00:00Z",
      revoked_at: null,
      org_cla: true,
    },
    {
      user_name: "charlie",
      repo_owner: "fiveonefour",
      repo_name: "sdk",
      gist_name: "CLA.md",
      gist_url: GIST_URL,
      gist_version: REV_MISSING,
      signed_at: "2024-07-01T10:00:00Z",
      revoked_at: null,
      org_cla: true,
    },
  ])
  const parsed = parseClaAssistantExport("export.json", json)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.rows
}

describe("buildPlanInputFromStored", () => {
  it("rebuilds an identical MigrationPlan from stored rows without GitHub and reflects selection changes", () => {
    const rows = makeSampleRows()
    const v1: FetchedGistVersion = {
      status: "fetched",
      gistUrl: GIST_URL,
      revision: REV_1,
      fileName: "CLA.md",
      text: "# CLA v1",
      sha256: SHA_1,
      committedAt: "2024-01-01T00:00:00.000Z",
    }
    const v2: FetchedGistVersion = {
      status: "fetched",
      gistUrl: GIST_URL,
      revision: REV_2,
      fileName: "CLA.md",
      text: "# CLA v2",
      sha256: SHA_2,
      committedAt: "2024-05-01T00:00:00.000Z",
    }
    const vHead: FetchedGistVersion = {
      status: "fetched",
      gistUrl: GIST_URL,
      revision: REV_HEAD_UNUSED,
      fileName: "CLA.md",
      text: "# CLA v3 (head with 0 signers)",
      sha256: SHA_HEAD,
      committedAt: "2025-01-01T00:00:00.000Z",
    }
    const vMissing: FetchedGistVersion = {
      status: "missing",
      gistUrl: GIST_URL,
      revision: REV_MISSING,
    }

    const versions = new Map<string, FetchedGistVersion>([
      [gistVersionKey(GIST_ID, REV_1), v1],
      [gistVersionKey(GIST_ID, REV_2), v2],
      [gistVersionKey(GIST_ID, REV_MISSING), vMissing],
    ])
    const gistHeads: FetchedGistVersion[] = [vHead]

    const accounts = new Map<string, ResolvedAccount | null>([
      [
        "alice",
        {
          githubUserId: "2001",
          login: "alice",
          name: "Alice",
          avatarUrl: "https://avatars.githubusercontent.com/u/2001",
          createdAt: "2020-01-01T00:00:00.000Z",
        },
      ],
      [
        "bob",
        {
          githubUserId: "2002",
          login: "bob",
          name: "Bob",
          avatarUrl: "https://avatars.githubusercontent.com/u/2002",
          createdAt: "2020-01-01T00:00:00.000Z",
        },
      ],
      ["ghost", null],
      [
        "charlie",
        {
          githubUserId: "2003",
          login: "charlie",
          name: "Charlie",
          avatarUrl: "https://avatars.githubusercontent.com/u/2003",
          createdAt: "2020-01-01T00:00:00.000Z",
        },
      ],
    ])

    const initialPlan = planMigration({
      orgSlug: "fiveonefour",
      orgCurrentSha256: "existing_org_sha",
      rows,
      versions,
      gistHeads,
      accounts,
      existingUserIdsByLogin: new Map(),
      existingSigners: [],
      excludedSha256s: new Set(),
      currentChoice: "latest_migrated",
    })

    const stored = buildAnalysisRowsFromPlan(initialPlan, gistHeads)
    const versionRows: OrgMigrationVersionRow[] = stored.versions.map((v, i) => ({
      id: `migv_${i}`,
      migrationId: "mig_1",
      ...v,
    }))
    const peopleRows: OrgMigrationPersonRow[] = stored.people.map((p, i) => ({
      id: `migp_${i}`,
      migrationId: "mig_1",
      ...p,
    }))

    // Round-trip with same selection yields identical plan (including 0-signer head + missing version).
    const rebuiltSame = planMigration(
      buildPlanInputFromStored({
        rows,
        versions: versionRows,
        people: peopleRows,
        existingSigners: [],
        existingUserIdsByLogin: new Map(),
        orgSlug: "fiveonefour",
        orgCurrentSha256: "existing_org_sha",
        selection: { excludedSha256s: [], currentChoice: "latest_migrated" },
      })
    )
    expect(rebuiltSame).toEqual(initialPlan)
    expect(rebuiltSame.newCurrentSha256).toBe(SHA_HEAD)

    // Unticking the 0-signer head makes v2 current and promotes bob to current.
    const rebuiltUnticked = planMigration(
      buildPlanInputFromStored({
        rows,
        versions: versionRows,
        people: peopleRows,
        existingSigners: [],
        existingUserIdsByLogin: new Map(),
        orgSlug: "fiveonefour",
        orgCurrentSha256: "existing_org_sha",
        selection: { excludedSha256s: [SHA_HEAD], currentChoice: "latest_migrated" },
      })
    )
    expect(rebuiltUnticked.newCurrentSha256).toBe(SHA_2)
    expect(rebuiltUnticked.people.find((p) => p.usernameInFile === "bob")?.result).toBe("current")
    expect(rebuiltUnticked.people.find((p) => p.usernameInFile === "alice")?.result).toBe(
      "must_sign_again"
    )
    expect(rebuiltUnticked.people.find((p) => p.usernameInFile === "ghost")?.skipReason).toBe(
      "github_user_not_found"
    )
    expect(rebuiltUnticked.people.find((p) => p.usernameInFile === "charlie")?.skipReason).toBe(
      "missing_version"
    )

    // Switching to keep_current keeps existing_org_sha.
    const rebuiltKeep = planMigration(
      buildPlanInputFromStored({
        rows,
        versions: versionRows,
        people: peopleRows,
        existingSigners: [],
        existingUserIdsByLogin: new Map(),
        orgSlug: "fiveonefour",
        orgCurrentSha256: "existing_org_sha",
        selection: { excludedSha256s: [], currentChoice: "keep_current" },
      })
    )
    expect(rebuiltKeep.newCurrentSha256).toBe("existing_org_sha")
  })
})

describe("buildImportPayloads", () => {
  it("computes archives, users, signatures, and target current CLA idempotently across retries", () => {
    const versionRows: OrgMigrationVersionRow[] = [
      {
        id: "migv_1",
        migrationId: "mig_1",
        sha256: SHA_2,
        claText: "# CLA v2",
        sources: [{ gistUrl: GIST_URL, revision: REV_2, fileName: "CLA.md", isHead: true }],
        status: "fetched",
        committedAt: "2024-05-01T00:00:00.000Z",
        signatureCount: 1,
        firstSignedAt: "2024-06-01T10:00:00.000Z",
        lastSignedAt: "2024-06-01T10:00:00.000Z",
      },
      {
        id: "migv_2",
        migrationId: "mig_1",
        sha256: SHA_1,
        claText: "# CLA v1",
        sources: [{ gistUrl: GIST_URL, revision: REV_1, fileName: "CLA.md" }],
        status: "fetched",
        committedAt: "2024-01-01T00:00:00.000Z",
        signatureCount: 0,
        firstSignedAt: null,
        lastSignedAt: null,
      },
    ]

    const peopleRows: OrgMigrationPersonRow[] = [
      {
        id: "migp_1",
        migrationId: "mig_1",
        usernameInFile: "bob",
        githubUserId: "2002",
        githubLogin: "bob",
        githubCreatedAt: "2020-01-01T00:00:00.000Z",
        name: "Bob",
        avatarUrl: "https://avatars.githubusercontent.com/u/2002",
        result: "current",
        skipReason: null,
        newestSha256: SHA_2,
        signatures: [
          {
            sha256: SHA_2,
            signedAt: "2024-06-01T10:00:00.000Z",
            repos: ["fiveonefour/sdk"],
            gistUrl: GIST_URL,
            revision: REV_2,
            customFields: { company: "Acme" },
            alreadyInClaBot: false,
          },
        ],
        skippedSignatures: [],
        firstSignedAt: "2024-06-01T10:00:00.000Z",
      },
    ]

    const baseMigration = {
      id: "mig_1",
      orgId: "org_1",
      source: "cla_assistant",
      status: "importing",
      createdByUserId: "user_1",
      analyzeRunId: null,
      importRunId: null,
      catchUpRunId: null,
      activationRecheckRunId: null,
      analysisGeneration: 1,
      files: [],
      selection: { excludedSha256s: [], currentChoice: "latest_migrated" },
      counts: {},
      previousClaText: null,
      previousClaSha256: null,
      postImportClaSha256: null,
      checklist: {},
      catchUpSummary: null,
      catchUpError: null,
      error: null,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
      analyzedAt: "2025-01-01T00:00:00.000Z",
      importedAt: null,
      completedAt: null,
      expiresAt: null,
      filesDeletedAt: null,
    } satisfies OrgMigration

    const firstAttempt = buildImportPayloads({
      org: { claText: "# Old CLA", claTextSha256: "old_sha" },
      migration: baseMigration,
      versions: versionRows,
      people: peopleRows,
    })

    expect(firstAttempt.archivesToInsert[0].createdAt).toBe("2024-06-01T10:00:00.000Z")
    expect(firstAttempt.archivesToInsert[1].createdAt).toBe("2024-01-01T00:00:00.000Z")
    expect(firstAttempt.signaturesToInsert).toHaveLength(1)
    expect(firstAttempt.signaturesToInsert[0].sourceMetadata).toEqual({
      repos: ["fiveonefour/sdk"],
      gistUrl: GIST_URL,
      revision: REV_2,
      customFields: { company: "Acme" },
    })
    expect(firstAttempt.targetCurrentCla).toEqual({ claText: "# CLA v2", claSha256: SHA_2 })
    expect(firstAttempt.postImportClaSha256).toBe(SHA_2)
    expect(firstAttempt.previousClaSnapshot).toEqual({
      previousClaText: "# Old CLA",
      previousClaSha256: "old_sha",
    })

    // Retry after previousClaSnapshot was already recorded preserves previousCla and
    // produces the same archives, users, signatures, and target CLA payloads.
    const retryAttempt = buildImportPayloads({
      org: { claText: "# CLA v2", claTextSha256: SHA_2 },
      migration: {
        ...baseMigration,
        previousClaText: "# Old CLA",
        previousClaSha256: "old_sha",
      },
      versions: versionRows,
      people: peopleRows,
    })
    expect(retryAttempt.previousClaSnapshot).toBeNull()
    expect(retryAttempt.archivesToInsert).toEqual(firstAttempt.archivesToInsert)
    expect(retryAttempt.usersToEnsure).toEqual(firstAttempt.usersToEnsure)
    expect(retryAttempt.signaturesToInsert).toEqual(firstAttempt.signaturesToInsert)
    expect(retryAttempt.targetCurrentCla).toEqual(firstAttempt.targetCurrentCla)
    expect(retryAttempt.postImportClaSha256).toBe(SHA_2)
  })
})

describe("normalizeSelection", () => {
  it("normalizes selection defaults", () => {
    expect(normalizeSelection(undefined)).toEqual({
      excludedSha256s: [],
      currentChoice: "latest_migrated",
    })
    expect(
      normalizeSelection({ excludedSha256s: ["a", 42, ""], currentChoice: "keep_current" })
    ).toEqual({
      excludedSha256s: ["a"],
      currentChoice: "keep_current",
    })
  })
})
