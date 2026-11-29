"use client"

import { ChevronLeft, ChevronRight } from "lucide-react"
import Link from "next/link"
import { usePathname, useSearchParams } from "next/navigation"
import { Button } from "@/components/ui/button"

type SignersPageParam = "currentPage" | "outdatedPage"

type SignersPaginationProps = {
  param: SignersPageParam
  page: number
  pageSize: number
  totalPages: number
  total: number
  testId: string
  label: string
}

export function SignersPagination({
  param,
  page,
  pageSize,
  totalPages,
  total,
  testId,
  label,
}: SignersPaginationProps) {
  const pathname = usePathname()
  const searchParams = useSearchParams()

  if (totalPages <= 1) return null

  const hrefFor = (target: number) => {
    const next = new URLSearchParams(searchParams.toString())
    next.set("tab", "signers")
    if (target <= 1) next.delete(param)
    else next.set(param, String(target))
    return `${pathname}?${next.toString()}`
  }

  const first = (page - 1) * pageSize + 1
  const last = Math.min(page * pageSize, total)
  const hasPrevious = page > 1
  const hasNext = page < totalPages

  return (
    <nav
      className="flex items-center justify-between gap-3 px-1 pt-1 text-xs text-muted-foreground"
      aria-label={label}
      data-testid={testId}
    >
      <span className="whitespace-nowrap tabular-nums">
        {first}–{last} of {total}
      </span>
      <div className="flex items-center gap-1">
        {hasPrevious ? (
          <Button asChild variant="outline" size="sm" className="h-8 gap-1 bg-transparent px-2">
            <Link href={hrefFor(page - 1)} scroll={false} rel="prev">
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              Previous
            </Link>
          </Button>
        ) : (
          <Button variant="outline" size="sm" className="h-8 gap-1 bg-transparent px-2" disabled>
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            Previous
          </Button>
        )}
        <span className="hidden whitespace-nowrap px-2 tabular-nums sm:inline" aria-current="page">
          Page {page} of {totalPages}
        </span>
        {hasNext ? (
          <Button asChild variant="outline" size="sm" className="h-8 gap-1 bg-transparent px-2">
            <Link href={hrefFor(page + 1)} scroll={false} rel="next">
              Next
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </Button>
        ) : (
          <Button variant="outline" size="sm" className="h-8 gap-1 bg-transparent px-2" disabled>
            Next
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </Button>
        )}
      </div>
    </nav>
  )
}
