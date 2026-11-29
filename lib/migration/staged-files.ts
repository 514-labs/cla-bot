import type { MigrationFile } from "@/lib/db/migration-queries"
import { getMigrationFileStore } from "@/lib/migration/file-store"

class StagedFileChangedError extends Error {
  constructor(name: string) {
    super(
      `${name} changed after it was uploaded, so it can't be used. Cancel this migration and start a new one.`
    )
    this.name = "StagedFileChangedError"
  }
}

/**
 * Read an uploaded export and confirm it is byte-for-byte the file recorded at
 * upload (size and SHA-256), so a staged object that changed afterwards is
 * never analyzed or imported.
 */
export async function readStagedFile(file: MigrationFile): Promise<string> {
  const stored = await getMigrationFileStore().read(file.pathname)
  if (stored.size !== file.size || stored.sha256 !== file.sha256) {
    throw new StagedFileChangedError(file.name)
  }
  return new TextDecoder().decode(stored.bytes)
}
