import { describe, expect, it } from "vitest"
import { safeUploadName } from "@/lib/migration/upload-name"

describe("safeUploadName", () => {
  it("keeps ordinary export names", () => {
    expect(safeUploadName("signatures.json")).toBe("signatures.json")
    expect(safeUploadName("cla-assistant.csv")).toBe("cla-assistant.csv")
  })

  it("removes path tricks and odd characters", () => {
    expect(safeUploadName("../../etc/passwd")).toBe("etc_passwd")
    expect(safeUploadName(".hidden..json")).toBe("hidden.json")
    expect(safeUploadName("my export (1).csv")).toBe("my_export__1_.csv")
    expect(safeUploadName("___")).toBe("export")
    expect(safeUploadName("")).toBe("export")
  })

  it("caps the length", () => {
    expect(safeUploadName(`${"a".repeat(300)}.json`)).toHaveLength(120)
  })
})
