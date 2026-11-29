import { describe, expect, it, vi } from "vitest"
import { resolveGitHubEmail, selectGitHubEmail } from "@/lib/github/user-email"

describe("selectGitHubEmail", () => {
  it("marks the public profile email verified when /user/emails confirms it", () => {
    expect(
      selectGitHubEmail("Jane@Work.example", [
        { email: "jane@home.example", primary: true, verified: true },
        { email: "jane@work.example", primary: false, verified: true },
      ])
    ).toEqual({ email: "Jane@Work.example", verified: true, source: "profile" })
  })

  it("prefers the primary verified email when the profile email is not confirmed", () => {
    expect(
      selectGitHubEmail("jane@work.example", [
        { email: "jane@work.example", primary: false, verified: false },
        { email: "jane@home.example", primary: true, verified: true },
      ])
    ).toEqual({ email: "jane@home.example", verified: true, source: "primary_verified" })
  })

  it("falls back to any verified email", () => {
    expect(
      selectGitHubEmail(null, [
        { email: "a@example.com", primary: true, verified: false },
        { email: "b@example.com", primary: false, verified: true },
      ])
    ).toEqual({ email: "b@example.com", verified: true, source: "verified" })
  })

  it("keeps the profile email unverified when /user/emails is unavailable", () => {
    expect(selectGitHubEmail(" jane@work.example ", null)).toEqual({
      email: "jane@work.example",
      verified: false,
      source: "profile",
    })
  })

  it("uses an unverified listed email as a last resort", () => {
    expect(selectGitHubEmail("", [{ email: "a@example.com", verified: false }])).toEqual({
      email: "a@example.com",
      verified: false,
      source: "any",
    })
  })

  it("returns no email when nothing is available", () => {
    expect(selectGitHubEmail(undefined, null)).toEqual({
      email: "",
      verified: false,
      source: "none",
    })
    expect(selectGitHubEmail(undefined, [{ email: "  " }])).toEqual({
      email: "",
      verified: false,
      source: "none",
    })
  })
})

describe("resolveGitHubEmail", () => {
  function jsonResponse(status: number, body: unknown) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    })
  }

  it("verifies the profile email through /user/emails with the user token", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, [{ email: "jane@work.example", primary: true, verified: true }])
    )
    await expect(
      resolveGitHubEmail("token-123", "jane@work.example", fetchImpl as unknown as typeof fetch)
    ).resolves.toEqual({ email: "jane@work.example", verified: true, source: "profile" })

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toMatch(/\/user\/emails\?per_page=100$/)
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer token-123")
  })

  it("falls back to the unverified profile email when the App lacks the email permission", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(403, { message: "Resource not accessible by integration" })
    )
    await expect(
      resolveGitHubEmail("token", "jane@work.example", fetchImpl as unknown as typeof fetch)
    ).resolves.toEqual({ email: "jane@work.example", verified: false, source: "profile" })
  })

  it("returns no email when the request throws and there is no profile email", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network down")
    })
    await expect(
      resolveGitHubEmail("token", null, fetchImpl as unknown as typeof fetch)
    ).resolves.toEqual({ email: "", verified: false, source: "none" })
  })
})
