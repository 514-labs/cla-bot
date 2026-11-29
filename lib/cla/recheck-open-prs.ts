import {
  getOrganizationBySlug,
  isBypassAccountForOrg,
  getSignatureStatusByGithubId,
  getSignatureStatusByUsername,
} from "@/lib/db/queries"
import { CLA_CHECK_NAME, CLA_INACTIVE_CHECK_TITLE } from "@/lib/cla/check-run"
import { getGitHubClient } from "@/lib/github"
import { findOwnedClaBotComment, isRemovableClaPromptComment } from "@/lib/github/comment-ownership"
import { buildClaSignUrl, generateUnsignedComment } from "@/lib/pr-comment-template"

const CHECK_NAME = CLA_CHECK_NAME

export type ClaOpenPrRecheckSummary = {
  attempted: number
  rechecked: number
  failedChecks: number
  passedBypassChecks: number
  passedInactiveChecks: number
  commentsCreated: number
  commentsUpdated: number
  commentsDeleted: number
  passedOrgMemberChecks: number
  passedCompliantChecks: number
  skippedBypass: number
  recheckErrors: number
  skippedInactive: boolean
  error: string | null
}

export async function recheckOpenPullRequestsAfterClaUpdate(params: {
  orgSlug: string
  appBaseUrl: string
  installationId?: number
}): Promise<ClaOpenPrRecheckSummary> {
  const summary: ClaOpenPrRecheckSummary = {
    attempted: 0,
    rechecked: 0,
    failedChecks: 0,
    passedBypassChecks: 0,
    passedInactiveChecks: 0,
    commentsCreated: 0,
    commentsUpdated: 0,
    commentsDeleted: 0,
    passedOrgMemberChecks: 0,
    passedCompliantChecks: 0,
    skippedBypass: 0,
    recheckErrors: 0,
    skippedInactive: false,
    error: null,
  }

  const org = await getOrganizationBySlug(params.orgSlug)
  if (!org) {
    summary.error = `Organization "${params.orgSlug}" not found`
    return summary
  }
  summary.skippedInactive = !org.isActive

  const resolvedInstallationId = params.installationId ?? org.installationId ?? undefined
  let github: ReturnType<typeof getGitHubClient>
  try {
    github = getGitHubClient(resolvedInstallationId)
  } catch (err) {
    summary.error =
      err instanceof Error ? err.message : "GitHub client is not configured for this organization"
    return summary
  }

  let openPrs: Awaited<ReturnType<typeof github.listOpenPullRequestsForOrganization>> = []
  try {
    openPrs = await github.listOpenPullRequestsForOrganization(params.orgSlug)
  } catch (err) {
    summary.error =
      err instanceof Error ? err.message : "Failed to list open pull requests for organization"
    return summary
  }
  summary.attempted = openPrs.length

  const versionLabel = org.claTextSha256 ? org.claTextSha256.slice(0, 7) : "unknown"

  for (const pr of openPrs) {
    const passAndClearPrompt = async (title: string, checkSummary: string) => {
      const latestClaCheck = (
        await github.listCheckRunsForRef(params.orgSlug, pr.repoName, pr.headSha)
      )
        .filter((check) => check.name === CHECK_NAME)
        .sort((a, b) => b.id - a.id)[0]
      const alreadyPassing =
        latestClaCheck?.conclusion === "success" &&
        latestClaCheck.output?.title !== CLA_INACTIVE_CHECK_TITLE
      if (!alreadyPassing) {
        await github.createCheckRun({
          owner: params.orgSlug,
          repo: pr.repoName,
          name: CHECK_NAME,
          head_sha: pr.headSha,
          status: "completed",
          conclusion: "success",
          output: { title, summary: checkSummary },
        })
      }
      const existingComment = await findOwnedClaBotComment(
        github,
        params.orgSlug,
        pr.repoName,
        pr.number
      )
      if (existingComment && isRemovableClaPromptComment(existingComment)) {
        await github.deleteComment({
          owner: params.orgSlug,
          repo: pr.repoName,
          comment_id: existingComment.id,
        })
        summary.commentsDeleted += 1
      }
      summary.rechecked += 1
    }

    try {
      if (!org.isActive) {
        await github.createCheckRun({
          owner: params.orgSlug,
          repo: pr.repoName,
          name: CHECK_NAME,
          head_sha: pr.headSha,
          status: "completed",
          conclusion: "success",
          output: {
            title: CLA_INACTIVE_CHECK_TITLE,
            summary: `CLA enforcement is currently deactivated for @${params.orgSlug}. This pull request is not blocked by CLA requirements.`,
          },
        })

        const existingComment = await findOwnedClaBotComment(
          github,
          params.orgSlug,
          pr.repoName,
          pr.number
        )
        if (existingComment && isRemovableClaPromptComment(existingComment)) {
          await github.deleteComment({
            owner: params.orgSlug,
            repo: pr.repoName,
            comment_id: existingComment.id,
          })
          summary.commentsDeleted += 1
        }

        summary.passedInactiveChecks += 1
        summary.rechecked += 1
        continue
      }

      const bypassAccount = await isBypassAccountForOrg({
        orgId: org.id,
        githubUserId: pr.authorId,
        githubUsername: pr.authorLogin,
      })
      if (bypassAccount) {
        const bypassSummary =
          bypassAccount.bypassKind === "app_bot"
            ? `@${pr.authorLogin} matched app/bot bypass @${bypassAccount.githubUsername} for @${params.orgSlug}.`
            : `@${pr.authorLogin} is on the CLA bypass list for @${params.orgSlug}.`
        await github.createCheckRun({
          owner: params.orgSlug,
          repo: pr.repoName,
          name: CHECK_NAME,
          head_sha: pr.headSha,
          status: "completed",
          conclusion: "success",
          output: {
            title: "CLA: Bypassed",
            summary: bypassSummary,
          },
        })
        summary.passedBypassChecks += 1
        summary.skippedBypass += 1

        const existingComment = await findOwnedClaBotComment(
          github,
          params.orgSlug,
          pr.repoName,
          pr.number
        )
        if (existingComment && isRemovableClaPromptComment(existingComment)) {
          await github.deleteComment({
            owner: params.orgSlug,
            repo: pr.repoName,
            comment_id: existingComment.id,
          })
          summary.commentsDeleted += 1
        }

        summary.rechecked += 1
        continue
      }

      const accountOwner = isPersonalAccountOwner(org, pr.authorLogin, pr.authorId)
      if (accountOwner) {
        await passAndClearPrompt(
          "CLA: Repository owner",
          `@${pr.authorLogin} is the owner of @${params.orgSlug}. No CLA signature required.`
        )
        summary.passedOrgMemberChecks += 1
        continue
      }

      const membership =
        org.githubAccountType === "user"
          ? "not_member"
          : await github.checkOrgMembership(params.orgSlug, pr.authorLogin)
      if (membership === "active") {
        await passAndClearPrompt(
          "CLA: Org member",
          `@${pr.authorLogin} is a member of @${params.orgSlug}. No CLA signature required.`
        )
        summary.passedOrgMemberChecks += 1
        continue
      }

      const sigStatus =
        typeof pr.authorId === "number"
          ? await getSignatureStatusByGithubId(params.orgSlug, String(pr.authorId))
          : await getSignatureStatusByUsername(params.orgSlug, pr.authorLogin)
      const isSignedCurrent = sigStatus.signed && sigStatus.currentVersion
      if (isSignedCurrent) {
        await passAndClearPrompt(
          "CLA: Signed",
          `@${pr.authorLogin} has signed the current CLA (version \`${versionLabel}\`).`
        )
        summary.passedCompliantChecks += 1
        continue
      }

      const needsResign = sigStatus.signed && !sigStatus.currentVersion

      await github.createCheckRun({
        owner: params.orgSlug,
        repo: pr.repoName,
        name: CHECK_NAME,
        head_sha: pr.headSha,
        status: "completed",
        conclusion: "failure",
        details_url: buildClaSignUrl({
          appBaseUrl: params.appBaseUrl,
          orgSlug: org.githubOrgSlug,
          repoName: pr.repoName,
          prNumber: pr.number,
          medium: "check_run",
        }),
        output: {
          title: needsResign ? "CLA: Re-signing required" : "CLA: Signature required",
          summary: needsResign
            ? `@${pr.authorLogin} signed an older CLA. Please re-sign (version \`${versionLabel}\`).`
            : `@${pr.authorLogin} has not signed the CLA for ${params.orgSlug}. Please sign to continue.`,
        },
      })
      summary.failedChecks += 1

      const commentBody = generateUnsignedComment({
        prAuthor: pr.authorLogin,
        orgName: org.name,
        orgSlug: org.githubOrgSlug,
        repoName: pr.repoName,
        prNumber: pr.number,
        claVersionLabel: versionLabel,
        appBaseUrl: params.appBaseUrl,
        isResign: needsResign,
      })

      const existingComment = await findOwnedClaBotComment(
        github,
        params.orgSlug,
        pr.repoName,
        pr.number
      )
      if (existingComment) {
        await github.updateComment({
          owner: params.orgSlug,
          repo: pr.repoName,
          comment_id: existingComment.id,
          body: commentBody,
        })
        summary.commentsUpdated += 1
      } else {
        await github.createComment({
          owner: params.orgSlug,
          repo: pr.repoName,
          issue_number: pr.number,
          body: commentBody,
        })
        summary.commentsCreated += 1
      }

      summary.rechecked += 1
    } catch {
      summary.recheckErrors += 1
    }
  }

  return summary
}

function isPersonalAccountOwner(
  org: {
    githubOrgSlug: string
    githubAccountType?: string | null
    githubAccountId?: string | null
  },
  username: string,
  githubUserId?: number
) {
  if (org.githubAccountType !== "user") return false

  const normalizedUsername = username.trim().toLowerCase()
  if (normalizedUsername === org.githubOrgSlug.toLowerCase()) return true
  if (typeof githubUserId !== "number") return false
  if (!org.githubAccountId) return false
  return String(githubUserId) === String(org.githubAccountId)
}
