/**
 * Storage abstraction for uploaded CLA Assistant migration export files.
 *
 * - Production / configured environments (`BLOB_READ_WRITE_TOKEN` set):
 *   stores objects privately in Vercel Blob (`@vercel/blob` 2.x).
 * - Local development and tests (`BLOB_READ_WRITE_TOKEN` unset):
 *   stores files under `tmp/migration-files/` on local disk.
 *
 * Every operation validates the pathname against
 * `^migrations/<orgId>/<migrationId>/<safe-name>$` before touching storage.
 */

import { createHash, randomBytes } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, extname, resolve, sep } from "node:path"
import { BlobNotFoundError, del as blobDel, get as blobGet, put as blobPut } from "@vercel/blob"

const MIGRATION_PATHNAME_RE =
  /^migrations\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\/([A-Za-z0-9][A-Za-z0-9._-]{0,199})$/

const DEFAULT_LOCAL_ROOT = () => resolve(process.cwd(), "tmp", "migration-files")

export class InvalidMigrationPathnameError extends Error {
  constructor(pathname: string) {
    super(`Invalid migration file pathname: ${pathname}`)
    this.name = "InvalidMigrationPathnameError"
  }
}

export class MigrationFileNotFoundError extends Error {
  constructor(pathname: string) {
    super(`Migration file not found: ${pathname}`)
    this.name = "MigrationFileNotFoundError"
  }
}

type MigrationFileReadResult = {
  bytes: Uint8Array
  sha256: string
  size: number
}

type MigrationFilePutOptions = {
  contentType?: string
  addRandomSuffix?: boolean
  allowOverwrite?: boolean
}

type MigrationFilePutResult = {
  pathname: string
  sha256: string
  size: number
}

export type MigrationFileStore = {
  readonly kind: "blob" | "local"
  put(
    pathname: string,
    data: Uint8Array | Buffer | string,
    options?: MigrationFilePutOptions
  ): Promise<MigrationFilePutResult>
  read(pathname: string): Promise<MigrationFileReadResult>
  delete(pathname: string): Promise<void>
}

type BlobSdk = {
  put: typeof blobPut
  get: typeof blobGet
  del: typeof blobDel
}

/** True when `pathname` matches `^migrations/<orgId>/<migrationId>/<safe-name>$`. */
export function isValidMigrationPathname(pathname: string): boolean {
  if (!pathname || pathname.includes("..") || pathname.includes("\\") || pathname.includes("\0")) {
    return false
  }
  return MIGRATION_PATHNAME_RE.test(pathname)
}

/** Validate a migration file pathname, throwing `InvalidMigrationPathnameError` if invalid. */
export function assertValidMigrationPathname(pathname: string): string {
  if (!isValidMigrationPathname(pathname)) {
    throw new InvalidMigrationPathnameError(pathname)
  }
  return pathname
}

function toBytes(data: Uint8Array | Buffer | string): Uint8Array {
  if (typeof data === "string") {
    return new TextEncoder().encode(data)
  }
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

function sha256BytesHex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

async function readStreamToBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(value)
        total += value.byteLength
      }
    }
  } finally {
    reader.releaseLock()
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function appendRandomSuffix(pathname: string): string {
  const suffix = randomBytes(8).toString("hex")
  const ext = extname(pathname)
  if (ext && pathname.length > ext.length) {
    return `${pathname.slice(0, -ext.length)}-${suffix}${ext}`
  }
  return `${pathname}-${suffix}`
}

function resolveInsideRoot(rootDir: string, pathname: string): string {
  const normalizedRoot = resolve(rootDir)
  const target = resolve(normalizedRoot, pathname)
  if (!target.startsWith(`${normalizedRoot}${sep}`)) {
    throw new InvalidMigrationPathnameError(pathname)
  }
  return target
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  )
}

/** Vercel Blob (`@vercel/blob` 2.x, private) implementation. */
export function createBlobMigrationFileStore(options?: {
  token?: string
  sdk?: BlobSdk
}): MigrationFileStore {
  const sdk: BlobSdk = options?.sdk ?? { put: blobPut, get: blobGet, del: blobDel }
  const token = options?.token ?? process.env.BLOB_READ_WRITE_TOKEN

  return {
    kind: "blob",
    async put(pathname, data, putOptions) {
      assertValidMigrationPathname(pathname)
      const bytes = toBytes(data)
      const result = await sdk.put(pathname, Buffer.from(bytes), {
        access: "private",
        addRandomSuffix: putOptions?.addRandomSuffix ?? false,
        allowOverwrite: putOptions?.allowOverwrite ?? false,
        contentType: putOptions?.contentType,
        ...(token ? { token } : {}),
      })
      assertValidMigrationPathname(result.pathname)
      return {
        pathname: result.pathname,
        sha256: sha256BytesHex(bytes),
        size: bytes.byteLength,
      }
    },
    async read(pathname) {
      assertValidMigrationPathname(pathname)
      const result = await sdk.get(pathname, {
        access: "private",
        useCache: false,
        ...(token ? { token } : {}),
      })
      if (result?.statusCode !== 200 || !result.stream) {
        throw new MigrationFileNotFoundError(pathname)
      }
      const bytes = await readStreamToBytes(result.stream)
      return {
        bytes,
        sha256: sha256BytesHex(bytes),
        size: bytes.byteLength,
      }
    },
    async delete(pathname) {
      assertValidMigrationPathname(pathname)
      try {
        await sdk.del(pathname, token ? { token } : undefined)
      } catch (error) {
        if (error instanceof BlobNotFoundError) return
        throw error
      }
    },
  }
}

/** Local filesystem implementation rooted under `tmp/migration-files` (or `rootDir`). */
export function createLocalMigrationFileStore(options?: { rootDir?: string }): MigrationFileStore {
  const rootDir = resolve(options?.rootDir ?? DEFAULT_LOCAL_ROOT())

  return {
    kind: "local",
    async put(pathname, data, putOptions) {
      assertValidMigrationPathname(pathname)
      const finalPathname = putOptions?.addRandomSuffix ? appendRandomSuffix(pathname) : pathname
      assertValidMigrationPathname(finalPathname)

      const bytes = toBytes(data)
      const target = resolveInsideRoot(rootDir, finalPathname)
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, bytes, {
        flag: putOptions?.allowOverwrite ? "w" : "wx",
      })
      return {
        pathname: finalPathname,
        sha256: sha256BytesHex(bytes),
        size: bytes.byteLength,
      }
    },
    async read(pathname) {
      assertValidMigrationPathname(pathname)
      const target = resolveInsideRoot(rootDir, pathname)
      try {
        const buffer = await readFile(target)
        const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
        return {
          bytes,
          sha256: sha256BytesHex(bytes),
          size: bytes.byteLength,
        }
      } catch (error) {
        if (isEnoent(error)) {
          throw new MigrationFileNotFoundError(pathname)
        }
        throw error
      }
    },
    async delete(pathname) {
      assertValidMigrationPathname(pathname)
      const target = resolveInsideRoot(rootDir, pathname)
      await rm(target, { force: true })
    },
  }
}

/**
 * Return the active migration file store:
 * Vercel Blob (private) when `BLOB_READ_WRITE_TOKEN` is set, otherwise local
 * disk under `tmp/migration-files/`.
 */
/**
 * Whether uploads can be stored reliably. Local disk is fine in development
 * and tests, and on a self-hosted server with a persistent disk when
 * `MIGRATION_LOCAL_STORAGE=true`; a production deployment without either a
 * Blob store or that opt-in (for example on Vercel) can't keep the files.
 */
export function isMigrationStorageAvailable(): boolean {
  if (process.env.BLOB_READ_WRITE_TOKEN?.trim()) return true
  if (process.env.NODE_ENV !== "production") return true
  return process.env.MIGRATION_LOCAL_STORAGE === "true"
}

export function getMigrationFileStore(): MigrationFileStore {
  const token = process.env.BLOB_READ_WRITE_TOKEN?.trim()
  if (token) {
    return createBlobMigrationFileStore({ token })
  }
  return createLocalMigrationFileStore()
}
