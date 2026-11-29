import { describe, expect, it } from "vitest"
import type { ClaAssistantSignatureRow } from "@/lib/migration/cla-assistant/parse"
import {
  type FetchedGistVersion,
  gistVersionKey,
  type MigrationPlanInput,
  planMigration,
  type ResolvedAccount,
} from "@/lib/migration/cla-assistant/plan"

const GIST = "0a1b2c3d4e5f60718293a4b5c6d7e8f9"
const GIST_URL = `https://gist.github.com/acme/${GIST}`
const REV_OLD = "1".repeat(40)
const REV_NEW = "2".repeat(40)
const REV_GONE = "3".repeat(40)
const SHA_OLD = "a".repeat(64)
const SHA_NEW = "b".repeat(64)
const SHA_CLA_BOT = "c".repeat(64)

let rowNumber = 0
function row(overrides: Partial<ClaAssistantSignatureRow>): ClaAssistantSignatureRow {
  rowNumber += 1
  return {
    fileName: "signatures.json",
    rowNumber,
    userName: "alice",
    repoOwner: "acme",
    repoName: "sdk",
    gistName: "cla.md",
    gistUrl: GIST_URL,
    gistVersion: REV_NEW,
    signedAt: "2025-05-01T00:00:00.000Z",
    revokedAt: null,
    orgCla: true,
    customFields: {},
    ...overrides,
  }
}

function account(
  login: string,
  id: string,
  createdAt = "2015-01-01T00:00:00.000Z"
): ResolvedAccount {
  return { githubUserId: id, login, name: login, avatarUrl: "", createdAt }
}

function versions(): Map<string, FetchedGistVersion> {
  return new Map<string, FetchedGistVersion>([
    [
      gistVersionKey(GIST, REV_OLD),
      {
        status: "fetched",
        gistUrl: GIST_URL,
        revision: REV_OLD,
        fileName: "cla.md",
        text: "# CLA v1",
        sha256: SHA_OLD,
        committedAt: "2021-01-01T00:00:00Z",
      },
    ],
    [
      gistVersionKey(GIST, REV_NEW),
      {
        status: "fetched",
        gistUrl: GIST_URL,
        revision: REV_NEW,
        fileName: "cla.md",
        text: "# CLA v2",
        sha256: SHA_NEW,
        committedAt: "2024-01-01T00:00:00Z",
      },
    ],
    [gistVersionKey(GIST, REV_GONE), { status: "missing", gistUrl: GIST_URL, revision: REV_GONE }],
  ])
}

function input(overrides: Partial<MigrationPlanInput>): MigrationPlanInput {
  return {
    orgSlug: "acme",
    orgCurrentSha256: null,
    rows: [],
    versions: versions(),
    gistHeads: [versions().get(gistVersionKey(GIST, REV_NEW)) as FetchedGistVersion],
    accounts: new Map(),
    existingUserIdsByLogin: new Map(),
    existingSigners: [],
    excludedSha256s: new Set(),
    currentChoice: "latest_migrated",
    ...overrides,
  }
}

const person = (plan: ReturnType<typeof planMigration>, login: string) =>
  plan.people.find((entry) => entry.usernameInFile.toLowerCase() === login)

describe("planMigration", () => {
  it("merges one person's rows per version with the earliest date and every repo", () => {
    const plan = planMigration(
      input({
        rows: [
          row({ repoName: "sdk", signedAt: "2025-06-01T00:00:00.000Z" }),
          row({ userName: "Alice", repoName: "docs", signedAt: "2025-05-01T00:00:00.000Z" }),
          row({ gistVersion: REV_OLD, signedAt: "2022-01-01T00:00:00.000Z" }),
        ],
        accounts: new Map([["alice", account("alice", "1")]]),
      })
    )

    expect(plan.people).toHaveLength(1)
    const alice = person(plan, "alice")
    expect(alice?.result).toBe("current")
    expect(alice?.signatures.map((s) => [s.sha256, s.signedAt, s.repos])).toEqual([
      [SHA_OLD, "2022-01-01T00:00:00.000Z", ["acme/sdk"]],
      [SHA_NEW, "2025-05-01T00:00:00.000Z", ["acme/sdk", "acme/docs"]],
    ])
    expect(plan.newCurrentSha256).toBe(SHA_NEW)
    expect(plan.counts.signaturesToWrite).toBe(2)
  })

  it("makes the gist's latest revision current even when nobody signed it yet", () => {
    const plan = planMigration(
      input({
        rows: [row({ userName: "old-only", gistVersion: REV_OLD })],
        accounts: new Map([["old-only", account("old-only", "2")]]),
      })
    )
    expect(plan.versions.map((v) => v.sha256)).toEqual([SHA_NEW, SHA_OLD])
    expect(person(plan, "old-only")?.result).toBe("must_sign_again")
  })

  it("skips with a reason instead of guessing", () => {
    const plan = planMigration(
      input({
        rows: [
          row({ userName: "renovate[bot]" }),
          row({ userName: "ghost" }),
          row({ userName: "taken" }),
          row({ userName: "recycled", signedAt: "2019-01-01T00:00:00.000Z" }),
          row({ userName: "revoker", revokedAt: "2025-06-01T00:00:00.000Z" }),
          row({ userName: "lost", gistVersion: REV_GONE }),
          row({ userName: "unticked", gistVersion: REV_OLD }),
        ],
        accounts: new Map([
          ["ghost", null],
          ["taken", account("taken", "10")],
          ["recycled", account("recycled", "11", "2020-01-01T00:00:00.000Z")],
          ["revoker", account("revoker", "12")],
          ["lost", account("lost", "13")],
          ["unticked", account("unticked", "14")],
        ]),
        existingUserIdsByLogin: new Map([["taken", "999"]]),
        excludedSha256s: new Set([SHA_OLD]),
      })
    )
    const reasons = Object.fromEntries(plan.people.map((p) => [p.usernameInFile, p.skipReason]))
    expect(reasons).toEqual({
      "renovate[bot]": "bot_account",
      ghost: "github_user_not_found",
      taken: "username_belongs_to_other_account",
      recycled: "account_created_after_signature",
      revoker: "revoked",
      lost: "missing_version",
      unticked: "version_excluded",
    })
    expect(plan.counts.skipped).toBe(7)
    expect(plan.missingVersions).toEqual([
      { gistUrl: GIST_URL, revision: REV_GONE, signatureCount: 1 },
    ])
  })

  it("lists a person's individually skipped signatures even when they are imported", () => {
    const plan = planMigration(
      input({
        rows: [
          row({}),
          row({ gistVersion: REV_GONE, signedAt: "2023-01-01T00:00:00.000Z" }),
          row({ gistVersion: REV_OLD, revokedAt: "2024-01-01T00:00:00.000Z" }),
        ],
        accounts: new Map([["alice", account("alice", "1")]]),
      })
    )
    const alice = person(plan, "alice")
    expect(alice?.result).toBe("current")
    expect(alice?.skippedSignatures.map((skip) => [skip.revision, skip.reason])).toEqual([
      [REV_GONE, "missing_version"],
      [REV_OLD, "revoked"],
    ])
  })

  it("keeps a later re-sign after a revoked row", () => {
    const plan = planMigration(
      input({
        rows: [
          row({ signedAt: "2024-01-01T00:00:00.000Z", revokedAt: "2024-06-01T00:00:00.000Z" }),
          row({ signedAt: "2025-01-01T00:00:00.000Z" }),
        ],
        accounts: new Map([["alice", account("alice", "1")]]),
      })
    )
    expect(person(plan, "alice")?.signatures.map((s) => s.signedAt)).toEqual([
      "2025-01-01T00:00:00.000Z",
    ])
  })

  it("ignores a gist head that could not be fetched", () => {
    const plan = planMigration(
      input({
        rows: [row({ gistVersion: REV_OLD })],
        gistHeads: [{ status: "missing", gistUrl: GIST_URL, revision: REV_GONE }],
        accounts: new Map([["alice", account("alice", "1")]]),
      })
    )
    expect(plan.newCurrentSha256).toBe(SHA_OLD)
  })

  it("merges gists with identical text into one version", () => {
    const otherGist = "ffffffffffffffffffffffffffffffff"
    const map = versions()
    map.set(gistVersionKey(otherGist, REV_NEW), {
      status: "fetched",
      gistUrl: `https://gist.github.com/acme/${otherGist}`,
      revision: REV_NEW,
      fileName: "cla.md",
      text: "# CLA v2",
      sha256: SHA_NEW,
      committedAt: "2024-02-01T00:00:00Z",
    })
    const plan = planMigration(
      input({
        rows: [
          row({}),
          row({ userName: "bob", gistUrl: `https://gist.github.com/acme/${otherGist}` }),
        ],
        versions: map,
        accounts: new Map([
          ["alice", account("alice", "1")],
          ["bob", account("bob", "2")],
        ]),
      })
    )
    const merged = plan.versions.find((v) => v.sha256 === SHA_NEW)
    expect(merged?.sources).toHaveLength(2)
    expect(merged?.signatureCount).toBe(2)
  })

  it("names existing CLA Bot signers who must sign again, but not those covered by the import", () => {
    const plan = planMigration(
      input({
        orgCurrentSha256: SHA_CLA_BOT,
        rows: [row({ userName: "dev-sarah" })],
        accounts: new Map([["dev-sarah", account("dev-sarah", "3")]]),
        existingSigners: [
          { githubUserId: "3", login: "dev-sarah", sha256s: [SHA_CLA_BOT] },
          { githubUserId: "4", login: "contributor1", sha256s: [SHA_CLA_BOT] },
          { githubUserId: "5", login: "old-timer", sha256s: [SHA_OLD] },
        ],
      })
    )
    expect(plan.newCurrentSha256).toBe(SHA_NEW)
    expect(plan.willSignAgain).toEqual([{ githubUserId: "4", login: "contributor1" }])
  })

  it("keeps the CLA Bot version current when asked, and warns nobody", () => {
    const plan = planMigration(
      input({
        orgCurrentSha256: SHA_CLA_BOT,
        currentChoice: "keep_current",
        rows: [row({})],
        accounts: new Map([["alice", account("alice", "1")]]),
        existingSigners: [{ githubUserId: "4", login: "contributor1", sha256s: [SHA_CLA_BOT] }],
      })
    )
    expect(plan.newCurrentSha256).toBe(SHA_CLA_BOT)
    expect(plan.willSignAgain).toEqual([])
    expect(person(plan, "alice")?.result).toBe("must_sign_again")
  })

  it("does not rewrite a signature the person already has in CLA Bot", () => {
    const plan = planMigration(
      input({
        rows: [row({})],
        accounts: new Map([["alice", account("alice", "1")]]),
        existingSigners: [{ githubUserId: "1", login: "alice", sha256s: [SHA_NEW] }],
      })
    )
    expect(person(plan, "alice")?.signatures[0]?.alreadyInClaBot).toBe(true)
    expect(plan.counts.signaturesToWrite).toBe(0)
  })

  it("lists repo owners that are not this org", () => {
    const plan = planMigration(
      input({
        rows: [row({ repoOwner: "Acme" }), row({ userName: "bob", repoOwner: "acme-legacy" })],
        accounts: new Map([
          ["alice", account("alice", "1")],
          ["bob", account("bob", "2")],
        ]),
      })
    )
    expect(plan.foreignRepoOwners).toEqual(["acme-legacy"])
  })
})
