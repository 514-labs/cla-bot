import { afterEach, describe, expect, it, vi } from "vitest"
import { WorkflowRunNotFoundError } from "workflow/errors"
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

  it("settles immediately on WorkflowRunNotFoundError without retrying", async () => {
    let polls = 0
    const run = {
      get status() {
        polls += 1
        return Promise.reject(new WorkflowRunNotFoundError("wrun_missing"))
      },
    }
    trackWorkflowRun(run, { pollIntervalMs: 5, maxWaitMs: 500 })
    await expect(settleDeferredWrites(500)).resolves.toBeUndefined()
    expect(polls).toBe(1)
  })

  it("retries transient status-read errors until the run reaches a terminal status", async () => {
    let polls = 0
    const run = {
      get status() {
        polls += 1
        if (polls <= 2) {
          return Promise.reject(new Error("transient EAGAIN"))
        }
        return Promise.resolve("completed")
      },
    }
    trackWorkflowRun(run, { pollIntervalMs: 5, maxWaitMs: 500 })
    await expect(settleDeferredWrites(500)).resolves.toBeUndefined()
    expect(polls).toBe(3)
  })

  it("stops retrying persistent transient errors after maxWaitMs", async () => {
    let polls = 0
    const run = {
      get status() {
        polls += 1
        return Promise.reject(new Error("persistent read error"))
      },
    }
    const started = Date.now()
    trackWorkflowRun(run, { pollIntervalMs: 5, maxWaitMs: 30 })
    await expect(settleDeferredWrites(500)).resolves.toBeUndefined()
    expect(Date.now() - started).toBeGreaterThanOrEqual(20)
    expect(polls).toBeGreaterThanOrEqual(2)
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
