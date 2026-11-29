/**
 * Next.js server startup hook.
 *
 * `vercel env pull` writes `VERCEL_URL=""` into `.env.local`, which `@next/env`
 * loads as an empty string. `@workflow/core` treats any defined `VERCEL_URL`
 * (including `""`) as a Vercel deployment and constructs `new URL("https://")`,
 * failing every local workflow run. Clearing an empty `VERCEL_URL` restores
 * local-world URL detection while leaving real Vercel deployments untouched.
 */
export function register() {
  if (process.env.VERCEL_URL === "") {
    delete process.env.VERCEL_URL
  }
}
