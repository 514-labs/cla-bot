/**
 * Tracks background writes scheduled with `after()` or Workflow SDK `start()`
 * outside production, so the dev-only test-support endpoint can wait for them
 * before resetting or reading state. Without this, an async write from one
 * scenario can land after the next scenario's reset and skew its DB statement
 * count.
 */

import { WorkflowRunNotFoundError } from "workflow/errors"

const globalForDeferred = globalThis as unknown as { __pendingDeferredWrites?: Set<Promise<void>> }

function pendingWrites(): Set<Promise<void>> {
  if (!globalForDeferred.__pendingDeferredWrites) {
    globalForDeferred.__pendingDeferredWrites = new Set()
  }
  return globalForDeferred.__pendingDeferredWrites
}

const noop = () => {}
const DEFAULT_SETTLE_TIMEOUT_MS = 5000
const TERMINAL_WORKFLOW_STATUSES = new Set(["completed", "failed", "cancelled"])
const DEFAULT_WORKFLOW_POLL_INTERVAL_MS = 25

type TrackableWorkflowRun = {
  readonly status?: Promise<string>
}

/** Register a deferred write; call the returned function once it has settled. */
export function trackDeferredWrite(): () => void {
  if (process.env.NODE_ENV === "production") return noop
  let settle = noop
  const pending = new Promise<void>((resolve) => {
    settle = resolve
  })
  const writes = pendingWrites()
  writes.add(pending)
  return () => {
    writes.delete(pending)
    settle()
  }
}

/**
 * Register a workflow run started outside production so `settleDeferredWrites()`
 * waits until it reaches a terminal state.
 *
 * Polls `run.status` instead of awaiting `run.returnValue` because Workflow
 * SDK's `Run.pollReturnValue()` sleeps for a hardcoded 1 second per poll.
 */
export function trackWorkflowRun(
  run: TrackableWorkflowRun | null | undefined,
  options?: { pollIntervalMs?: number; maxWaitMs?: number }
): void {
  if (process.env.NODE_ENV === "production") return
  const firstCheck = run?.status
  if (!firstCheck || typeof firstCheck.then !== "function") return

  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_WORKFLOW_POLL_INTERVAL_MS
  const maxWaitMs = options?.maxWaitMs ?? DEFAULT_SETTLE_TIMEOUT_MS
  const settled = trackDeferredWrite()

  void (async () => {
    const deadline = Date.now() + maxWaitMs
    try {
      let pendingCheck: Promise<string> | undefined = firstCheck
      while (pendingCheck) {
        try {
          const status = await pendingCheck
          if (TERMINAL_WORKFLOW_STATUSES.has(status)) break
        } catch (error) {
          if (WorkflowRunNotFoundError.is(error)) break
          // Transient world/IO error: retry until the deadline.
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)))
        const nextCheck = run?.status
        if (!nextCheck || typeof nextCheck.then !== "function") break
        pendingCheck = nextCheck
      }
    } finally {
      settled()
    }
  })()
}

/** Wait until every tracked deferred write has settled, or the timeout passes. */
export async function settleDeferredWrites(timeoutMs = DEFAULT_SETTLE_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs
  const writes = pendingWrites()
  while (writes.size > 0 && Date.now() < deadline) {
    const remaining = deadline - Date.now()
    await Promise.race([
      Promise.allSettled([...writes]),
      new Promise((resolve) => setTimeout(resolve, remaining)),
    ])
  }
}
