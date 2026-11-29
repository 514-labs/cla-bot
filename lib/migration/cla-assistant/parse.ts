/**
 * Parser for CLA Assistant signature exports.
 *
 * CLA Assistant (https://github.com/cla-assistant/cla-assistant) exports the
 * signature history of a linked repository or organization in two shapes,
 * both built in `src/client/src/controller/settings.js`:
 *
 * - "Complete History as JSON": an array with one object per signature.
 * - "Complete History as CSV": the same data, `;`-separated, with display-name
 *   headers. Custom CLA fields follow as extra keys / columns.
 *
 * Files are parsed in full or rejected: an error names the file, row and
 * column, so nothing is imported from a file we only partly understood.
 */

export type ClaAssistantSignatureRow = {
  fileName: string
  /** 1-based row number in the file (data rows only). */
  rowNumber: number
  userName: string
  repoOwner: string
  repoName: string
  gistName: string
  gistUrl: string
  gistVersion: string
  /** Canonical ISO 8601 timestamp. */
  signedAt: string
  /** Canonical ISO 8601 timestamp, or null when the signature was not revoked. */
  revokedAt: string | null
  orgCla: boolean
  customFields: Record<string, string>
}

export type ClaAssistantParseResult =
  | { ok: true; format: "json" | "csv"; rows: ClaAssistantSignatureRow[] }
  | { ok: false; error: string }

type FieldKey =
  | "userName"
  | "repoOwner"
  | "repoName"
  | "gistName"
  | "gistUrl"
  | "gistVersion"
  | "signedAt"
  | "revokedAt"
  | "orgCla"

const JSON_KEYS: Record<FieldKey, string> = {
  userName: "user_name",
  repoOwner: "repo_owner",
  repoName: "repo_name",
  gistName: "gist_name",
  gistUrl: "gist_url",
  gistVersion: "gist_version",
  signedAt: "signed_at",
  revokedAt: "revoked_at",
  orgCla: "org_cla",
}

const CSV_HEADERS: Record<FieldKey, string> = {
  userName: "User Name",
  repoOwner: "Repository Owner",
  repoName: "Repository Name",
  gistName: "CLA Title",
  gistUrl: "Gist URL",
  gistVersion: "Gist Version",
  signedAt: "Signed At",
  revokedAt: "Revoked At",
  orgCla: "Signed for Organization",
}

const REQUIRED_FIELDS: FieldKey[] = ["userName", "gistUrl", "gistVersion", "signedAt"]

class ParseError extends Error {}

export function parseClaAssistantExport(
  fileName: string,
  content: string
): ClaAssistantParseResult {
  const text = content.replace(/^﻿/, "")
  const trimmed = text.trimStart()
  try {
    if (trimmed.startsWith("[")) {
      return { ok: true, format: "json", rows: parseJsonExport(fileName, trimmed) }
    }
    if (trimmed.length === 0) {
      throw new ParseError(`${fileName}: the file is empty.`)
    }
    return { ok: true, format: "csv", rows: parseCsvExport(fileName, text) }
  } catch (error) {
    if (error instanceof ParseError) return { ok: false, error: error.message }
    throw error
  }
}

function parseJsonExport(fileName: string, text: string): ClaAssistantSignatureRow[] {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new ParseError(`${fileName}: not valid JSON.`)
  }
  if (!Array.isArray(data)) {
    throw new ParseError(`${fileName}: expected a JSON array of signatures.`)
  }

  const knownKeys = new Set(Object.values(JSON_KEYS))
  return data.map((entry, index) => {
    const rowNumber = index + 1
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ParseError(`${fileName}: row ${rowNumber} is not an object.`)
    }
    const record = entry as Record<string, unknown>
    const read = (field: FieldKey) => stringValue(record[JSON_KEYS[field]])
    const customFields: Record<string, string> = {}
    for (const [key, value] of Object.entries(record)) {
      if (!knownKeys.has(key)) customFields[key] = stringValue(value)
    }
    return buildRow(fileName, rowNumber, read, (field) => JSON_KEYS[field], customFields)
  })
}

function parseCsvExport(fileName: string, text: string): ClaAssistantSignatureRow[] {
  const headerLine = text.split(/\r?\n/, 1)[0] ?? ""
  const delimiter = headerLine.includes(";") ? ";" : ","
  const records = parseCsv(fileName, text, delimiter)
  const [header, ...dataRows] = records
  if (!header) throw new ParseError(`${fileName}: the file is empty.`)

  const columns = header.map((name) => name.trim())
  const indexOf = (field: FieldKey) => columns.indexOf(CSV_HEADERS[field])
  for (const field of REQUIRED_FIELDS) {
    if (indexOf(field) < 0) {
      throw new ParseError(
        `${fileName}: missing the "${CSV_HEADERS[field]}" column. Use CLA Assistant's "Complete History as CSV" export.`
      )
    }
  }

  const knownHeaders = new Set(Object.values(CSV_HEADERS))
  return dataRows
    .filter((cells) => cells.some((cell) => cell.trim().length > 0))
    .map((cells, index) => {
      const rowNumber = index + 1
      if (cells.length !== header.length) {
        throw new ParseError(
          `${fileName}: row ${rowNumber} has ${cells.length} columns, expected ${header.length}.`
        )
      }
      const read = (field: FieldKey) => {
        const at = indexOf(field)
        return at < 0 ? "" : (cells[at] ?? "").trim()
      }
      const customFields: Record<string, string> = {}
      columns.forEach((name, at) => {
        if (name && !knownHeaders.has(name)) customFields[name] = (cells[at] ?? "").trim()
      })
      return buildRow(fileName, rowNumber, read, (field) => CSV_HEADERS[field], customFields)
    })
}

function buildRow(
  fileName: string,
  rowNumber: number,
  read: (field: FieldKey) => string,
  columnName: (field: FieldKey) => string,
  customFields: Record<string, string>
): ClaAssistantSignatureRow {
  for (const field of REQUIRED_FIELDS) {
    if (!read(field)) {
      throw new ParseError(`${fileName}: row ${rowNumber} has no "${columnName(field)}" value.`)
    }
  }
  const revokedRaw = read("revokedAt")
  return {
    fileName,
    rowNumber,
    userName: read("userName"),
    repoOwner: read("repoOwner"),
    repoName: read("repoName"),
    gistName: read("gistName"),
    gistUrl: read("gistUrl"),
    gistVersion: read("gistVersion"),
    signedAt: canonicalTimestamp(fileName, rowNumber, columnName("signedAt"), read("signedAt")),
    revokedAt: revokedRaw
      ? canonicalTimestamp(fileName, rowNumber, columnName("revokedAt"), revokedRaw)
      : null,
    orgCla: read("orgCla").toLowerCase() === "true",
    customFields,
  }
}

/** ISO 8601 date-time with an explicit offset; zone-less or free-form dates are refused. */
const ISO_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/

function canonicalTimestamp(fileName: string, rowNumber: number, column: string, raw: string) {
  const time = ISO_WITH_OFFSET.test(raw) ? Date.parse(raw) : Number.NaN
  if (Number.isNaN(time)) {
    throw new ParseError(`${fileName}: row ${rowNumber} has an unreadable "${column}" date: ${raw}`)
  }
  return new Date(time).toISOString()
}

function stringValue(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value.trim()
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return JSON.stringify(value)
}

/** RFC 4180 style CSV with a configurable delimiter, quoted fields and embedded newlines. */
function parseCsv(fileName: string, text: string, delimiter: string): string[][] {
  const records: string[][] = []
  let record: string[] = []
  let field = ""
  let inQuotes = false

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inQuotes) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          inQuotes = false
        }
      } else {
        field += char
      }
      continue
    }
    if (char === '"' && field.length === 0) {
      inQuotes = true
    } else if (char === delimiter) {
      record.push(field)
      field = ""
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1
      record.push(field)
      records.push(record)
      record = []
      field = ""
    } else {
      field += char
    }
  }
  if (inQuotes) {
    throw new ParseError(`${fileName}: a quoted field is never closed.`)
  }
  if (field.length > 0 || record.length > 0) {
    record.push(field)
    records.push(record)
  }
  return records
}
