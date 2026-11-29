import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

vi.mock("@/lib/github/user-token", () => ({
  getValidUserAccessToken: vi.fn(),
}))

import { sha256Hex } from "@/lib/db/sha256"
import { getValidUserAccessToken } from "@/lib/github/user-token"
import {
  getGistHead,
  getGistRevision,
  getGistVersions,
  getMigrationGitHubToken,
  getUsersByLogin,
  isValidGitHubLogin,
  MigrationGitHubError,
} from "@/lib/migration/cla-assistant/github"
import {
  resetMockMigrationGitHub,
  seedMockMigrationGitHub,
} from "@/lib/migration/cla-assistant/mock-github"

const REV_1 = "1111111111111111111111111111111111111111"
const REV_2 = "2222222222222222222222222222222222222222"
const GIST_ID = "a1b2c3d4e5f6"

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })
}

beforeEach(() => {
  resetMockMigrationGitHub()
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllEnvs()
  resetMockMigrationGitHub()
})

describe("isValidGitHubLogin", () => {
  it("accepts valid GitHub logins and rejects invalid or bot logins", () => {
    expect(isValidGitHubLogin("octocat")).toBe(true)
    expect(isValidGitHubLogin("a")).toBe(true)
    expect(isValidGitHubLogin("dev-sarah-99")).toBe(true)
    expect(isValidGitHubLogin("a".repeat(39))).toBe(true)

    expect(isValidGitHubLogin("")).toBe(false)
    expect(isValidGitHubLogin("-leading")).toBe(false)
    expect(isValidGitHubLogin("a".repeat(40))).toBe(false)
    expect(isValidGitHubLogin("has space")).toBe(false)
    expect(isValidGitHubLogin("bad_underscore")).toBe(false)
    expect(isValidGitHubLogin("dependabot[bot]")).toBe(false)
    expect(isValidGitHubLogin("renovate[BOT]")).toBe(false)
    expect(isValidGitHubLogin('foo") { id } #')).toBe(false)
  })
})

describe("getMigrationGitHubToken", () => {
  it("returns mock token outside production when USE_REAL_GITHUB_APP is not true", async () => {
    vi.stubEnv("NODE_ENV", "test")
    vi.stubEnv("USE_REAL_GITHUB_APP", "false")

    expect(await getMigrationGitHubToken("user_1")).toBe("mock-migration-user-token")
    expect(getValidUserAccessToken).not.toHaveBeenCalled()

    seedMockMigrationGitHub({ missingTokenUserIds: ["user_1"] })
    expect(await getMigrationGitHubToken("user_1")).toBeNull()
  })

  it("delegates to getValidUserAccessToken when USE_REAL_GITHUB_APP is true or in production", async () => {
    vi.mocked(getValidUserAccessToken).mockResolvedValue("ghu_real_token")

    vi.stubEnv("NODE_ENV", "development")
    vi.stubEnv("USE_REAL_GITHUB_APP", "true")
    expect(await getMigrationGitHubToken("user_1")).toBe("ghu_real_token")
    expect(getValidUserAccessToken).toHaveBeenCalledWith("user_1")

    vi.clearAllMocks()
    vi.mocked(getValidUserAccessToken).mockResolvedValue("ghu_prod_token")
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("USE_REAL_GITHUB_APP", "false")
    expect(await getMigrationGitHubToken("user_2")).toBe("ghu_prod_token")
    expect(getValidUserAccessToken).toHaveBeenCalledWith("user_2")
  })
})

describe("getGistRevision (HTTP)", () => {
  it("fetches a revision, skips metadata file, computes sha256, and reads matching committed_at", async () => {
    const agreementText = "# Individual CLA v1\n\nI agree."
    const mixedRev = "a1b2c3d4e5f60718293a4b5c6d7e8f901234abcd"
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        html_url: `https://gist.github.com/acme/${GIST_ID}`,
        files: {
          metadata: { filename: "metadata", content: '{"fields":[]}', truncated: false },
          "CLA.md": { filename: "CLA.md", content: agreementText, truncated: false },
        },
        history: [
          { version: REV_2, committed_at: "2025-05-01T00:00:00Z" },
          { version: mixedRev, committed_at: "2024-01-15T12:30:00Z" },
        ],
      })
    )

    const result = await getGistRevision("ghu_tok", GIST_ID, mixedRev.toUpperCase(), {
      fetchImpl: fetchMock,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [calledUrl, calledInit] = fetchMock.mock.calls[0]
    expect(calledUrl).toBe(`https://api.github.com/gists/${GIST_ID}/${mixedRev}`)
    expect((calledInit?.headers as Record<string, string>).Authorization).toBe("Bearer ghu_tok")

    expect(result).toEqual({
      status: "fetched",
      gistUrl: `https://gist.github.com/acme/${GIST_ID}`,
      revision: mixedRev,
      fileName: "CLA.md",
      text: agreementText,
      sha256: await sha256Hex(agreementText),
      committedAt: "2024-01-15T12:30:00.000Z",
    })
  })

  it("fetches trusted raw_url without Authorization header when file is truncated", async () => {
    const fullText = "# Full Large CLA\n".repeat(100)
    const rawUrl = `https://gist.githubusercontent.com/acme/${GIST_ID}/raw/${REV_1}/CLA.md`
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          html_url: `https://gist.github.com/acme/${GIST_ID}`,
          files: {
            "CLA.md": {
              filename: "CLA.md",
              content: "# Truncated...",
              truncated: true,
              raw_url: rawUrl,
            },
          },
          history: [{ version: REV_1, committed_at: "2024-06-01T10:00:00Z" }],
        })
      )
      .mockResolvedValueOnce(new Response(fullText, { status: 200 }))

    const result = await getGistRevision("ghu_secret", GIST_ID, REV_1, {
      fetchImpl: fetchMock,
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const [secondUrl, secondInit] = fetchMock.mock.calls[1]
    expect(secondUrl).toBe(rawUrl)
    expect((secondInit?.headers as Record<string, string>).Authorization).toBeUndefined()
    expect(result.status).toBe("fetched")
    if (result.status === "fetched") {
      expect(result.text).toBe(fullText)
      expect(result.sha256).toBe(await sha256Hex(fullText))
    }
  })

  it("refuses untrusted raw_url when truncated without making a second request", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        html_url: `https://gist.github.com/acme/${GIST_ID}`,
        files: {
          "CLA.md": {
            filename: "CLA.md",
            truncated: true,
            raw_url: "https://evil.example/gist/CLA.md",
          },
        },
        history: [{ version: REV_1, committed_at: "2024-06-01T10:00:00Z" }],
      })
    )

    await expect(
      getGistRevision("ghu_tok", GIST_ID, REV_1, { fetchImpl: fetchMock })
    ).rejects.toThrow(MigrationGitHubError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("returns missing on 404, invalid inputs, or metadata-only gist", async () => {
    const fetch404 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Not Found", { status: 404 }))
    expect(await getGistRevision("tok", GIST_ID, REV_1, { fetchImpl: fetch404 })).toEqual({
      status: "missing",
      gistUrl: `https://gist.github.com/${GIST_ID}`,
      revision: REV_1,
    })

    const fetchUnused = vi.fn<typeof fetch>()
    expect(await getGistRevision("tok", "../bad", REV_1, { fetchImpl: fetchUnused })).toEqual({
      status: "missing",
      gistUrl: "https://gist.github.com/../bad",
      revision: REV_1,
    })
    expect(await getGistRevision("tok", GIST_ID, "not-a-sha", { fetchImpl: fetchUnused })).toEqual({
      status: "missing",
      gistUrl: `https://gist.github.com/${GIST_ID}`,
      revision: "not-a-sha",
    })
    expect(fetchUnused).not.toHaveBeenCalled()

    const fetchMetadataOnly = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        html_url: `https://gist.github.com/acme/${GIST_ID}`,
        files: { metadata: { filename: "metadata", content: "{}", truncated: false } },
        history: [{ version: REV_1, committed_at: "2024-06-01T10:00:00Z" }],
      })
    )
    expect(await getGistRevision("tok", GIST_ID, REV_1, { fetchImpl: fetchMetadataOnly })).toEqual({
      status: "missing",
      gistUrl: `https://gist.github.com/acme/${GIST_ID}`,
      revision: REV_1,
    })

    // Never fall back to history[0] or updated_at when the requested revision is not in history.
    const fetchMissingFromHistory = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        html_url: `https://gist.github.com/acme/${GIST_ID}`,
        files: { "CLA.md": { filename: "CLA.md", content: "# Old CLA", truncated: false } },
        history: [{ version: REV_2, committed_at: "2025-05-01T00:00:00Z" }],
        updated_at: "2025-05-01T00:00:00Z",
      })
    )
    expect(
      await getGistRevision("tok", GIST_ID, REV_1, { fetchImpl: fetchMissingFromHistory })
    ).toEqual({
      status: "missing",
      gistUrl: `https://gist.github.com/acme/${GIST_ID}`,
      revision: REV_1,
    })
  })

  it("rethrows rate-limit and server errors", async () => {
    const fetch500 = vi.fn<typeof fetch>().mockResolvedValue(new Response("err", { status: 503 }))
    await expect(getGistRevision("tok", GIST_ID, REV_1, { fetchImpl: fetch500 })).rejects.toThrow(
      MigrationGitHubError
    )
  })
})

describe("getGistHead (HTTP)", () => {
  it("fetches latest revision from history[0]", async () => {
    const headText = "# CLA v2"
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        html_url: `https://gist.github.com/acme/${GIST_ID}`,
        files: {
          "agreement.md": { filename: "agreement.md", content: headText, truncated: false },
        },
        history: [
          { version: REV_2, committed_at: "2025-07-10T08:00:00Z" },
          { version: REV_1, committed_at: "2024-01-01T00:00:00Z" },
        ],
      })
    )

    const head = await getGistHead("ghu_tok", GIST_ID, { fetchImpl: fetchMock })
    expect(fetchMock.mock.calls[0][0]).toBe(`https://api.github.com/gists/${GIST_ID}`)
    expect(head).toEqual({
      status: "fetched",
      gistUrl: `https://gist.github.com/acme/${GIST_ID}`,
      revision: REV_2,
      fileName: "agreement.md",
      text: headText,
      sha256: await sha256Hex(headText),
      committedAt: "2025-07-10T08:00:00.000Z",
    })
  })

  it("returns missing on 404 or empty history", async () => {
    const fetch404 = vi.fn<typeof fetch>().mockResolvedValue(new Response("nope", { status: 404 }))
    expect(await getGistHead("tok", GIST_ID, { fetchImpl: fetch404 })).toEqual({
      status: "missing",
      gistUrl: `https://gist.github.com/${GIST_ID}`,
      revision: "",
    })

    const fetchNoHistory = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        html_url: `https://gist.github.com/acme/${GIST_ID}`,
        files: { "CLA.md": { content: "hi", truncated: false } },
        history: [],
      })
    )
    expect(await getGistHead("tok", GIST_ID, { fetchImpl: fetchNoHistory })).toEqual({
      status: "missing",
      gistUrl: `https://gist.github.com/acme/${GIST_ID}`,
      revision: "",
    })
  })
})

describe("getGistVersions (HTTP)", () => {
  const REV_MISSING = "3333333333333333333333333333333333333333"

  it("reuses head payload, uses history map for older revisions, and marks unknown revisions missing without extra calls", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          html_url: `https://gist.github.com/acme/${GIST_ID}`,
          files: { "CLA.md": { filename: "CLA.md", content: "# CLA v2", truncated: false } },
          history: [
            { version: REV_2, committed_at: "2025-07-10T08:00:00Z" },
            { version: REV_1, committed_at: "2024-01-15T12:30:00Z" },
          ],
        })
      )
      .mockResolvedValueOnce(
        // Revision response intentionally omits history to prove committedAt comes from the full-gist map.
        jsonResponse({
          html_url: `https://gist.github.com/acme/${GIST_ID}`,
          files: { "CLA.md": { filename: "CLA.md", content: "# CLA v1", truncated: false } },
          history: [],
        })
      )

    const result = await getGistVersions("ghu_tok", GIST_ID, [REV_2, REV_1, REV_MISSING], {
      fetchImpl: fetchMock,
    })

    // Only 2 HTTP calls: GET /gists/{id} + GET /gists/{id}/{REV_1}.
    // REV_2 reused the head payload; REV_MISSING was skipped because it is not in history.
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][0]).toBe(`https://api.github.com/gists/${GIST_ID}`)
    expect(fetchMock.mock.calls[1][0]).toBe(`https://api.github.com/gists/${GIST_ID}/${REV_1}`)

    expect(result.head.status).toBe("fetched")
    expect(result.versions.get(REV_2)).toEqual(result.head)
    expect(result.versions.get(REV_1)).toEqual({
      status: "fetched",
      gistUrl: `https://gist.github.com/acme/${GIST_ID}`,
      revision: REV_1,
      fileName: "CLA.md",
      text: "# CLA v1",
      sha256: await sha256Hex("# CLA v1"),
      committedAt: "2024-01-15T12:30:00.000Z",
    })
    expect(result.versions.get(REV_MISSING)).toEqual({
      status: "missing",
      gistUrl: `https://gist.github.com/acme/${GIST_ID}`,
      revision: REV_MISSING,
    })
  })

  it("paginates /gists/{id}/commits when an older revision falls past the 30-entry inline history", async () => {
    const inlineHistory = Array.from({ length: 30 }, (_, i) => ({
      version: i === 0 ? REV_2 : `${(i + 10).toString(16).padStart(40, "a")}`,
      committed_at: new Date(Date.UTC(2025, 0, 30 - i)).toISOString(),
    }))

    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          html_url: `https://gist.github.com/acme/${GIST_ID}`,
          files: { "CLA.md": { filename: "CLA.md", content: "# CLA v30", truncated: false } },
          history: inlineHistory,
        })
      )
      .mockResolvedValueOnce(
        jsonResponse([...inlineHistory, { version: REV_1, committed_at: "2023-02-03T04:05:06Z" }])
      )
      .mockResolvedValueOnce(
        jsonResponse({
          html_url: `https://gist.github.com/acme/${GIST_ID}`,
          files: { "CLA.md": { filename: "CLA.md", content: "# CLA v1", truncated: false } },
          history: [],
        })
      )

    const result = await getGistVersions("ghu_tok", GIST_ID, [REV_1], { fetchImpl: fetchMock })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls[1][0]).toBe(
      `https://api.github.com/gists/${GIST_ID}/commits?per_page=100&page=1`
    )
    const rev1 = result.versions.get(REV_1)
    expect(rev1?.status).toBe("fetched")
    if (rev1?.status === "fetched") {
      expect(rev1.committedAt).toBe("2023-02-03T04:05:06.000Z")
      expect(rev1.text).toBe("# CLA v1")
    }
  })
})

describe("getUsersByLogin (GraphQL)", () => {
  it("resolves partial data with per-alias NOT_FOUND and skips invalid/[bot] logins without querying", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        data: {
          u0: {
            databaseId: 42,
            login: "OctoCat",
            name: "The Octocat",
            avatarUrl: "https://avatars.githubusercontent.com/u/42",
            createdAt: "2011-01-25T18:44:36Z",
          },
          u1: null,
          u2: {
            databaseId: 99,
            login: "no-name-dev",
            name: null,
            avatarUrl: "https://avatars.githubusercontent.com/u/99",
            createdAt: "2020-03-04T05:06:07Z",
          },
        },
        errors: [
          {
            type: "NOT_FOUND",
            path: ["u1"],
            message: "Could not resolve to a User with the login of 'ghost-user'.",
          },
        ],
      })
    )

    const result = await getUsersByLogin(
      "ghu_tok",
      ["OctoCat", "octocat", "dependabot[bot]", "bad login!", "ghost-user", "no-name-dev"],
      { fetchImpl: fetchMock }
    )

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("https://api.github.com/graphql")
    const body = JSON.parse(String(init?.body)) as {
      query: string
      variables: Record<string, string>
    }
    expect(body.variables).toEqual({
      u0: "octocat",
      u1: "ghost-user",
      u2: "no-name-dev",
    })
    expect(body.query).toContain("$u0: String!")
    expect(body.query).toContain("u0: user(login: $u0)")

    expect(result.get("octocat")).toEqual({
      githubUserId: "42",
      login: "OctoCat",
      name: "The Octocat",
      avatarUrl: "https://avatars.githubusercontent.com/u/42",
      createdAt: "2011-01-25T18:44:36.000Z",
    })
    expect(result.get("no-name-dev")?.name).toBe("no-name-dev")
    expect(result.get("ghost-user")).toBeNull()
    expect(result.get("dependabot[bot]")).toBeNull()
    expect(result.get("bad login!")).toBeNull()
  })

  it("does not call fetch when all logins are invalid or bots", async () => {
    const fetchMock = vi.fn<typeof fetch>()
    const result = await getUsersByLogin("tok", ["dependabot[bot]", "-bad", ""], {
      fetchImpl: fetchMock,
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.get("dependabot[bot]")).toBeNull()
    expect(result.get("-bad")).toBeNull()
    expect(result.get("")).toBeNull()
  })

  it("chunks more than 100 valid logins into batches of u0..u99", async () => {
    const logins = Array.from({ length: 125 }, (_, i) => `user-${i}`)
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as { variables: Record<string, string> }
      const data: Record<string, unknown> = {}
      for (const [alias, login] of Object.entries(parsed.variables)) {
        const idx = Number.parseInt(login.replace("user-", ""), 10)
        data[alias] = {
          databaseId: 10_000 + idx,
          login,
          name: `User ${idx}`,
          avatarUrl: `https://avatars.githubusercontent.com/u/${10_000 + idx}`,
          createdAt: "2021-01-01T00:00:00Z",
        }
      }
      return jsonResponse({ data })
    })

    const result = await getUsersByLogin("tok", logins, { fetchImpl: fetchMock })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const firstVars = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).variables as Record<
      string,
      string
    >
    const secondVars = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).variables as Record<
      string,
      string
    >
    expect(Object.keys(firstVars)).toHaveLength(100)
    expect(firstVars.u0).toBe("user-0")
    expect(firstVars.u99).toBe("user-99")
    expect(Object.keys(secondVars)).toHaveLength(25)
    expect(secondVars.u0).toBe("user-100")
    expect(secondVars.u24).toBe("user-124")
    expect(result.size).toBe(125)
    expect(result.get("user-124")?.githubUserId).toBe("10124")
  })

  it("rethrows non-NOT_FOUND GraphQL errors and non-2xx HTTP errors", async () => {
    const fetchRateLimited = vi.fn<typeof fetch>().mockResolvedValue(
      jsonResponse({
        data: { u0: null },
        errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
      })
    )
    await expect(
      getUsersByLogin("tok", ["octocat"], { fetchImpl: fetchRateLimited })
    ).rejects.toThrow(MigrationGitHubError)

    const fetch502 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("bad gw", { status: 502 }))
    await expect(getUsersByLogin("tok", ["octocat"], { fetchImpl: fetch502 })).rejects.toThrow(
      MigrationGitHubError
    )
  })
})

describe("mock migration GitHub store", () => {
  it("serves seeded gist revisions, gist heads, users, and injected failures when USE_REAL_GITHUB_APP=false", async () => {
    vi.stubEnv("NODE_ENV", "test")
    vi.stubEnv("USE_REAL_GITHUB_APP", "false")

    seedMockMigrationGitHub({
      gists: [
        {
          gistId: GIST_ID,
          gistUrl: `https://gist.github.com/acme/${GIST_ID}`,
          revision: REV_1,
          fileName: "CLA.md",
          text: "# CLA v1",
          committedAt: "2024-01-01T00:00:00Z",
        },
        {
          gistId: GIST_ID,
          revision: REV_2,
          fileName: "CLA.md",
          text: "# CLA v2",
          committedAt: "2025-01-01T00:00:00Z",
        },
      ],
      users: [
        {
          githubUserId: "501",
          login: "Alice",
          name: "Alice Dev",
          avatarUrl: "https://avatars.githubusercontent.com/u/501",
          createdAt: "2019-06-01T00:00:00Z",
        },
      ],
    })

    const rev1 = await getGistRevision("mock-tok", GIST_ID, REV_1)
    expect(rev1.status).toBe("fetched")
    if (rev1.status === "fetched") {
      expect(rev1.text).toBe("# CLA v1")
      expect(rev1.sha256).toBe(await sha256Hex("# CLA v1"))
    }

    const head = await getGistHead("mock-tok", GIST_ID)
    expect(head.status).toBe("fetched")
    if (head.status === "fetched") {
      expect(head.revision).toBe(REV_2)
      expect(head.text).toBe("# CLA v2")
    }

    const batched = await getGistVersions("mock-tok", GIST_ID, [
      REV_1,
      REV_2,
      "3333333333333333333333333333333333333333",
    ])
    expect(batched.head).toEqual(head)
    expect(batched.versions.get(REV_1)?.status).toBe("fetched")
    expect(batched.versions.get(REV_2)).toEqual(head)
    expect(batched.versions.get("3333333333333333333333333333333333333333")?.status).toBe("missing")

    const users = await getUsersByLogin("mock-tok", ["alice", "unknown-dev", "dependabot[bot]"])
    expect(users.get("alice")?.githubUserId).toBe("501")
    expect(users.get("unknown-dev")).toBeNull()
    expect(users.get("dependabot[bot]")).toBeNull()

    seedMockMigrationGitHub({
      failures: {
        getUsersByLogin: { status: 429, message: "Rate limited", times: 1 },
      },
    })
    await expect(getUsersByLogin("mock-tok", ["alice"])).rejects.toThrow("Rate limited")
    expect((await getUsersByLogin("mock-tok", ["alice"])).get("alice")?.githubUserId).toBe("501")

    resetMockMigrationGitHub()
    expect((await getGistRevision("mock-tok", GIST_ID, REV_1)).status).toBe("missing")
    expect((await getUsersByLogin("mock-tok", ["alice"])).get("alice")).toBeNull()
  })

  it("recomputes head by max committedAt when explicitHead is false and validates failures before mutating state", async () => {
    vi.stubEnv("USE_REAL_GITHUB_APP", "false")

    seedMockMigrationGitHub({
      gists: [
        {
          gistId: GIST_ID,
          revision: REV_1,
          fileName: "CLA.md",
          text: "# CLA v1",
          committedAt: "2024-06-01T00:00:00Z",
        },
        {
          gistId: GIST_ID,
          revision: REV_2,
          fileName: "CLA.md",
          text: "# CLA v2",
          committedAt: "2025-01-01T00:00:00Z",
        },
      ],
    })
    const initialHead = await getGistHead("mock-tok", GIST_ID)
    expect(initialHead.status).toBe("fetched")
    if (initialHead.status === "fetched") {
      expect(initialHead.revision).toBe(REV_2)
    }

    // Moving the previous head (REV_2) to an earlier committedAt must promote REV_1.
    seedMockMigrationGitHub({
      gists: [
        {
          gistId: GIST_ID,
          revision: REV_2,
          fileName: "CLA.md",
          text: "# CLA v2 backdated",
          committedAt: "2023-01-01T00:00:00Z",
        },
      ],
    })
    const recomputedHead = await getGistHead("mock-tok", GIST_ID)
    expect(recomputedHead.status).toBe("fetched")
    if (recomputedHead.status === "fetched") {
      expect(recomputedHead.revision).toBe(REV_1)
    }

    // Invalid failure method name must throw before mutating gists or users.
    expect(() =>
      seedMockMigrationGitHub({
        users: [
          {
            githubUserId: "999",
            login: "should-not-be-seeded",
            name: "Nope",
            avatarUrl: "",
            createdAt: "2020-01-01T00:00:00Z",
          },
        ],
        failures: {
          notARealMethod: { status: 500 },
        } as unknown as Parameters<typeof seedMockMigrationGitHub>[0]["failures"],
      })
    ).toThrow(/Unknown mock migration GitHub method/)

    const users = await getUsersByLogin("mock-tok", ["should-not-be-seeded"])
    expect(users.get("should-not-be-seeded")).toBeNull()
  })
})
