import { getGitHubApiBaseUrl } from "@/lib/github/base-urls"

type GitHubEmailSource = "profile" | "primary_verified" | "verified" | "any" | "none"

export type ResolvedGitHubEmail = {
  email: string
  /** True only when GitHub's `/user/emails` response marks the address verified. */
  verified: boolean
  source: GitHubEmailSource
}

export type GitHubEmailEntry = {
  email?: string
  primary?: boolean
  verified?: boolean
}

const NO_EMAIL: ResolvedGitHubEmail = { email: "", verified: false, source: "none" }

/**
 * Picks the email to record for a user and whether GitHub verified it.
 *
 * `emails` is the `/user/emails` response, or null when that endpoint is not
 * available (for a GitHub App, it needs the "Email addresses: Read-only"
 * account permission). Verification is only claimed from that response, never
 * inferred from the public profile email alone.
 *
 * Preference order:
 * 1. The public profile email, when `/user/emails` confirms it is verified
 *    (respects the address the user chose to show).
 * 2. The primary verified email.
 * 3. Any other verified email.
 * 4. The public profile email, unverified.
 * 5. Any listed email, with GitHub's verification flag.
 */
export function selectGitHubEmail(
  profileEmail: unknown,
  emails: GitHubEmailEntry[] | null
): ResolvedGitHubEmail {
  const profile = typeof profileEmail === "string" ? profileEmail.trim() : ""
  const entries = (emails ?? []).filter(
    (entry): entry is GitHubEmailEntry & { email: string } =>
      typeof entry.email === "string" && entry.email.trim().length > 0
  )

  if (profile) {
    const match = entries.find((entry) => entry.email.toLowerCase() === profile.toLowerCase())
    if (match?.verified) {
      return { email: profile, verified: true, source: "profile" }
    }
  }

  const primaryVerified = entries.find((entry) => entry.primary && entry.verified)
  if (primaryVerified) {
    return { email: primaryVerified.email, verified: true, source: "primary_verified" }
  }

  const verified = entries.find((entry) => entry.verified)
  if (verified) {
    return { email: verified.email, verified: true, source: "verified" }
  }

  if (profile) {
    return { email: profile, verified: false, source: "profile" }
  }

  const any = entries[0]
  if (any) {
    return { email: any.email, verified: Boolean(any.verified), source: "any" }
  }

  return NO_EMAIL
}

/** Fetches `/user/emails` with a user token; null when it is unavailable. */
async function fetchGitHubUserEmails(
  accessToken: string,
  fetchImpl: typeof fetch
): Promise<GitHubEmailEntry[] | null> {
  try {
    // 100 is GitHub's page maximum (default 30); one page covers any real account.
    const res = await fetchImpl(`${getGitHubApiBaseUrl()}/user/emails?per_page=100`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github+json",
      },
    })
    if (!res.ok) return null
    const body = (await res.json()) as unknown
    return Array.isArray(body) ? (body as GitHubEmailEntry[]) : null
  } catch {
    return null
  }
}

export async function resolveGitHubEmail(
  accessToken: string,
  profileEmail: unknown,
  fetchImpl: typeof fetch = fetch
): Promise<ResolvedGitHubEmail> {
  const emails = await fetchGitHubUserEmails(accessToken, fetchImpl)
  return selectGitHubEmail(profileEmail, emails)
}
