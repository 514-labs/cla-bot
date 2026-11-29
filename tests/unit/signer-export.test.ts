import { describe, expect, it } from "vitest"
import {
  buildSignerExportFileName,
  buildSignerExportRecords,
  formatCsvCell,
  parseSignerExportFormat,
  type SignerExportSourceRow,
  toSignerExportCsv,
  toSignerExportJson,
} from "@/lib/admin/signer-export"

const OLD_SHA = "a".repeat(64)
const CURRENT_SHA = "b".repeat(64)

function row(overrides: Partial<SignerExportSourceRow>): SignerExportSourceRow {
  return {
    id: "sig_1",
    userId: "user_1",
    githubUserIdAtSignature: "1001",
    githubUsername: "jane",
    name: "Jane Doe",
    emailAtSignature: "jane@example.com",
    emailVerifiedAtSignature: true,
    signedAt: "2026-01-01T00:00:00.000Z",
    claSha256: CURRENT_SHA,
    consentTextVersion: "v1",
    source: "signed",
    migratedAt: null,
    ...overrides,
  }
}

describe("parseSignerExportFormat", () => {
  it("defaults to csv only when the parameter is missing", () => {
    expect(parseSignerExportFormat(null)).toBe("csv")
    expect(parseSignerExportFormat("")).toBeNull()
  })

  it("accepts csv and json", () => {
    expect(parseSignerExportFormat("csv")).toBe("csv")
    expect(parseSignerExportFormat("json")).toBe("json")
  })

  it("rejects anything else", () => {
    expect(parseSignerExportFormat("xml")).toBeNull()
    expect(parseSignerExportFormat("CSV")).toBeNull()
  })
})

describe("buildSignerExportRecords", () => {
  it("keeps full history oldest first and flags each user's latest signature", () => {
    const rows = [
      row({
        id: "sig_3",
        userId: "user_2",
        githubUsername: "sam",
        signedAt: "2026-02-01T00:00:00.000Z",
      }),
      row({ id: "sig_2", signedAt: "2026-03-01T00:00:00.000Z" }),
      row({ id: "sig_1", claSha256: OLD_SHA, signedAt: "2026-01-01T00:00:00.000Z" }),
    ]

    const records = buildSignerExportRecords(rows, CURRENT_SHA)

    expect(records.map((r) => [r.githubUsername, r.signedAt.slice(0, 7)])).toEqual([
      ["jane", "2026-01"],
      ["sam", "2026-02"],
      ["jane", "2026-03"],
    ])
    expect(records.map((r) => r.isLatestForUser)).toEqual([false, true, true])
    expect(records.map((r) => r.isCurrentVersion)).toEqual([false, true, true])
    expect(records[0]?.claVersion).toBe("aaaaaaa")
    expect(records[0]?.claSha256).toBe(OLD_SHA)
  })

  it("breaks signedAt ties by id, like the Signers tab", () => {
    const rows = [row({ id: "sig_a", claSha256: OLD_SHA }), row({ id: "sig_b" })]
    const records = buildSignerExportRecords(rows, CURRENT_SHA)
    expect(records.map((r) => r.isLatestForUser)).toEqual([false, true])
  })

  it("marks nothing current when the org has no CLA hash", () => {
    const records = buildSignerExportRecords([row({})], null)
    expect(records[0]?.isCurrentVersion).toBe(false)
  })

  it("maps signing-time evidence fields", () => {
    const [record] = buildSignerExportRecords(
      [row({ emailAtSignature: "", emailVerifiedAtSignature: false, consentTextVersion: "v2" })],
      CURRENT_SHA
    )
    expect(record).toMatchObject({
      githubUserId: "1001",
      email: "",
      emailVerified: false,
      consentTextVersion: "v2",
    })
  })
})

describe("formatCsvCell", () => {
  it("leaves plain values alone", () => {
    expect(formatCsvCell("jane")).toBe("jane")
    expect(formatCsvCell(true)).toBe("true")
  })

  it("quotes commas, quotes and newlines", () => {
    expect(formatCsvCell("Doe, Jane")).toBe('"Doe, Jane"')
    expect(formatCsvCell('Jane "JD" Doe')).toBe('"Jane ""JD"" Doe"')
    expect(formatCsvCell("line1\nline2")).toBe('"line1\nline2"')
    expect(formatCsvCell(" padded ")).toBe('" padded "')
  })

  it("writes an empty cell for a missing value, like a migrated row's consent version", () => {
    expect(formatCsvCell(null)).toBe("")
  })

  it("neutralizes spreadsheet formulas", () => {
    expect(formatCsvCell('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"')
    expect(formatCsvCell("+1")).toBe("'+1")
    expect(formatCsvCell("-1")).toBe("'-1")
    expect(formatCsvCell("@SUM(A1)")).toBe("'@SUM(A1)")
    expect(formatCsvCell("\tcmd")).toBe("'\tcmd")
    expect(formatCsvCell("\n=1+1")).toBe('"\'\n=1+1"')
  })
})

describe("toSignerExportCsv", () => {
  it("writes a BOM, header row, and CRLF-terminated rows", () => {
    const csv = toSignerExportCsv(
      buildSignerExportRecords([row({ name: "Doe, Jane" })], CURRENT_SHA)
    )
    expect(csv.startsWith("﻿")).toBe(true)
    const lines = csv.slice(1).split("\r\n")
    expect(lines[0]).toBe(
      "github_user_id,github_username,name,email,email_verified,signed_at,cla_version,cla_sha256,is_current_version,is_latest_for_user,consent_text_version,source,migrated_at"
    )
    expect(lines[1]).toBe(
      `1001,jane,"Doe, Jane",jane@example.com,true,2026-01-01T00:00:00.000Z,bbbbbbb,${CURRENT_SHA},true,true,v1,signed,`
    )
    expect(lines[2]).toBe("")
    expect(lines).toHaveLength(3)
  })

  it("marks migrated rows with their source and migration time", () => {
    const csv = toSignerExportCsv(
      buildSignerExportRecords(
        [
          row({
            consentTextVersion: null,
            emailAtSignature: "",
            emailVerifiedAtSignature: false,
            source: "migrated",
            migratedAt: "2026-11-28T12:00:00.000Z",
          }),
        ],
        CURRENT_SHA
      )
    )
    expect(csv.slice(1).split("\r\n")[1]).toBe(
      `1001,jane,Jane Doe,,false,2026-01-01T00:00:00.000Z,bbbbbbb,${CURRENT_SHA},true,true,,migrated,2026-11-28T12:00:00.000Z`
    )
  })

  it("writes only the header when there are no signatures", () => {
    expect(toSignerExportCsv([]).slice(1).split("\r\n")).toHaveLength(2)
  })
})

describe("toSignerExportJson", () => {
  it("wraps records with org metadata", () => {
    const records = buildSignerExportRecords([row({})], CURRENT_SHA)
    const parsed = JSON.parse(
      toSignerExportJson({
        org: { slug: "acme", name: "Acme" },
        exportedAt: "2026-11-28T00:00:00.000Z",
        currentClaSha256: CURRENT_SHA,
        records,
      })
    )
    expect(parsed).toEqual({
      org: { slug: "acme", name: "Acme" },
      exportedAt: "2026-11-28T00:00:00.000Z",
      currentClaSha256: CURRENT_SHA,
      signatures: records,
    })
  })
})

describe("buildSignerExportFileName", () => {
  it("uses a safe slug and the export date", () => {
    expect(buildSignerExportFileName("Five One/Four", "csv", "2026-11-28T12:00:00.000Z")).toBe(
      "five-one-four-signers-2026-11-28.csv"
    )
    expect(buildSignerExportFileName("acme", "json", "2026-11-28T12:00:00.000Z")).toBe(
      "acme-signers-2026-11-28.json"
    )
  })
})
