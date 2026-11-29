/**
 * Helpers for the GitHub gists that hold CLA Assistant agreements.
 *
 * Every CLA Assistant signature records the gist URL and the exact revision
 * the signer was shown. We fetch that revision from GitHub ourselves, so the
 * values from the uploaded file are validated strictly before use.
 */

const GIST_HOST = "gist.github.com"
const API_HOST = "api.github.com"
const GIST_ID = /^[0-9a-f]+$/i
const GIST_REVISION = /^[0-9a-f]{40}$/i
const RAW_HOST = "gist.githubusercontent.com"

/** CLA Assistant never shows a gist file with this name (`reservedGistFileNames`). */
const RESERVED_FILE_NAMES = new Set(["metadata"])

export type GistFile = {
  filename?: string
  content?: string
  truncated?: boolean
  raw_url?: string
}

/**
 * The gist id from a gist URL, or null when invalid. CLA Assistant stores the
 * URL the admin linked (`https://gist.github.com/<owner>/<id>`, owner optional);
 * its own test fixtures also use the API form `https://api.github.com/gists/<id>`.
 */
export function parseGistId(gistUrl: string): string | null {
  let url: URL
  try {
    url = new URL(gistUrl.trim())
  } catch {
    return null
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null
  const segments = url.pathname.split("/").filter(Boolean)
  let id: string | undefined
  if (url.hostname === GIST_HOST && segments.length >= 1 && segments.length <= 2) {
    id = segments[segments.length - 1]
  } else if (url.hostname === API_HOST && segments.length === 2 && segments[0] === "gists") {
    id = segments[1]
  }
  if (!id || !GIST_ID.test(id)) return null
  return id.toLowerCase()
}

export function isValidGistRevision(revision: string): boolean {
  return GIST_REVISION.test(revision.trim())
}

/**
 * The agreement file of a gist revision, picked the way CLA Assistant does:
 * the first file, in the order GitHub returns them, not named `metadata`.
 */
export function pickAgreementFile(files: Record<string, GistFile>): {
  name: string
  file: GistFile
} | null {
  for (const [name, file] of Object.entries(files)) {
    if (!RESERVED_FILE_NAMES.has(name)) return { name, file }
  }
  return null
}

/** True when `rawUrl` points at GitHub's raw gist host, so it is safe to fetch. */
export function isTrustedGistRawUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl)
    return (
      url.protocol === "https:" &&
      url.hostname === RAW_HOST &&
      !url.username &&
      !url.password &&
      !url.port
    )
  } catch {
    return false
  }
}
