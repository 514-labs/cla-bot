"use client"

import { upload } from "@vercel/blob/client"
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ExternalLink,
  FileText,
  Loader2,
  Upload,
} from "lucide-react"
import Image from "next/image"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useCallback, useEffect, useRef, useState, useTransition } from "react"
import { toggleOrganizationActiveAction } from "@/app/admin/[orgSlug]/actions"
import { Github } from "@/components/icons/github"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { safeUploadName } from "@/lib/migration/upload-name"

type MigrateOrg = {
  id: string
  name: string
  slug: string
  avatarUrl: string
  isActive: boolean
  hasCla: boolean
  currentClaSha256: string | null
}

type MigrationFileSummary = {
  name: string
  size: number
  kind: "initial" | "catch_up"
  uploadedAt: string
}

type Migration = {
  id: string
  status: string
  files: MigrationFileSummary[]
  selection: {
    excludedSha256s: string[]
    currentChoice: "latest_migrated" | "keep_current"
  }
  counts: {
    people?: number
    current?: number
    mustSignAgain?: number
    skipped?: number
    signatureRows?: number
    signaturesToWrite?: number
    willSignAgain?: { githubUserId: string; login: string }[]
    foreignRepoOwners?: string[]
    newCurrentSha256?: string | null
  }
  checklist: { requiredCheck?: boolean; claAssistantOff?: boolean }
  catchUpSummary: Record<string, unknown> | null
  catchUpError: string | null
  error: string | null
  importedAt: string | null
  expiresAt: string | null
}

type CatchUpSummary = {
  status: "completed" | "needs_acknowledgment"
  importedSignatures: number
  newVersions: { sha256: string; signers: string[] }[]
  missingVersions: { gistUrl: string; revision: string; signatureCount: number }[]
  skippedDueToMissingVersion: string[]
}

type Version = {
  id: string
  sha256: string | null
  claText: string | null
  sources: { gistUrl?: string; revision?: string; fileName?: string }[]
  status: "fetched" | "missing"
  committedAt: string | null
  signatureCount: number
  firstSignedAt: string | null
  lastSignedAt: string | null
}

type Overview = {
  migration: Migration | null
  versions: Version[]
  uploadMode: "blob" | "local" | "unavailable"
  recheckDone?: boolean
}

type Person = {
  id: string
  usernameInFile: string
  githubLogin: string | null
  name: string | null
  avatarUrl: string | null
  result: "current" | "must_sign_again" | "skipped"
  skipReason: string | null
  newestSha256: string | null
  firstSignedAt: string | null
  skippedSignatures?: { revision: string; signedAt: string; reason: string }[]
}

const STEPS = ["Prepare", "Upload", "Agreements", "People", "Go live"] as const

const SKIP_REASONS: Record<string, string> = {
  bot_account: "Bot account. Use a bypass rule",
  github_user_not_found: "No GitHub account with this username",
  username_belongs_to_other_account: "This username belongs to a different CLA Bot account",
  account_created_after_signature: "GitHub account is newer than the signature",
  revoked: "Revoked in CLA Assistant",
  missing_version: "Agreement version no longer on GitHub",
  version_excluded: "Signed only versions you unticked",
}

const SKIPPED_SIGNATURE_REASONS: Record<string, string> = {
  revoked: "revoked in CLA Assistant",
  missing_version: "agreement version no longer on GitHub",
  version_excluded: "version you unticked",
}

const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : "unset")
const formatDate = (iso: string | null | undefined) =>
  iso
    ? new Date(iso).toLocaleDateString("en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      })
    : ""

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  const body = (await response.json().catch(() => ({}))) as { error?: string }
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`)
  return body as T
}

export function MigrateClient({
  org,
  initialOverview,
}: {
  org: MigrateOrg
  initialOverview: Overview
}) {
  const router = useRouter()
  const [overview, setOverview] = useState<Overview>(initialOverview)
  const [isActive, setIsActive] = useState(org.isActive)
  const [error, setError] = useState<string | null>(null)
  const [reviewStep, setReviewStep] = useState<"agreements" | "people">("agreements")
  const [isPending, startTransition] = useTransition()
  const base = `/api/admin/orgs/${encodeURIComponent(org.slug)}/migrations`
  const migration = overview.migration

  const refresh = useCallback(async () => {
    const next = await api<Overview>(base)
    setOverview(next)
    return next
  }, [base])

  const busy = migration && ["analyzing", "importing", "catching_up"].includes(migration.status)
  const waitingForRecheck = migration?.status === "imported" && isActive && !overview.recheckDone
  useEffect(() => {
    if (!busy && !waitingForRecheck) return
    const timer = setInterval(() => {
      refresh().catch(() => undefined)
    }, 2000)
    return () => clearInterval(timer)
  }, [busy, waitingForRecheck, refresh])

  const run = (task: () => Promise<unknown>) =>
    startTransition(async () => {
      setError(null)
      try {
        await task()
      } catch (taskError) {
        setError(taskError instanceof Error ? taskError.message : "Something went wrong.")
      }
    })

  const post = (action: string, body?: unknown) =>
    api(`${base}/${migration?.id}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    })

  const setActive = (next: boolean) =>
    run(async () => {
      const result = await toggleOrganizationActiveAction({ orgSlug: org.slug, isActive: next })
      if (!result.ok) throw new Error(result.error ?? "Couldn't change CLA Bot enforcement.")
      setIsActive(next)
      router.refresh()
      await refresh()
    })

  const terminal =
    migration &&
    ["completed", "cancelled", "expired", "failed", "undone"].includes(migration.status)
  const active = migration && !terminal ? migration : null

  useEffect(() => {
    if (active?.status !== "awaiting_review") setReviewStep("agreements")
  }, [active])

  let step = 1
  if (active) {
    if (active.status === "draft") step = isActive ? 1 : 2
    else if (active.status === "analyzing") step = 2
    else if (active.status === "awaiting_review") step = reviewStep === "people" ? 4 : 3
    else step = 5
  }

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-12">
      <Link
        href={`/admin/${org.slug}`}
        className="mb-6 inline-flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground"
      >
        <ArrowLeft className="h-3 w-3" />
        {org.name}
      </Link>

      <div className="mb-6 flex items-center gap-4">
        <Image
          src={org.avatarUrl || "/placeholder.svg"}
          alt={org.name}
          width={56}
          height={56}
          className="h-14 w-14 rounded-xl"
          sizes="56px"
        />
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight text-foreground">{org.name}</h1>
            {isActive ? (
              <Badge variant="outline" className="border-primary/30 text-primary">
                Active
              </Badge>
            ) : (
              <Badge variant="outline" className="border-amber-500/30 text-amber-500">
                Paused
              </Badge>
            )}
          </div>
          <p className="flex items-center gap-1 text-sm text-muted-foreground">
            <Github className="h-3 w-3" />
            {org.slug}
          </p>
        </div>
      </div>

      <Card data-testid="migration-card">
        <CardHeader className="gap-2 space-y-0">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <CardTitle className="text-base">Migrate from CLA Assistant</CardTitle>
            {active ? <StepBar step={step} /> : null}
          </div>
          <CardDescription>
            Bring your CLA Assistant agreements and signers over, so people who already signed
            aren&apos;t asked again.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {error ? (
            <div
              className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
              role="alert"
            >
              {error}
            </div>
          ) : null}

          {!active ? (
            <StartPanel
              previous={migration}
              pending={isPending}
              onStart={() =>
                run(async () => {
                  await api(base, { method: "POST" })
                  await refresh()
                })
              }
            />
          ) : step === 1 ? (
            <PreparePanel
              isActive={isActive}
              pending={isPending}
              onPause={() => setActive(false)}
              onCancel={() => run(async () => post("cancel").then(refresh))}
            />
          ) : step === 2 ? (
            <UploadPanel
              migration={active}
              org={org}
              base={base}
              uploadMode={overview.uploadMode}
              pending={isPending}
              run={run}
              refresh={refresh}
              onAnalyze={() => run(async () => post("analyze").then(refresh))}
              onCancel={() => run(async () => post("cancel").then(refresh))}
            />
          ) : step === 3 ? (
            <AgreementsPanel
              migration={active}
              versions={overview.versions}
              org={org}
              pending={isPending}
              onSelection={(selection) =>
                run(async () => {
                  const next = await api<Overview>(`${base}/${active.id}/selection`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(selection),
                  })
                  setOverview(next)
                })
              }
              onBack={() => run(async () => post("cancel").then(refresh))}
              onContinue={() => setReviewStep("people")}
            />
          ) : step === 4 ? (
            <PeoplePanel
              migration={active}
              versions={overview.versions}
              base={base}
              pending={isPending}
              onBack={() => setReviewStep("agreements")}
              onImport={(acknowledgedMissingVersions) =>
                run(async () => {
                  await post("confirm", { acknowledgedMissingVersions })
                  await refresh()
                })
              }
            />
          ) : (
            <GoLivePanel
              migration={active}
              org={org}
              base={base}
              uploadMode={overview.uploadMode}
              isActive={isActive}
              recheckDone={Boolean(overview.recheckDone)}
              pending={isPending}
              run={run}
              refresh={refresh}
              post={post}
              onActivate={() => setActive(true)}
              onPause={() => setActive(false)}
              onFinished={() => router.push(`/admin/${encodeURIComponent(org.slug)}`)}
            />
          )}
        </CardContent>
      </Card>
    </div>
  )
}

function StepBar({ step }: { step: number }) {
  return (
    <>
      <ol
        className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:flex"
        aria-label="Steps"
      >
        {STEPS.map((label, index) => {
          const number = index + 1
          return (
            <li key={label} className="flex items-center gap-1.5">
              {index > 0 ? <span aria-hidden="true">›</span> : null}
              <span
                className={
                  number === step
                    ? "font-semibold text-foreground"
                    : number < step
                      ? "text-primary"
                      : undefined
                }
                aria-current={number === step ? "step" : undefined}
              >
                {number} {label}
              </span>
            </li>
          )
        })}
      </ol>
      <p className="text-xs text-muted-foreground sm:hidden">
        Step {step} of {STEPS.length} ·{" "}
        <span className="font-semibold text-foreground">{STEPS[step - 1]}</span>
      </p>
    </>
  )
}

function StartPanel({
  previous,
  pending,
  onStart,
}: {
  previous: Migration | null
  pending: boolean
  onStart: () => void
}) {
  const messages: Record<string, string> = {
    completed: "Your last migration finished.",
    cancelled: "Your last migration was cancelled.",
    expired: "Your last migration expired before it was imported.",
    failed: "Your last migration failed.",
    undone: "Your last migration was undone.",
  }
  return (
    <div className="space-y-4">
      {previous ? (
        <p className="text-sm text-muted-foreground">{messages[previous.status] ?? ""}</p>
      ) : null}
      <p className="max-w-2xl text-sm text-muted-foreground">
        You&apos;ll pause CLA Bot, upload your CLA Assistant export, review the agreement versions
        and people, import them, then switch enforcement over.
      </p>
      <Button onClick={onStart} disabled={pending} data-testid="migration-start">
        {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
        Start migration
      </Button>
    </div>
  )
}

function PreparePanel({
  isActive,
  pending,
  onPause,
  onCancel,
}: {
  isActive: boolean
  pending: boolean
  onPause: () => void
  onCancel: () => void
}) {
  return (
    <div className="space-y-6">
      <p className="max-w-2xl text-sm text-muted-foreground">
        CLA Assistant keeps enforcing your CLA until the very end. Pause CLA Bot while you migrate,
        so contributors don&apos;t get two CLA requests and nobody is asked to sign in CLA Bot
        before their history arrives.
      </p>
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border px-4 py-3">
        <div>
          <div className="flex items-center gap-2 text-sm font-medium text-foreground">
            CLA Bot enforcement
            <Badge variant="outline" className="border-primary/30 text-primary">
              {isActive ? "On" : "Paused"}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            While paused, CLA Bot passes its check on every pull request and posts no comments.
          </p>
        </div>
        <Button onClick={onPause} disabled={pending || !isActive} data-testid="migration-pause">
          {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          Pause CLA Bot
        </Button>
      </div>
      <div>
        <p className="mb-2 text-sm font-semibold text-foreground">The plan</p>
        <ol className="list-decimal space-y-1.5 pl-5 text-sm text-foreground">
          <li>
            <b>Pause CLA Bot.</b> CLA Assistant stays in charge.
          </li>
          <li>
            <b>Bring over agreements and signers</b> from your CLA Assistant export.
          </li>
          <li>
            <b>Catch up</b> on anyone who signed in CLA Assistant during the migration.
          </li>
          <li>
            <b>Turn CLA Bot back on.</b> It rechecks every open pull request.
          </li>
          <li>
            <b>Require the CLA Bot check</b> in branch protection, then{" "}
            <b>turn off CLA Assistant</b>.
          </li>
        </ol>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
      </div>
    </div>
  )
}

type RunFn = (task: () => Promise<unknown>) => void

function useFileUpload(params: {
  org: MigrateOrg
  base: string
  migrationId: string
  uploadMode: "blob" | "local" | "unavailable"
  kind: "initial" | "catch_up"
  run: RunFn
  refresh: () => Promise<Overview>
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const uploadFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return
    params.run(async () => {
      try {
        for (const file of Array.from(files)) {
          if (params.uploadMode === "blob") {
            const safeName = safeUploadName(file.name)
            const blob = await upload(
              `migrations/${params.org.id}/${params.migrationId}/${safeName}`,
              file,
              {
                access: "private",
                handleUploadUrl: `${params.base}/${params.migrationId}/upload?kind=${params.kind}`,
              }
            )
            await api(`${params.base}/${params.migrationId}/files`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ pathname: blob.pathname, name: file.name, kind: params.kind }),
            })
          } else {
            await api(
              `${params.base}/${params.migrationId}/upload?kind=${params.kind}&name=${encodeURIComponent(file.name)}`,
              { method: "POST", body: file }
            )
          }
        }
      } finally {
        await params.refresh().catch(() => undefined)
      }
    })
    if (inputRef.current) inputRef.current.value = ""
  }
  return { inputRef, uploadFiles }
}

function FilePicker({
  label,
  hint,
  inputRef,
  onFiles,
  disabled,
  testId,
}: {
  label: string
  hint: string
  inputRef: React.RefObject<HTMLInputElement | null>
  onFiles: (files: FileList | null) => void
  disabled: boolean
  testId: string
}) {
  return (
    <label
      className="flex cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed px-5 py-6 text-center"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault()
        if (!disabled) onFiles(event.dataTransfer.files)
      }}
    >
      <Upload className="h-6 w-6 text-muted-foreground" aria-hidden="true" />
      <span className="text-sm font-medium text-foreground">
        {label} <span className="text-primary">choose files</span>
      </span>
      <span className="text-xs text-muted-foreground">{hint}</span>
      <input
        ref={inputRef}
        type="file"
        accept=".json,.csv,application/json,text/csv"
        multiple
        className="sr-only"
        disabled={disabled}
        onChange={(event) => onFiles(event.target.files)}
        data-testid={testId}
      />
    </label>
  )
}

function FileList({ files }: { files: MigrationFileSummary[] }) {
  if (files.length === 0) return null
  return (
    <ul className="space-y-2" data-testid="migration-files">
      {files.map((file) => (
        <li
          key={`${file.name}-${file.uploadedAt}`}
          className="flex items-center gap-3 rounded-lg border px-3 py-2.5 text-sm"
        >
          <FileText className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{file.name}</span>
          <span className="text-xs text-muted-foreground tabular-nums">
            {Math.max(1, Math.round(file.size / 1024))} KB
          </span>
        </li>
      ))}
    </ul>
  )
}

function UploadPanel({
  migration,
  org,
  base,
  uploadMode,
  pending,
  run,
  refresh,
  onAnalyze,
  onCancel,
}: {
  migration: Migration
  org: MigrateOrg
  base: string
  uploadMode: "blob" | "local" | "unavailable"
  pending: boolean
  run: RunFn
  refresh: () => Promise<Overview>
  onAnalyze: () => void
  onCancel: () => void
}) {
  const { inputRef, uploadFiles } = useFileUpload({
    org,
    base,
    migrationId: migration.id,
    uploadMode,
    kind: "initial",
    run,
    refresh,
  })
  const files = migration.files.filter((file) => file.kind === "initial")
  const analyzing = migration.status === "analyzing"

  if (analyzing) {
    return (
      <div
        className="flex items-center gap-3 text-sm text-foreground"
        data-testid="migration-analyzing"
      >
        <Loader2 className="h-4 w-4 animate-spin text-primary" />
        Reading your files, fetching agreement versions from GitHub and matching accounts. You can
        leave this page; the migration waits for you.
      </div>
    )
  }

  return (
    <div className="space-y-6">
      {migration.error ? (
        <p className="text-sm text-destructive">The last analysis failed: {migration.error}</p>
      ) : null}
      <div className="grid gap-5 md:grid-cols-2">
        <div className="self-start rounded-lg border px-4 py-3">
          <p className="mb-2 text-sm font-semibold text-foreground">Export from CLA Assistant</p>
          <ol className="list-decimal space-y-1.5 pl-5 text-sm text-foreground">
            <li>
              Sign in at{" "}
              <a
                href="https://cla-assistant.io"
                target="_blank"
                rel="noreferrer"
                className="text-primary"
              >
                cla-assistant.io
              </a>{" "}
              and open the report for your org or repository.
            </li>
            <li>Clear the version filter, so every CLA version is included.</li>
            <li>
              Click <b>Complete History as JSON</b>. CSV works too.
            </li>
            <li>Repeat for each repository linked to its own CLA.</li>
          </ol>
        </div>
        <div className="space-y-3">
          <p className="text-sm font-semibold text-foreground">Upload the files</p>
          {uploadMode === "unavailable" ? (
            <p
              className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs"
              data-testid="migration-storage-unavailable"
            >
              File uploads aren&apos;t set up on this CLA Bot installation yet. The operator needs
              to connect a Vercel Blob store (<code>BLOB_READ_WRITE_TOKEN</code>).
            </p>
          ) : null}
          <FilePicker
            label="Drop files here, or"
            hint="signatures.json or cla-assistant.csv. You can add several."
            inputRef={inputRef}
            onFiles={uploadFiles}
            disabled={pending || uploadMode === "unavailable"}
            testId="migration-file-input"
          />
          <FileList files={files} />
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel} disabled={pending}>
          Cancel
        </Button>
        <Button
          onClick={onAnalyze}
          disabled={pending || files.length === 0}
          data-testid="migration-analyze"
        >
          {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          Continue
        </Button>
      </div>
    </div>
  )
}

function AgreementsPanel({
  migration,
  versions,
  org,
  pending,
  onSelection,
  onBack,
  onContinue,
}: {
  migration: Migration
  versions: Version[]
  org: MigrateOrg
  pending: boolean
  onSelection: (selection: Migration["selection"]) => void
  onBack: () => void
  onContinue: () => void
}) {
  const [openSha, setOpenSha] = useState<string | null>(null)
  const excluded = new Set(migration.selection.excludedSha256s)
  const fetched = versions.filter((version) => version.status === "fetched" && version.sha256)
  const missing = versions.filter((version) => version.status === "missing")
  const latest = fetched.find((version) => !excluded.has(version.sha256 as string))
  const willSignAgain = migration.counts.willSignAgain ?? []
  const foreignOwners = migration.counts.foreignRepoOwners ?? []
  const choice = migration.selection.currentChoice

  const toggle = (sha: string) => {
    const next = new Set(excluded)
    if (next.has(sha)) next.delete(sha)
    else next.add(sha)
    onSelection({ ...migration.selection, excludedSha256s: [...next] })
  }

  return (
    <div className="space-y-6" data-testid="migration-agreements">
      <p className="max-w-3xl text-sm text-muted-foreground">
        We fetched the exact agreement text each person was shown, from the gist revision CLA
        Assistant recorded with their signature. Each version is added to your CLA history, and each
        signature stays with the version it was made on.
      </p>

      {foreignOwners.length > 0 ? (
        <div className="flex gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-sm">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
          <span>
            Some signatures are for repositories owned by {foreignOwners.join(", ")}, not {org.slug}
            . Check you uploaded the right export.
          </span>
        </div>
      ) : null}

      <div className="rounded-lg border">
        <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-4 border-b px-4 py-2.5 text-xs font-medium uppercase tracking-wider text-muted-foreground">
          <span className="w-4" aria-hidden="true" />
          <span>Agreement version</span>
          <span>Signatures</span>
        </div>
        {fetched.map((version) => {
          const sha = version.sha256 as string
          const isLatest = latest?.sha256 === sha
          return (
            <div
              key={version.id}
              className="border-b last:border-b-0"
              data-testid="migration-version"
            >
              <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 px-4 py-3">
                <input
                  type="checkbox"
                  checked={!excluded.has(sha)}
                  onChange={() => toggle(sha)}
                  disabled={pending}
                  aria-label={`Include version ${short(sha)}`}
                  className="h-4 w-4 accent-[hsl(163_69%_47%)]"
                />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="text-sm text-foreground">{short(sha)}</code>
                    {isLatest ? (
                      <Badge variant="outline" className="text-[11px] font-medium">
                        Latest
                      </Badge>
                    ) : null}
                  </div>
                  <p className="truncate text-xs text-muted-foreground">
                    {version.sources[0]?.fileName ?? "agreement"} ·{" "}
                    {version.firstSignedAt
                      ? `${formatDate(version.firstSignedAt)} to ${formatDate(version.lastSignedAt)}`
                      : "nobody signed this version yet"}{" "}
                    ·{" "}
                    <button
                      type="button"
                      className="text-primary"
                      onClick={() => setOpenSha(openSha === sha ? null : sha)}
                    >
                      {openSha === sha ? "Hide text" : "Show text"}
                    </button>
                  </p>
                </div>
                <span className="text-sm tabular-nums">{version.signatureCount}</span>
              </div>
              {openSha === sha ? (
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap border-t bg-background px-4 py-3 font-mono text-xs text-muted-foreground">
                  {version.claText}
                </pre>
              ) : null}
            </div>
          )
        })}
        {missing.map((version) => (
          <div
            key={version.id}
            className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 border-b px-4 py-3 opacity-70 last:border-b-0"
          >
            <input type="checkbox" disabled checked={false} aria-label="Unavailable version" />
            <div className="min-w-0">
              <code className="text-sm">{short(version.sources[0]?.revision)}</code>
              <p className="text-xs text-amber-500">
                Revision no longer on GitHub. These signatures can&apos;t be imported.
              </p>
            </div>
            <span className="text-sm tabular-nums">{version.signatureCount}</span>
          </div>
        ))}
      </div>

      {org.hasCla ? (
        <fieldset className="space-y-2">
          <legend className="mb-2 text-sm font-semibold text-foreground">
            Current CLA after migration
          </legend>
          <label className="flex gap-3 rounded-lg border px-4 py-3 text-sm">
            <input
              type="radio"
              className="mt-0.5 h-4 w-4 accent-[hsl(163_69%_47%)]"
              name="current-choice"
              checked={choice === "latest_migrated"}
              onChange={() =>
                onSelection({ ...migration.selection, currentChoice: "latest_migrated" })
              }
              disabled={pending}
            />
            <span>
              <span className="font-medium">
                Use the latest CLA Assistant version, <code>{short(latest?.sha256)}</code>
              </span>
              <span className="block text-xs text-muted-foreground">
                People who signed it aren&apos;t asked again.
              </span>
            </span>
          </label>
          <label className="flex gap-3 rounded-lg border px-4 py-3 text-sm">
            <input
              type="radio"
              className="mt-0.5 h-4 w-4 accent-[hsl(163_69%_47%)]"
              name="current-choice"
              checked={choice === "keep_current"}
              onChange={() =>
                onSelection({ ...migration.selection, currentChoice: "keep_current" })
              }
              disabled={pending}
            />
            <span>
              <span className="font-medium">
                Keep your current CLA Bot agreement, <code>{short(org.currentClaSha256)}</code>
              </span>
              <span className="block text-xs text-muted-foreground">
                Every migrated person is asked to sign it on their next pull request.
              </span>
            </span>
          </label>
        </fieldset>
      ) : null}

      {willSignAgain.length > 0 ? (
        <div
          className="flex gap-3 rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3 text-sm"
          data-testid="migration-will-sign-again"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
          <div>
            <p className="font-medium">
              {willSignAgain.length} {willSignAgain.length === 1 ? "person" : "people"} who signed{" "}
              <code>{short(org.currentClaSha256)}</code> in CLA Bot will be asked to sign again
            </p>
            <p className="text-xs text-muted-foreground">
              {willSignAgain.map((person) => `@${person.login}`).join(", ")}. Their signatures stay
              in your records under <code>{short(org.currentClaSha256)}</code>. Nothing is deleted.
            </p>
          </div>
        </div>
      ) : null}

      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onBack} disabled={pending}>
          Cancel migration
        </Button>
        <Button onClick={onContinue} disabled={pending} data-testid="migration-to-people">
          Continue
        </Button>
      </div>
    </div>
  )
}

function PeoplePanel({
  migration,
  versions,
  base,
  pending,
  onBack,
  onImport,
}: {
  migration: Migration
  versions: Version[]
  base: string
  pending: boolean
  onBack: () => void
  onImport: (acknowledgedMissingVersions: boolean) => void
}) {
  const [filter, setFilter] = useState<"" | Person["result"]>("")
  const [page, setPage] = useState(1)
  const [data, setData] = useState<{ people: Person[]; totalPages: number; total: number } | null>(
    null
  )
  const [loadError, setLoadError] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [confirmed, setConfirmed] = useState(false)
  const hasMissing = versions.some((version) => version.status === "missing")
  const counts = migration.counts

  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey re-runs the fetch on "Try again"
  useEffect(() => {
    let cancelled = false
    const query = new URLSearchParams({ page: String(page) })
    if (filter) query.set("result", filter)
    api<{ people: Person[]; totalPages: number; total: number }>(
      `${base}/${migration.id}/people?${query.toString()}`
    )
      .then((next) => {
        if (cancelled) return
        setLoadError(null)
        setData(next)
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setLoadError(error instanceof Error ? error.message : "Couldn't load the list.")
      })
    return () => {
      cancelled = true
    }
  }, [base, migration.id, filter, page, reloadKey])

  const chips: { label: string; value: "" | Person["result"]; count?: number }[] = [
    { label: "All", value: "", count: counts.people },
    { label: "Current", value: "current", count: counts.current },
    { label: "Must sign again", value: "must_sign_again", count: counts.mustSignAgain },
    { label: "Skipped", value: "skipped", count: counts.skipped },
  ]
  const importCount = (counts.current ?? 0) + (counts.mustSignAgain ?? 0)

  return (
    <div className="space-y-6" data-testid="migration-people">
      <div className="grid grid-cols-3 gap-3">
        <Tile value={counts.current} label="Current after migration" tone="ok" />
        <Tile value={counts.mustSignAgain} label="Must sign again" tone="warn" />
        <Tile value={counts.skipped} label="Skipped" />
      </div>
      <p className="text-xs text-muted-foreground">
        {counts.signatureRows ?? 0} signatures from {counts.people ?? 0} people. Every signature is
        imported on the version it was made on.
      </p>
      <div className="flex flex-wrap gap-1.5">
        {chips.map((chip) => (
          <button
            key={chip.label}
            type="button"
            onClick={() => {
              setFilter(chip.value)
              setPage(1)
            }}
            className={`rounded-full border px-3 py-1 text-xs ${
              filter === chip.value ? "bg-secondary text-foreground" : "text-muted-foreground"
            }`}
          >
            {chip.label} {chip.count ?? 0}
          </button>
        ))}
      </div>
      <div className="rounded-lg border">
        {(data?.people ?? []).map((person) => (
          <div
            key={person.id}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-b px-4 py-3 last:border-b-0"
            data-testid="migration-person"
          >
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-foreground">
                {person.name || `@${person.githubLogin ?? person.usernameInFile}`}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                @{person.githubLogin ?? person.usernameInFile}
                {person.skipReason
                  ? ` · ${SKIP_REASONS[person.skipReason] ?? person.skipReason}`
                  : ""}
                {person.newestSha256 ? ` · signed ${short(person.newestSha256)}` : ""}
              </p>
              {person.skippedSignatures && person.skippedSignatures.length > 0 ? (
                <ul
                  className="mt-1 space-y-0.5 text-xs text-amber-500"
                  data-testid="migration-person-skipped"
                >
                  {person.skippedSignatures.map((skip, index) => (
                    <li key={`${skip.revision}-${skip.signedAt}-${index}`}>
                      Not imported: <code>{short(skip.revision)}</code> signed{" "}
                      {formatDate(skip.signedAt)} ·{" "}
                      {SKIPPED_SIGNATURE_REASONS[skip.reason] ?? skip.reason}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
            <ResultBadge result={person.result} />
          </div>
        ))}
        {loadError ? (
          <div className="flex items-center justify-between gap-3 px-4 py-4 text-sm">
            <span className="text-destructive">{loadError}</span>
            <Button size="sm" variant="outline" onClick={() => setReloadKey((key) => key + 1)}>
              Try again
            </Button>
          </div>
        ) : data && data.people.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">Nobody here.</p>
        ) : null}
      </div>
      {data && data.totalPages > 1 ? (
        <div className="flex items-center justify-end gap-2 text-xs text-muted-foreground">
          <Button
            variant="outline"
            size="sm"
            disabled={page <= 1}
            onClick={() => setPage(page - 1)}
          >
            Previous
          </Button>
          <span className="tabular-nums">
            Page {page} of {data.totalPages}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={page >= data.totalPages}
            onClick={() => setPage(page + 1)}
          >
            Next
          </Button>
        </div>
      ) : null}
      <label className="flex gap-3 rounded-lg bg-secondary px-4 py-3 text-sm">
        <input
          type="checkbox"
          className="mt-0.5 h-4 w-4 shrink-0 accent-[hsl(163_69%_47%)]"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
          data-testid="migration-confirm-checkbox"
        />
        <span>
          I confirm these files are unedited CLA Assistant exports for this organization.
          {hasMissing ? " I've seen the agreement versions that couldn't be fetched." : ""}{" "}
          Signatures will be marked <b>Migrated from CLA Assistant</b>, with my name, in the signer
          list, exports and audit log.
        </span>
      </label>
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={onBack} disabled={pending}>
          Back
        </Button>
        <Button
          onClick={() => onImport(hasMissing)}
          disabled={pending || !confirmed || importCount === 0}
          data-testid="migration-import"
        >
          {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
          Import {importCount} {importCount === 1 ? "person" : "people"}
        </Button>
      </div>
    </div>
  )
}

function Tile({ value, label, tone }: { value?: number; label: string; tone?: "ok" | "warn" }) {
  const color =
    tone === "ok" ? "text-primary" : tone === "warn" ? "text-amber-500" : "text-foreground"
  return (
    <div className="rounded-lg border px-3 py-2.5">
      <p className={`text-xl font-bold tabular-nums ${color}`}>{value ?? 0}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
    </div>
  )
}

function ResultBadge({ result }: { result: Person["result"] }) {
  if (result === "current")
    return <Badge className="border-primary/30 bg-primary/10 text-primary">Current</Badge>
  if (result === "must_sign_again")
    return (
      <Badge variant="outline" className="border-amber-500/30 text-amber-500">
        Must sign again
      </Badge>
    )
  return (
    <Badge variant="outline" className="text-muted-foreground">
      Skipped
    </Badge>
  )
}

function GoLivePanel({
  migration,
  org,
  base,
  uploadMode,
  isActive,
  recheckDone,
  pending,
  run,
  refresh,
  post,
  onActivate,
  onPause,
  onFinished,
}: {
  migration: Migration
  org: MigrateOrg
  base: string
  uploadMode: "blob" | "local" | "unavailable"
  isActive: boolean
  recheckDone: boolean
  pending: boolean
  run: RunFn
  refresh: () => Promise<Overview>
  post: (action: string, body?: unknown) => Promise<unknown>
  onActivate: () => void
  onPause: () => void
  onFinished: () => void
}) {
  const { inputRef, uploadFiles } = useFileUpload({
    org,
    base,
    migrationId: migration.id,
    uploadMode,
    kind: "catch_up",
    run,
    refresh,
  })

  if (migration.status === "importing") {
    return (
      <div className="flex items-center gap-3 text-sm" data-testid="migration-importing">
        <Loader2 className="h-4 w-4 animate-spin text-primary" />
        Importing agreement versions and signatures. You can leave this page.
      </div>
    )
  }

  if (migration.status === "import_failed") {
    return (
      <div className="space-y-4">
        <p className="text-sm text-destructive">The import stopped: {migration.error}</p>
        <div className="flex gap-2">
          <Button onClick={() => run(async () => post("retry").then(refresh))} disabled={pending}>
            Retry import
          </Button>
          <Button
            variant="outline"
            onClick={() => run(async () => post("undo").then(refresh))}
            disabled={pending || isActive}
          >
            Undo migration
          </Button>
        </div>
      </div>
    )
  }

  const catchingUp = migration.status === "catching_up"
  const catchUpFiles = migration.files.filter((file) => file.kind === "catch_up")
  const checklist = migration.checklist
  const canTick = isActive && recheckDone
  const counts = migration.counts
  const importedPeople = (counts.current ?? 0) + (counts.mustSignAgain ?? 0)
  const catchUp = migration.catchUpSummary as CatchUpSummary | null
  const catchUpNeedsAck = catchUp?.status === "needs_acknowledgment"
  const runCatchUp = (acknowledgedMissingVersions: boolean) =>
    run(async () => post("catch-up", { acknowledgedMissingVersions }).then(refresh))

  return (
    <div className="space-y-6" data-testid="migration-go-live">
      <div className="flex gap-3 rounded-lg border border-primary/30 bg-primary/5 px-4 py-3 text-sm">
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <div>
          <p className="font-medium">
            Imported {importedPeople} {importedPeople === 1 ? "person" : "people"}
          </p>
          <p className="text-xs text-muted-foreground">
            {counts.newCurrentSha256 ? (
              <>
                <code>{short(counts.newCurrentSha256)}</code> is your current CLA.{" "}
              </>
            ) : null}
            {isActive ? "CLA Bot is on." : "CLA Bot is still paused."}
          </p>
        </div>
      </div>

      <div>
        <p className="mb-2 text-sm font-semibold text-foreground">Go live, in this order</p>
        <ol className="divide-y">
          <ChecklistItem
            done={catchUp?.status === "completed" && !catchingUp && !migration.catchUpError}
            title="Catch up on recent signatures"
            body="Download a new export from CLA Assistant and upload it, to add anyone who signed since your first export."
          >
            <div className="flex flex-wrap items-center gap-2">
              <FilePicker
                label="Fresh export:"
                hint="Only new signatures are added."
                inputRef={inputRef}
                onFiles={uploadFiles}
                disabled={pending || catchingUp}
                testId="migration-catch-up-input"
              />
              <Button
                size="sm"
                variant="outline"
                disabled={pending || catchingUp || catchUpFiles.length === 0}
                onClick={() => runCatchUp(false)}
                data-testid="migration-catch-up"
              >
                {catchingUp ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                Run catch-up
              </Button>
            </div>
            {migration.catchUpError ? (
              <p className="text-xs text-destructive">{migration.catchUpError}</p>
            ) : null}
            {catchUpNeedsAck && catchUp ? (
              <div
                className="space-y-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs"
                data-testid="migration-catch-up-needs-ack"
              >
                <p>
                  {catchUp.missingVersions.length} agreement{" "}
                  {catchUp.missingVersions.length === 1 ? "revision" : "revisions"} in the new
                  export
                  {catchUp.missingVersions.length === 1 ? " is" : " are"} no longer on GitHub, so
                  these signatures can&apos;t be imported:{" "}
                  {catchUp.skippedDueToMissingVersion.map((login) => `@${login}`).join(", ") ||
                    "none"}
                  . Nothing was imported yet.
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending || catchingUp}
                  onClick={() => runCatchUp(true)}
                  data-testid="migration-catch-up-acknowledge"
                >
                  Import the rest
                </Button>
              </div>
            ) : null}
            {catchUp?.status === "completed" && !catchingUp ? (
              <p className="text-xs text-muted-foreground" data-testid="migration-catch-up-summary">
                Added {catchUp.importedSignatures}{" "}
                {catchUp.importedSignatures === 1 ? "signature" : "signatures"}.
                {catchUp.newVersions.length > 0
                  ? ` New agreement versions were archived, not made current: ${catchUp.newVersions
                      .map(
                        (version) =>
                          `${short(version.sha256)} (signed by ${version.signers
                            .map((login) => `@${login}`)
                            .join(", ")}, who will be asked to sign again)`
                      )
                      .join("; ")}.`
                  : ""}
              </p>
            ) : null}
          </ChecklistItem>
          <ChecklistItem
            done={isActive}
            title="Turn on CLA Bot"
            body="CLA Bot starts enforcing again and rechecks every open pull request."
          >
            {isActive ? (
              recheckDone ? null : (
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" /> Rechecking open pull requests…
                </p>
              )
            ) : (
              <Button
                size="sm"
                onClick={onActivate}
                disabled={pending}
                data-testid="migration-activate"
              >
                Turn on CLA Bot
              </Button>
            )}
          </ChecklistItem>
          <ChecklistItem
            done={Boolean(checklist.requiredCheck)}
            locked={!canTick}
            title="Require the CLA Bot check"
            body="In branch protection or rulesets, add “CLA Bot / Contributor License Agreement” and remove “license/cla”."
          >
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" asChild>
                <a
                  href={`https://github.com/organizations/${org.slug}/settings/rules`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open settings <ExternalLink className="h-3 w-3" />
                </a>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!canTick || pending}
                onClick={() =>
                  run(async () =>
                    post("checklist", { requiredCheck: !checklist.requiredCheck }).then(refresh)
                  )
                }
                data-testid="migration-check-required"
              >
                {checklist.requiredCheck ? "Mark not done" : "Mark done"}
              </Button>
            </div>
          </ChecklistItem>
          <ChecklistItem
            done={Boolean(checklist.claAssistantOff)}
            locked={!canTick}
            title="Turn off CLA Assistant"
            body="Unlink your org and repositories at cla-assistant.io, so contributors don't see two CLA comments."
          >
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" asChild>
                <a href="https://cla-assistant.io" target="_blank" rel="noreferrer">
                  Open CLA Assistant <ExternalLink className="h-3 w-3" />
                </a>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!canTick || pending}
                onClick={() =>
                  run(async () =>
                    post("checklist", { claAssistantOff: !checklist.claAssistantOff }).then(refresh)
                  )
                }
                data-testid="migration-check-assistant-off"
              >
                {checklist.claAssistantOff ? "Mark not done" : "Mark done"}
              </Button>
            </div>
          </ChecklistItem>
        </ol>
      </div>

      <div className="flex flex-wrap justify-end gap-2">
        <Button
          variant="outline"
          disabled={pending || catchingUp}
          onClick={() => (isActive ? onPause() : run(async () => post("undo").then(refresh)))}
          data-testid="migration-undo"
        >
          {isActive ? "Pause CLA Bot to undo" : "Undo migration"}
        </Button>
        <Button
          disabled={
            pending ||
            !checklist.requiredCheck ||
            !checklist.claAssistantOff ||
            catchingUp ||
            catchUpNeedsAck
          }
          onClick={() =>
            run(async () => {
              await post("finish")
              onFinished()
            })
          }
          data-testid="migration-finish"
        >
          Finish
        </Button>
      </div>
    </div>
  )
}

function ChecklistItem({
  done,
  locked,
  title,
  body,
  children,
}: {
  done: boolean
  locked?: boolean
  title: string
  body: string
  children?: React.ReactNode
}) {
  return (
    <li className={`flex gap-3 py-3 ${locked ? "opacity-60" : ""}`}>
      <span
        className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded border ${
          done ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground"
        }`}
        aria-hidden="true"
      >
        {done ? <Check className="h-3 w-3" /> : null}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <div>
          <p className="text-sm font-medium text-foreground">
            {title}
            <span className="sr-only">{done ? " (done)" : locked ? " (locked)" : ""}</span>
          </p>
          <p className="text-xs text-muted-foreground">{body}</p>
        </div>
        {children}
      </div>
    </li>
  )
}
