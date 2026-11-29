"use client"

import { ChevronDown, Upload } from "lucide-react"
import Link from "next/link"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

export function MigrateMenu({ orgSlug, className }: { orgSlug: string; className?: string }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={`gap-1.5 bg-transparent ${className ?? ""}`}
          data-testid="migrate-menu-trigger"
        >
          <Upload className="h-4 w-4" />
          Migrate
          <ChevronDown className="h-3.5 w-3.5 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem asChild>
          <Link
            href={`/admin/${encodeURIComponent(orgSlug)}/migrate`}
            className="cursor-pointer items-start gap-2.5"
            data-testid="migrate-from-cla-assistant"
          >
            <Upload className="mt-0.5 h-4 w-4" />
            <span className="flex flex-col">
              <span className="font-medium">From CLA Assistant</span>
              <span className="text-xs opacity-70">Agreement versions and signers</span>
            </span>
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
