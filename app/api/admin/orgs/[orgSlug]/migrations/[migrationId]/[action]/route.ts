import { randomUUID } from "node:crypto"
import { type HandleUploadBody, handleUpload } from "@vercel/blob/client"
import { type NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { getMigrationFileStore, isValidMigrationPathname } from "@/lib/migration/file-store"
import {
  cancelMigration,
  checkUploadAllowed,
  confirmMigration,
  discardUploadedFile,
  finishMigration,
  getMigrationPeople,
  MAX_MIGRATION_FILE_BYTES,
  migrationPathPrefix,
  registerMigrationFile,
  retryMigrationImport,
  type ServiceResult,
  startMigrationAnalysis,
  startMigrationCatchUp,
  undoMigrationForOrg,
  updateMigrationChecklist,
  updateMigrationSelection,
} from "@/lib/migration/service"
import { safeUploadName } from "@/lib/migration/upload-name"
import { parseStrictPositiveInt } from "@/lib/pagination"
import { authorizeOrgAccess } from "@/lib/server/org-access"

type Params = { params: Promise<{ orgSlug: string; migrationId: string; action: string }> }

const fileKind = z.enum(["initial", "catch_up"])
const registerBody = z.object({
  pathname: z.string().min(1),
  name: z.string().min(1),
  kind: fileKind,
})
const selectionBody = z.object({
  excludedSha256s: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(50),
  currentChoice: z.enum(["latest_migrated", "keep_current"]),
})
const acknowledgeBody = z.object({ acknowledgedMissingVersions: z.boolean().default(false) })
const checklistBody = z
  .object({ requiredCheck: z.boolean().optional(), claAssistantOff: z.boolean().optional() })
  .refine((value) => value.requiredCheck !== undefined || value.claAssistantOff !== undefined)
const PEOPLE_RESULTS = ["current", "must_sign_again", "skipped"] as const

function respond(result: ServiceResult<unknown>) {
  return result.ok
    ? NextResponse.json(result.value)
    : NextResponse.json({ error: result.error }, { status: result.status })
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json()
  } catch {
    return null
  }
}

const badRequest = (error: string) => NextResponse.json({ error }, { status: 400 })

export async function GET(request: NextRequest, { params }: Params) {
  const { orgSlug, migrationId, action } = await params
  const access = await authorizeOrgAccess(orgSlug)
  if (!access.ok) return NextResponse.json({ error: access.message }, { status: access.status })
  if (action !== "people") return NextResponse.json({ error: "Not found" }, { status: 404 })

  const search = request.nextUrl.searchParams
  const rawResult = search.get("result")
  if (
    rawResult !== null &&
    !PEOPLE_RESULTS.includes(rawResult as (typeof PEOPLE_RESULTS)[number])
  ) {
    return badRequest("Invalid result filter. Use current, must_sign_again or skipped.")
  }
  const rawPage = search.get("page")
  const page = rawPage === null ? 1 : parseStrictPositiveInt(rawPage)
  if (page === null) return badRequest("Invalid page parameter. Use a positive integer.")
  return respond(
    await getMigrationPeople(access.org, migrationId, {
      result: (rawResult ?? undefined) as (typeof PEOPLE_RESULTS)[number] | undefined,
      page,
    })
  )
}

export async function POST(request: NextRequest, { params }: Params) {
  const { orgSlug, migrationId, action } = await params

  if (action === "upload") return handleUploadRequest(request, orgSlug, migrationId)

  const access = await authorizeOrgAccess(orgSlug)
  if (!access.ok) return NextResponse.json({ error: access.message }, { status: access.status })
  const { org, user } = access

  switch (action) {
    case "files": {
      const body = registerBody.safeParse(await readJson(request))
      if (!body.success) return badRequest("Expected pathname, name and kind.")
      return respond(await registerMigrationFile(org, user, migrationId, body.data))
    }
    case "analyze":
      return respond(await startMigrationAnalysis(org, user, migrationId))
    case "selection": {
      const body = selectionBody.safeParse(await readJson(request))
      if (!body.success) return badRequest("Expected excludedSha256s and currentChoice.")
      return respond(await updateMigrationSelection(org, user, migrationId, body.data))
    }
    case "confirm": {
      const body = acknowledgeBody.safeParse((await readJson(request)) ?? {})
      if (!body.success) return badRequest("Invalid body.")
      return respond(await confirmMigration(org, user, migrationId, body.data))
    }
    case "retry":
      return respond(await retryMigrationImport(org, user, migrationId))
    case "cancel":
      return respond(await cancelMigration(org, user, migrationId))
    case "catch-up": {
      const body = acknowledgeBody.safeParse((await readJson(request)) ?? {})
      if (!body.success) return badRequest("Invalid body.")
      return respond(await startMigrationCatchUp(org, user, migrationId, body.data))
    }
    case "checklist": {
      const body = checklistBody.safeParse(await readJson(request))
      if (!body.success) return badRequest("Expected requiredCheck and/or claAssistantOff.")
      return respond(await updateMigrationChecklist(org, user, migrationId, body.data))
    }
    case "finish":
      return respond(await finishMigration(org, user, migrationId))
    case "undo":
      return respond(await undoMigrationForOrg(org, user, migrationId))
    default:
      return NextResponse.json({ error: "Not found" }, { status: 404 })
  }
}

/**
 * Uploads. With a Blob store configured, the browser uploads straight to
 * Vercel Blob: this route only issues a token (admin checked inside
 * `onBeforeGenerateToken`) and the browser then registers the file with
 * `files`. Without Blob (local development and tests), the browser posts the
 * file body here and it is stored and registered in one step.
 */
async function handleUploadRequest(request: NextRequest, orgSlug: string, migrationId: string) {
  const kindParam = fileKind.safeParse(request.nextUrl.searchParams.get("kind") ?? "initial")
  if (!kindParam.success) return badRequest("Invalid kind. Use initial or catch_up.")
  const kind = kindParam.data
  const store = getMigrationFileStore()

  if (store.kind === "blob") {
    const body = (await readJson(request)) as HandleUploadBody | null
    if (!body) return badRequest("Invalid upload request.")
    let refusal: { status: number; error: string } | null = null
    const refuse = (status: number, error: string) => {
      refusal = { status, error }
      return new Error(error)
    }
    try {
      const response = await handleUpload({
        request,
        body,
        onBeforeGenerateToken: async (pathname) => {
          const access = await authorizeOrgAccess(orgSlug)
          if (!access.ok) throw refuse(access.status, access.message)
          const allowed = await checkUploadAllowed(access.org, migrationId, kind)
          if (!allowed.ok) throw refuse(allowed.status, allowed.error)
          if (
            !isValidMigrationPathname(pathname) ||
            !pathname.startsWith(migrationPathPrefix(access.org.id, migrationId))
          ) {
            throw refuse(400, "Invalid file path.")
          }
          return {
            // Windows browsers report .csv as application/vnd.ms-excel when Excel is
            // installed; the content is parsed and validated after upload anyway.
            allowedContentTypes: [
              "application/json",
              "text/csv",
              "text/plain",
              "application/vnd.ms-excel",
              "application/octet-stream",
            ],
            maximumSizeInBytes: MAX_MIGRATION_FILE_BYTES,
            addRandomSuffix: true,
          }
        },
      })
      return NextResponse.json(response)
    } catch (error) {
      const known = refusal as { status: number; error: string } | null
      return NextResponse.json(
        { error: known?.error ?? (error instanceof Error ? error.message : "Upload was refused.") },
        { status: known?.status ?? 400 }
      )
    }
  }

  const access = await authorizeOrgAccess(orgSlug)
  if (!access.ok) return NextResponse.json({ error: access.message }, { status: access.status })
  const allowed = await checkUploadAllowed(access.org, migrationId, kind)
  if (!allowed.ok) return respond(allowed)
  const name = safeUploadName(request.nextUrl.searchParams.get("name") ?? "export")
  const declaredLength = Number(request.headers.get("content-length") ?? "0")
  if (declaredLength > MAX_MIGRATION_FILE_BYTES) {
    return NextResponse.json({ error: "The file is too large." }, { status: 413 })
  }
  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.byteLength === 0) return badRequest("The file is empty.")
  if (bytes.byteLength > MAX_MIGRATION_FILE_BYTES) {
    return NextResponse.json({ error: "The file is too large." }, { status: 413 })
  }
  const pathname = `${migrationPathPrefix(access.org.id, migrationId)}${randomUUID()}-${name}`
  await store.put(pathname, bytes)
  let registered: Awaited<ReturnType<typeof registerMigrationFile>>
  try {
    registered = await registerMigrationFile(access.org, access.user, migrationId, {
      pathname,
      name,
      kind,
    })
  } catch (error) {
    await discardUploadedFile(access.org, access.user, migrationId, pathname)
    throw error
  }
  if (!registered.ok) await discardUploadedFile(access.org, access.user, migrationId, pathname)
  return respond(registered)
}
