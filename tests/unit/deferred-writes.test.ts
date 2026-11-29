import { afterEach, describe, expect, it, vi } from "vitest"
import { settleDeferredWrites, trackDeferredWrite, trackWorkflowRun } from "@/lib/deferred-writes"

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

describe("trackWorkflowRun", () => {
  it("waits until a tracked workflow run reaches a terminal status", async () => {
    let status = "running"
    let polls = 0
    const run = {
      get status() {
        polls += 1
        return Promise.resolve(status)
      },
    }

    trackWorkflowRun(run, { pollIntervalMs: 5 })
    let settled = false
    const waiting = settleDeferredWrites().then(() => {
      settled = true
    })

    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    expect(polls).toBeGreaterThanOrEqual(2)

    status = "completed"
    await waiting
    expect(settled).toBe(true)
  })

  it("settles when a tracked workflow run fails or is cancelled", async () => {
    for (const terminal of ["failed", "cancelled"]) {
      const run = {
        get status() {
          return Promise.resolve(terminal)
        },
      }
      trackWorkflowRun(run, { pollIntervalMs: 5 })
      await expect(settleDeferredWrites(500)).resolves.toBeUndefined()
    }
  })

  it("ignores mocked runs without a Promise status", async () => {
    trackWorkflowRun({} as { status?: Promise<string> })
    const started = Date.now()
    await settleDeferredWrites(1000)
    expect(Date.now() - started).toBeLessThan(100)
  })

  it("settles cleanly if polling run.status rejects", async () => {
    const run = {
      get status() {
        return Promise.reject(new Error("run vanished"))
      },
    }
    trackWorkflowRun(run, { pollIntervalMs: 5 })
    await expect(settleDeferredWrites(500)).resolves.toBeUndefined()
  })

  it("is a no-op in production", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const statusSpy = vi.fn(() => Promise.resolve("running"))
    const run = {
      get status() {
        return statusSpy()
      },
    }
    trackWorkflowRun(run, { pollIntervalMs: 5 })
    expect(statusSpy).not.toHaveBeenCalled()
    await expect(settleDeferredWrites(500)).resolves.toBeUndefined()
  })
})
