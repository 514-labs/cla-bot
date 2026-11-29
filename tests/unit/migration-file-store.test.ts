import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BlobNotFoundError, type GetBlobResult, type PutBlobResult } from "@vercel/blob"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  assertValidMigrationPathname,
  createBlobMigrationFileStore,
  createLocalMigrationFileStore,
  getMigrationFileStore,
  InvalidMigrationPathnameError,
  isValidMigrationPathname,
  MigrationFileNotFoundError,
  type MigrationFileStore,
  isMigrationStorageAvailable,
} from "@/lib/migration/file-store"

const VALID_PATH = "migrations/org_1/mig_abc123/complete-history_2026.json"

function sha256(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex")
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("migration pathname validation", () => {
  it("accepts valid migrations/<orgId>/<migrationId>/<safe-name> paths", () => {
    expect(isValidMigrationPathname(VALID_PATH)).toBe(true)
    expect(isValidMigrationPathname("migrations/org-1/mig-2/export.csv")).toBe(true)
    expect(assertValidMigrationPathname(VALID_PATH)).toBe(VALID_PATH)
  })

  it("rejects traversal, schemes, extra slashes, hidden files, and control chars", () => {
    const invalidPaths = [
      "",
      "../migrations/org_1/mig_1/file.json",
      "migrations/org_1/mig_1/..",
      "migrations/org_1/../org_2/file.json",
      "migrations/org_1/mig_1/a..b.json",
      "migrations/org_1/mig_1/nested/file.json",
      "migrations//org_1/mig_1/file.json",
      "/migrations/org_1/mig_1/file.json",
      "other/org_1/mig_1/file.json",
      "https://blob.vercel-storage.com/migrations/org_1/mig_1/file.json",
      "file:///tmp/file.json",
      "migrations/org_1/mig_1/.env",
      "migrations/org_1/mig_1/file.json?x=1",
      "migrations/org_1/mig_1/file.json#frag",
      "migrations/org_1/mig_1/bad\\slash.json",
      "migrations/org_1/mig_1/null\0byte.json",
    ]

    for (const bad of invalidPaths) {
      expect(isValidMigrationPathname(bad), bad).toBe(false)
      expect(() => assertValidMigrationPathname(bad), bad).toThrow(InvalidMigrationPathnameError)
    }
  })
})

describe("createLocalMigrationFileStore", () => {
  let tempDir: string | null = null

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true })
      tempDir = null
    }
  })

  it("puts, reads with server-computed sha256 and size, and deletes idempotently", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "cla-bot-file-store-test-"))
    const store: MigrationFileStore = createLocalMigrationFileStore({ rootDir: tempDir })
    expect(store.kind).toBe("local")

    const payload = '[{"user_name":"octocat"}]'
    const expectedSha = sha256(payload)
    const putResult = await store.put(VALID_PATH, payload)
    expect(putResult).toEqual({
      pathname: VALID_PATH,
      sha256: expectedSha,
      size: Buffer.byteLength(payload, "utf8"),
    })

    const readResult = await store.read(VALID_PATH)
    expect(Buffer.from(readResult.bytes).toString("utf8")).toBe(payload)
    expect(readResult.sha256).toBe(expectedSha)
    expect(readResult.size).toBe(Buffer.byteLength(payload, "utf8"))

    await expect(store.put(VALID_PATH, "overwrite")).rejects.toThrow()

    const overwritten = await store.put(VALID_PATH, "updated", { allowOverwrite: true })
    expect(overwritten.sha256).toBe(sha256("updated"))

    await store.delete(VALID_PATH)
    await expect(store.read(VALID_PATH)).rejects.toThrow(MigrationFileNotFoundError)

    // Idempotent delete on missing file
    await expect(store.delete(VALID_PATH)).resolves.toBeUndefined()
  })

  it("supports addRandomSuffix while preserving extension and valid pathname shape", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "cla-bot-file-store-test-"))
    const store = createLocalMigrationFileStore({ rootDir: tempDir })

    const first = await store.put(VALID_PATH, "a", { addRandomSuffix: true })
    const second = await store.put(VALID_PATH, "b", { addRandomSuffix: true })

    expect(first.pathname).not.toBe(VALID_PATH)
    expect(first.pathname).not.toBe(second.pathname)
    expect(first.pathname.endsWith(".json")).toBe(true)
    expect(isValidMigrationPathname(first.pathname)).toBe(true)
    expect(Buffer.from((await store.read(first.pathname)).bytes).toString("utf8")).toBe("a")
  })

  it("rejects invalid pathnames across put, read, and delete", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "cla-bot-file-store-test-"))
    const store = createLocalMigrationFileStore({ rootDir: tempDir })

    await expect(store.put("migrations/org_1/../etc/passwd", "x")).rejects.toThrow(
      InvalidMigrationPathnameError
    )
    await expect(store.read("https://evil.example/a")).rejects.toThrow(
      InvalidMigrationPathnameError
    )
    await expect(store.delete("migrations/org_1/mig_1/a/b.json")).rejects.toThrow(
      InvalidMigrationPathnameError
    )
  })
})

describe("createBlobMigrationFileStore", () => {
  it("uses private access, computes sha256 and size from streamed bytes, and handles delete", async () => {
    const putSpy = vi.fn().mockImplementation(async (pathname: string) => {
      return {
        url: `https://store.private.blob.vercel-storage.com/${pathname}`,
        downloadUrl: `https://store.private.blob.vercel-storage.com/${pathname}?download=1`,
        pathname,
        contentType: "application/json",
        contentDisposition: 'inline; filename="complete-history_2026.json"',
        etag: '"etag-1"',
      } satisfies PutBlobResult
    })

    const chunk1 = new TextEncoder().encode('[{"user_name":')
    const chunk2 = new TextEncoder().encode('"octocat"}]')
    const fullBytes = new Uint8Array([...chunk1, ...chunk2])

    const getSpy = vi.fn().mockImplementation(async (pathname: string) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk1)
          controller.enqueue(chunk2)
          controller.close()
        },
      })
      return {
        statusCode: 200,
        stream,
        headers: new Headers(),
        blob: {
          url: `https://store.private.blob.vercel-storage.com/${pathname}`,
          downloadUrl: `https://store.private.blob.vercel-storage.com/${pathname}?download=1`,
          pathname,
          contentDisposition: 'inline; filename="complete-history_2026.json"',
          cacheControl: "private, max-age=0",
          uploadedAt: new Date("2026-01-01T00:00:00Z"),
          etag: '"etag-1"',
          contentType: "application/json",
          // Deliberately lie in metadata size to prove size is computed from actual bytes.
          size: 999_999,
        },
      } as unknown as GetBlobResult
    })

    const delSpy = vi.fn().mockResolvedValue(undefined)

    const store = createBlobMigrationFileStore({
      token: "vercel_blob_rw_test_token",
      sdk: { put: putSpy, get: getSpy, del: delSpy },
    })
    expect(store.kind).toBe("blob")

    const putResult = await store.put(VALID_PATH, fullBytes, {
      contentType: "application/json",
      addRandomSuffix: true,
    })
    expect(putSpy).toHaveBeenCalledWith(
      VALID_PATH,
      expect.any(Buffer),
      expect.objectContaining({
        access: "private",
        addRandomSuffix: true,
        allowOverwrite: false,
        contentType: "application/json",
        token: "vercel_blob_rw_test_token",
      })
    )
    expect(putResult).toEqual({
      pathname: VALID_PATH,
      sha256: sha256(fullBytes),
      size: fullBytes.byteLength,
    })

    const readResult = await store.read(VALID_PATH)
    expect(getSpy).toHaveBeenCalledWith(VALID_PATH, {
      access: "private",
      useCache: false,
      token: "vercel_blob_rw_test_token",
    })
    expect(readResult.bytes).toEqual(fullBytes)
    expect(readResult.sha256).toBe(sha256(fullBytes))
    expect(readResult.size).toBe(fullBytes.byteLength)

    await store.delete(VALID_PATH)
    expect(delSpy).toHaveBeenCalledWith(VALID_PATH, { token: "vercel_blob_rw_test_token" })
  })

  it("throws MigrationFileNotFoundError when Blob get returns null, ignores BlobNotFoundError on delete, and rethrows other delete errors", async () => {
    const putSpy = vi.fn()
    const getSpy = vi.fn().mockResolvedValue(null)
    const delSpy = vi
      .fn()
      .mockRejectedValueOnce(new BlobNotFoundError())
      .mockRejectedValueOnce(new Error("Blob API 503"))

    const store = createBlobMigrationFileStore({
      token: "vercel_blob_rw_test_token",
      sdk: { put: putSpy, get: getSpy, del: delSpy },
    })

    await expect(store.read(VALID_PATH)).rejects.toThrow(MigrationFileNotFoundError)
    await expect(store.delete(VALID_PATH)).resolves.toBeUndefined()
    await expect(store.delete(VALID_PATH)).rejects.toThrow("Blob API 503")
  })

  it("rejects invalid pathnames before calling the Blob SDK", async () => {
    const putSpy = vi.fn()
    const getSpy = vi.fn()
    const delSpy = vi.fn()
    const store = createBlobMigrationFileStore({
      token: "vercel_blob_rw_test_token",
      sdk: { put: putSpy, get: getSpy, del: delSpy },
    })

    await expect(store.put("https://evil.example/x", "a")).rejects.toThrow(
      InvalidMigrationPathnameError
    )
    await expect(store.read("migrations/org_1/mig_1/../x")).rejects.toThrow(
      InvalidMigrationPathnameError
    )
    await expect(store.delete("migrations/org_1/mig_1/extra/slash.csv")).rejects.toThrow(
      InvalidMigrationPathnameError
    )

    expect(putSpy).not.toHaveBeenCalled()
    expect(getSpy).not.toHaveBeenCalled()
    expect(delSpy).not.toHaveBeenCalled()
  })
})

describe("getMigrationFileStore", () => {
  it("picks local store when BLOB_READ_WRITE_TOKEN is unset and blob store when set", () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "")
    expect(getMigrationFileStore().kind).toBe("local")

    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_abc_123")
    expect(getMigrationFileStore().kind).toBe("blob")
  })
})

describe("isMigrationStorageAvailable", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("refuses local disk in production unless the operator opts in", () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "")
    vi.stubEnv("MIGRATION_LOCAL_STORAGE", "")
    expect(isMigrationStorageAvailable()).toBe(false)
    vi.stubEnv("MIGRATION_LOCAL_STORAGE", "true")
    expect(isMigrationStorageAvailable()).toBe(true)
  })

  it("allows a Blob store anywhere and local disk outside production", () => {
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "vercel_blob_rw_test")
    expect(isMigrationStorageAvailable()).toBe(true)
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "")
    vi.stubEnv("NODE_ENV", "test")
    expect(isMigrationStorageAvailable()).toBe(true)
  })
})
