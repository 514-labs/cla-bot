"use client"

import { ArrowRight, Upload, X } from "lucide-react"
import Link from "next/link"
import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"

const dismissKey = (orgId: string) => `cla-bot:migration-callout-dismissed:${orgId}`

/**
 * Offered on a new org (no signers yet): "Coming from CLA Assistant?".
 * Dismissal is remembered per org in this browser.
 */
export function MigrationCallout({ orgId, orgSlug }: { orgId: string; orgSlug: string }) {
  const [dismissed, setDismissed] = useState(true)

  useEffect(() => {
    try {
      setDismissed(window.localStorage.getItem(dismissKey(orgId)) === "1")
    } catch {
      setDismissed(false)
    }
  }, [orgId])

  if (dismissed) return null

  const dismiss = () => {
    setDismissed(true)
    try {
      window.localStorage.setItem(dismissKey(orgId), "1")
    } catch {
      // Storage can be unavailable (private mode); hiding for this visit is enough.
    }
  }

  return (
    <div
      className="relative mb-6 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 rounded-lg border border-primary/30 bg-primary/5 py-4 pl-4 pr-12 text-sm md:grid-cols-[auto_minmax(0,1fr)_auto]"
      data-testid="migration-callout"
    >
      <Upload className="h-4 w-4 self-start text-primary md:mt-0.5" aria-hidden="true" />
      <div>
        <p className="font-medium text-foreground">Coming from CLA Assistant?</p>
        <p className="text-xs text-muted-foreground">
          Bring your agreement and its signers over, so people who already signed aren&apos;t asked
          again.
        </p>
      </div>
      <Button
        asChild
        variant="outline"
        size="sm"
        className="col-start-2 mt-3 justify-self-start bg-transparent md:col-start-auto md:mt-0"
      >
        <Link href={`/admin/${encodeURIComponent(orgSlug)}/migrate`}>
          Migrate from CLA Assistant
        </Link>
      </Button>
      <button
        type="button"
        onClick={dismiss}
        className="absolute right-2 top-2 grid h-8 w-8 place-items-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground"
        aria-label="Dismiss"
        data-testid="migration-callout-dismiss"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )
}

const BANNER_TEXT: Record<string, string> = {
  draft: "A migration from CLA Assistant is in progress.",
  analyzing: "Your CLA Assistant export is being read.",
  awaiting_review: "Your CLA Assistant migration is waiting for your review.",
  importing: "Your CLA Assistant migration is importing.",
  import_failed: "Your CLA Assistant import stopped. Retry or undo it.",
  imported: "Migrated from CLA Assistant. Finish switching over.",
  catching_up: "Catching up on recent CLA Assistant signatures.",
}

/** Shown on the org page while a migration isn't finished. */
export function MigrationBanner({ orgSlug, status }: { orgSlug: string; status: string }) {
  return (
    <div
      className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/30 bg-primary/5 px-4 py-3 text-sm"
      data-testid="migration-banner"
    >
      <span className="text-foreground">{BANNER_TEXT[status] ?? BANNER_TEXT.draft}</span>
      <Link
        href={`/admin/${encodeURIComponent(orgSlug)}/migrate`}
        className="inline-flex items-center gap-1 font-medium text-primary"
      >
        Continue
        <ArrowRight className="h-3.5 w-3.5" />
      </Link>
    </div>
  )
}
