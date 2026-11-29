export const SIGNERS_DEFAULT_PAGE_SIZE = 50
export const SIGNERS_MAX_PAGE_SIZE = 100

type SignerStatusFilter = "all" | "current" | "outdated"

/**
 * Strict positive integer parser for API query params.
 * Returns null for empty, non-digit, zero, negative, or unsafe integer strings.
 */
export function parseStrictPositiveInt(value: string | null): number | null {
  if (value === null) return null
  if (!/^[1-9]\d*$/.test(value)) return null
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null
  return parsed
}

/**
 * Lenient page param parser for page URL searchParams (`?currentPage=2`).
 * Missing or invalid values fall back to 1.
 */
export function parsePageSearchParam(value: string | string[] | null | undefined): number {
  const raw = Array.isArray(value) ? value[0] : value
  return parseStrictPositiveInt(raw ?? null) ?? 1
}

export function parseSignerStatusFilter(value: string | null): SignerStatusFilter | null {
  if (value === null) return "all"
  if (value === "all" || value === "current" || value === "outdated") return value
  return null
}

/**
 * Clamp page size to [1, SIGNERS_MAX_PAGE_SIZE] and resolve clamped page,
 * totalPages (at least 1), and SQL offset.
 */
export function resolvePaginationBounds(params: {
  page?: number
  pageSize?: number
  totalItems: number
}) {
  const rawPageSize = params.pageSize ?? SIGNERS_DEFAULT_PAGE_SIZE
  const pageSize = Math.min(
    SIGNERS_MAX_PAGE_SIZE,
    Math.max(1, Number.isFinite(rawPageSize) ? Math.floor(rawPageSize) : SIGNERS_DEFAULT_PAGE_SIZE)
  )
  const totalItems = Math.max(0, Math.floor(params.totalItems))
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize))
  const rawPage = params.page ?? 1
  const normalizedPage = Number.isFinite(rawPage) ? Math.floor(rawPage) : 1
  const page = Math.min(totalPages, Math.max(1, normalizedPage))
  const offset = (page - 1) * pageSize
  return { page, pageSize, totalItems, totalPages, offset }
}
