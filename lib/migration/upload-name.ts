/**
 * Safe file name for a migration upload, used by the browser and the server
 * alike: letters, digits, `.`, `_` and `-` only, no `..`, starting with a
 * letter or digit, and at most 120 characters so random prefixes and suffixes
 * still fit the storage path limit.
 */
export function safeUploadName(name: string): string {
  const cleaned = name
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 120)
  return cleaned || "export"
}
