const SIGNER_EXPORT_FORMATS = ["csv", "json"] as const
export type SignerExportFormat = (typeof SIGNER_EXPORT_FORMATS)[number]

/** Raw signature row as read from `cla_signatures` for an export. */
export type SignerExportSourceRow = {
  id: string
  userId: string
  githubUserIdAtSignature: string
  githubUsername: string
  name: string
  emailAtSignature: string
  emailVerifiedAtSignature: boolean
  signedAt: string
  claSha256: string
  consentTextVersion: string | null
  source: string
  migratedAt: string | null
}

/** One exported signature. Field names are the stable JSON contract. */
export type SignerExportRecord = {
  githubUserId: string
  githubUsername: string
  name: string
  email: string
  emailVerified: boolean
  signedAt: string
  claVersion: string
  claSha256: string
  isCurrentVersion: boolean
  isLatestForUser: boolean
  consentTextVersion: string | null
  /** "signed" in CLA Bot, or "migrated" from CLA Assistant. */
  source: string
  migratedAt: string | null
}

const CSV_COLUMNS: { header: string; key: keyof SignerExportRecord }[] = [
  { header: "github_user_id", key: "githubUserId" },
  { header: "github_username", key: "githubUsername" },
  { header: "name", key: "name" },
  { header: "email", key: "email" },
  { header: "email_verified", key: "emailVerified" },
  { header: "signed_at", key: "signedAt" },
  { header: "cla_version", key: "claVersion" },
  { header: "cla_sha256", key: "claSha256" },
  { header: "is_current_version", key: "isCurrentVersion" },
  { header: "is_latest_for_user", key: "isLatestForUser" },
  { header: "consent_text_version", key: "consentTextVersion" },
  { header: "source", key: "source" },
  { header: "migrated_at", key: "migratedAt" },
]

export function parseSignerExportFormat(value: string | null): SignerExportFormat | null {
  if (value === null) return "csv"
  return (SIGNER_EXPORT_FORMATS as readonly string[]).includes(value)
    ? (value as SignerExportFormat)
    : null
}

/**
 * Turns raw signature rows into export records, oldest first. A user's latest
 * signature is picked with the same ordering the admin Signers tab uses
 * (newest `signedAt`, then highest `id`).
 */
export function buildSignerExportRecords(
  rows: SignerExportSourceRow[],
  currentClaSha256: string | null
): SignerExportRecord[] {
  const latestByUser = new Map<string, SignerExportSourceRow>()
  for (const row of rows) {
    const latest = latestByUser.get(row.userId)
    if (!latest || compareSignatures(row, latest) > 0) {
      latestByUser.set(row.userId, row)
    }
  }

  return [...rows].sort(compareSignatures).map((row) => ({
    githubUserId: row.githubUserIdAtSignature,
    githubUsername: row.githubUsername,
    name: row.name,
    email: row.emailAtSignature,
    emailVerified: row.emailVerifiedAtSignature,
    signedAt: row.signedAt,
    claVersion: row.claSha256.slice(0, 7),
    claSha256: row.claSha256,
    isCurrentVersion: currentClaSha256 !== null && row.claSha256 === currentClaSha256,
    isLatestForUser: latestByUser.get(row.userId)?.id === row.id,
    consentTextVersion: row.consentTextVersion,
    source: row.source,
    migratedAt: row.migratedAt,
  }))
}

function compareSignatures(a: SignerExportSourceRow, b: SignerExportSourceRow) {
  if (a.signedAt !== b.signedAt) return a.signedAt < b.signedAt ? -1 : 1
  if (a.id !== b.id) return a.id < b.id ? -1 : 1
  return 0
}

/**
 * RFC 4180 CSV with CRLF line endings and a UTF-8 byte order mark, so Excel
 * reads non-ASCII names correctly.
 */
export function toSignerExportCsv(records: SignerExportRecord[]): string {
  const lines = [CSV_COLUMNS.map((column) => column.header).join(",")]
  for (const record of records) {
    lines.push(CSV_COLUMNS.map((column) => formatCsvCell(record[column.key])).join(","))
  }
  return `﻿${lines.join("\r\n")}\r\n`
}

// Cells starting with these characters are run as formulas by spreadsheet
// apps (CSV injection). Names and usernames come from users, so neutralize.
const FORMULA_PREFIX = /^[=+\-@\t\r\n]/

export function formatCsvCell(value: string | boolean | null): string {
  if (value === null) return ""
  let text = typeof value === "boolean" ? String(value) : value
  if (FORMULA_PREFIX.test(text)) {
    text = `'${text}`
  }
  if (/[",\r\n]/.test(text) || text !== text.trim()) {
    return `"${text.replaceAll('"', '""')}"`
  }
  return text
}

export function toSignerExportJson(params: {
  org: { slug: string; name: string }
  exportedAt: string
  currentClaSha256: string | null
  records: SignerExportRecord[]
}): string {
  return `${JSON.stringify(
    {
      org: params.org,
      exportedAt: params.exportedAt,
      currentClaSha256: params.currentClaSha256,
      signatures: params.records,
    },
    null,
    2
  )}\n`
}

export function buildSignerExportFileName(
  orgSlug: string,
  format: SignerExportFormat,
  exportedAt: string
) {
  const safeSlug = orgSlug.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
  return `${safeSlug}-signers-${exportedAt.slice(0, 10)}.${format}`
}
