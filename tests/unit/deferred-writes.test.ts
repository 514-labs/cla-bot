import { afterEach, describe, expect, it, vi } from "vitest"
import { settleDeferredWrites, trackDeferredWrite } from "@/lib/deferred-writes"

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("settleDeferredWrites", () => {
  it("waits for a tracked write to settle", async () => {
    const settled = trackDeferredWrite()
    let done = false
    const waiting = settleDeferredWrites().then(() => {
      done = true
    })

    await Promise.resolve()
    expect(done).toBe(false)

    settled()
    await waiting
    expect(done).toBe(true)
  })

  it("returns immediately when nothing is pending", async () => {
    await expect(settleDeferredWrites()).resolves.toBeUndefined()
  })

  it("gives up after the timeout when a write never settles", async () => {
    const settled = trackDeferredWrite()
    const started = Date.now()
    await settleDeferredWrites(20)
    expect(Date.now() - started).toBeGreaterThanOrEqual(15)
    settled()
  })

  it("does not track writes in production", async () => {
    vi.stubEnv("NODE_ENV", "production")
    trackDeferredWrite()
    const started = Date.now()
    await settleDeferredWrites(1000)
    expect(Date.now() - started).toBeLessThan(100)
  })
})
