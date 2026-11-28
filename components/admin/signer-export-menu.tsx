"use client"

import { ChevronDown, Download } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useIsMobile } from "@/hooks/use-mobile"
import type { SignerExportFormat } from "@/lib/admin/signer-export"

const OPTIONS: { format: SignerExportFormat; label: string; hint: string }[] = [
  { format: "csv", label: "Download CSV", hint: "For spreadsheets" },
  { format: "json", label: "Download JSON", hint: "For scripts and backups" },
]

export function SignerExportMenu({ orgSlug, disabled }: { orgSlug: string; disabled: boolean }) {
  const isMobile = useIsMobile()
  const baseHref = `/api/admin/orgs/${encodeURIComponent(orgSlug)}/signers/export`

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="gap-2 self-start bg-transparent"
          disabled={disabled}
          data-testid="signer-export-trigger"
        >
          <Download className="h-4 w-4" />
          Export
          <ChevronDown className="h-3.5 w-3.5 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={isMobile ? "start" : "end"} className="w-60">
        {OPTIONS.map((option) => (
          <DropdownMenuItem key={option.format} asChild>
            <a
              // No `download` attribute: the route's Content-Disposition makes a
              // success download in place, while an error (expired session,
              // lost admin access) shows its message instead of being saved
              // as a file.
              href={`${baseHref}?format=${option.format}`}
              className="cursor-pointer flex-col items-start gap-0"
              data-testid={`signer-export-${option.format}`}
            >
              <span className="font-medium">{option.label}</span>
              {/* Inherit the item color so the hint stays readable on the accent hover. */}
              <span className="text-xs opacity-70">{option.hint}</span>
            </a>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <p className="px-2 py-1.5 text-xs text-muted-foreground">
          Includes every signed version and the email captured at signing.
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
