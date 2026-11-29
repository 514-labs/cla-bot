import { describe, expect, it } from "vitest"
import {
  isTrustedGistRawUrl,
  isValidGistRevision,
  parseGistId,
  pickAgreementFile,
} from "@/lib/migration/cla-assistant/gist"

describe("parseGistId", () => {
  it("accepts gist URLs with and without an owner", () => {
    expect(parseGistId("https://gist.github.com/acme/0A1b2c3d")).toBe("0a1b2c3d")
    expect(parseGistId("https://gist.github.com/bd1ea8ec8aa0357414e8")).toBe("bd1ea8ec8aa0357414e8")
  })

  it("accepts the API form used in CLA Assistant's own test fixtures", () => {
    expect(parseGistId("https://api.github.com/gists/10a5479e1ab38ec63566")).toBe(
      "10a5479e1ab38ec63566"
    )
    expect(parseGistId("https://api.github.com/users/10a5479e")).toBeNull()
  })

  it("rejects anything that is not a plain gist.github.com URL", () => {
    for (const url of [
      "http://gist.github.com/acme/abc",
      "https://gist.github.com.evil.example/acme/abc",
      "https://evil.example/gist.github.com/abc",
      "https://user:pw@gist.github.com/acme/abc",
      "https://gist.github.com:8443/acme/abc",
      "https://gist.github.com/a/b/abc",
      "https://gist.github.com/acme/not-hex",
      "not a url",
    ]) {
      expect(parseGistId(url), url).toBeNull()
    }
  })
})

describe("isValidGistRevision", () => {
  it("only accepts 40-character hex revisions", () => {
    expect(isValidGistRevision("a".repeat(40))).toBe(true)
    expect(isValidGistRevision("a".repeat(39))).toBe(false)
    expect(isValidGistRevision(`${"a".repeat(39)}/`)).toBe(false)
  })
})

describe("pickAgreementFile", () => {
  it("skips the metadata file like CLA Assistant", () => {
    const picked = pickAgreementFile({
      metadata: { content: "{}" },
      "cla.md": { content: "# CLA" },
      "other.md": { content: "# Other" },
    })
    expect(picked?.name).toBe("cla.md")
  })

  it("only skips the exact name metadata", () => {
    expect(pickAgreementFile({ "metadata.md": { content: "x" } })?.name).toBe("metadata.md")
    expect(pickAgreementFile({ metadata: { content: "{}" } })).toBeNull()
  })
})

describe("isTrustedGistRawUrl", () => {
  it("allows only GitHub's raw gist host over https", () => {
    expect(isTrustedGistRawUrl("https://gist.githubusercontent.com/acme/abc/raw/1/cla.md")).toBe(
      true
    )
    expect(isTrustedGistRawUrl("http://gist.githubusercontent.com/acme/abc/raw/1/cla.md")).toBe(
      false
    )
    expect(isTrustedGistRawUrl("https://evil.example/raw")).toBe(false)
    expect(
      isTrustedGistRawUrl("https://:pw@gist.githubusercontent.com/acme/abc/raw/1/cla.md")
    ).toBe(false)
  })
})
