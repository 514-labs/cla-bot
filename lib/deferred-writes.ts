/**
 * Tracks writes scheduled with `after()` outside production, so the dev-only
 * test-support endpoint can wait for them before resetting or reading state.
 * Without this, a deferred write from one scenario can land after the next
 * scenario's reset and skew its DB statement count.
 */

const globalForDeferred = globalThis as unknown as { __pendingDeferredWrites?: Set<Promise<void>> }

function pendingWrites(): Set<Promise<void>> {
  if (!globalForDeferred.__pendingDeferredWrites) {
    globalForDeferred.__pendingDeferredWrites = new Set()
  }
  return globalForDeferred.__pendingDeferredWrites
}

const noop = () => {}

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

/** Wait until every tracked deferred write has settled, or the timeout passes. */
export async function settleDeferredWrites(timeoutMs = 5000): Promise<void> {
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
