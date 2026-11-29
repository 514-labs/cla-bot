import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { parseClaAssistantExport } from "@/lib/migration/cla-assistant/parse"

const fixture = (name: string) =>
  readFileSync(resolve(__dirname, "../fixtures/cla-assistant", name), "utf8")

describe("parseClaAssistantExport: JSON", () => {
  it("reads every row of a Complete History JSON export", () => {
    const result = parseClaAssistantExport("signatures.json", fixture("signatures.json"))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.format).toBe("json")
    expect(result.rows).toHaveLength(4)
    expect(result.rows[0]).toEqual({
      fileName: "signatures.json",
      rowNumber: 1,
      userName: "alice-chen",
      repoOwner: "acme",
      repoName: "sdk",
      gistName: "acme_cla.md",
      gistUrl: "https://gist.github.com/acme/0a1b2c3d4e5f60718293a4b5c6d7e8f9",
      gistVersion: "1111111111111111111111111111111111111111",
      signedAt: "2024-03-04T10:00:00.000Z",
      revokedAt: null,
      orgCla: true,
      customFields: { name: "Alice Chen", email: "alice@example.com" },
    })
  })

  it("keeps revoked dates and canonicalizes timestamps", () => {
    const result = parseClaAssistantExport(
      "a.json",
      JSON.stringify([
        {
          user_name: "x",
          gist_url: "https://gist.github.com/a/abc",
          gist_version: "1".repeat(40),
          signed_at: "2024-01-01T10:00:00Z",
          revoked_at: "2024-02-01T00:00:00+01:00",
        },
      ])
    )
    expect(result.ok && result.rows[0]).toMatchObject({
      signedAt: "2024-01-01T10:00:00.000Z",
      revokedAt: "2024-01-31T23:00:00.000Z",
    })
  })

  it("rejects the whole file when a row is unusable", () => {
    const row = (overrides: Record<string, unknown>) => ({
      user_name: "x",
      gist_url: "https://gist.github.com/a/abc",
      gist_version: "1".repeat(40),
      signed_at: "2024-01-01T10:00:00Z",
      ...overrides,
    })
    expect(
      parseClaAssistantExport("a.json", JSON.stringify([row({}), row({ user_name: "" })]))
    ).toEqual({
      ok: false,
      error: 'a.json: row 2 has no "user_name" value.',
    })
    expect(
      parseClaAssistantExport("a.json", JSON.stringify([row({ signed_at: "yesterday" })]))
    ).toEqual({ ok: false, error: 'a.json: row 1 has an unreadable "signed_at" date: yesterday' })
    for (const date of ["2024-01-01", "2024-01-01T10:00:00", "3", "Jan 1 2024"]) {
      expect(
        parseClaAssistantExport("a.json", JSON.stringify([row({ signed_at: date })])).ok,
        date
      ).toBe(false)
    }
    expect(parseClaAssistantExport("a.json", "[1]")).toEqual({
      ok: false,
      error: "a.json: row 1 is not an object.",
    })
    expect(parseClaAssistantExport("a.json", "[{")).toEqual({
      ok: false,
      error: "a.json: not valid JSON.",
    })
  })
})

describe("parseClaAssistantExport: CSV", () => {
  it("reads the semicolon CSV with display headers, BOM, quotes and custom columns", () => {
    const result = parseClaAssistantExport("cla-assistant.csv", fixture("cla-assistant.csv"))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.format).toBe("csv")
    expect(result.rows).toHaveLength(2)
    expect(result.rows[0]).toMatchObject({
      rowNumber: 1,
      userName: "bkowalski",
      repoName: "sdk",
      gistVersion: "2222222222222222222222222222222222222222",
      signedAt: "2025-01-19T08:00:00.000Z",
      revokedAt: null,
      orgCla: true,
      customFields: { Company: "Kowalski; Sons" },
    })
    expect(result.rows[1]).toMatchObject({
      userName: "mnakamura",
      orgCla: false,
      customFields: { Company: 'Say "hi" Ltd' },
    })
  })

  it("names the missing column", () => {
    const csv =
      '"User Name";"Gist URL";"Signed At"\n"x";"https://gist.github.com/a/abc";"2024-01-01"\n'
    expect(parseClaAssistantExport("export.csv", csv)).toEqual({
      ok: false,
      error:
        'export.csv: missing the "Gist Version" column. Use CLA Assistant\'s "Complete History as CSV" export.',
    })
  })

  it("rejects empty files and unclosed quotes", () => {
    expect(parseClaAssistantExport("e.csv", "")).toEqual({
      ok: false,
      error: "e.csv: the file is empty.",
    })
    expect(parseClaAssistantExport("q.csv", '"User Name";"Gist URL\n')).toEqual({
      ok: false,
      error: "q.csv: a quoted field is never closed.",
    })
  })

  const header = '"User Name";"Gist URL";"Gist Version";"Signed At"'
  const rev = "1".repeat(40)

  it("rejects rows with the wrong number of columns", () => {
    const csv = `${header}\n"x";"https://gist.github.com/a/abc";"${rev}";"2024-01-01T00:00:00Z";"extra"\n`
    expect(parseClaAssistantExport("w.csv", csv)).toEqual({
      ok: false,
      error: "w.csv: row 1 has 5 columns, expected 4.",
    })
  })

  it("keeps a quote in the middle of an unquoted field as text", () => {
    const csv = `${header};"Company"\nx;https://gist.github.com/a/abc;${rev};2024-01-01T00:00:00Z;Say "hi" Ltd\n`
    const result = parseClaAssistantExport("m.csv", csv)
    expect(result.ok && result.rows[0]?.customFields).toEqual({ Company: 'Say "hi" Ltd' })
  })
})
