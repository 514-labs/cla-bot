# Admin FAQ

## I can see the org but get "Access denied" in admin.
Your signed-in GitHub user may not have required permissions for that installation target. Verify org/admin rights and retry.

## Checks are not blocking merges. Why?
Ensure `CLA Bot / Contributor License Agreement` is required in branch protection/rulesets.

## A contributor signed, but checks didn't update immediately.
Check synchronization is async. Wait briefly and refresh checks. If needed, trigger `/recheck` per your process.

## Bypass entry isn't behaving as expected.
Confirm the actor was added in the correct bypass type (user vs app/bot), and verify slug formatting.

## What happens if the org is inactive?
When enforcement is inactive, CLA checks converge to passing and managed CLA prompt comments are cleared.

## How do I export or back up the list of signers?
Open the org in admin, go to the **Signers** tab, and choose **Export**:

- **Download CSV** for spreadsheets.
- **Download JSON** for scripts and backups.

The file has one row per signature, oldest first, including signatures for older CLA versions. Each row has the contributor's GitHub user ID and username, name, the email captured at signing (and whether GitHub had verified it), the signing time, and the CLA version. `is_latest_for_user` marks the row the Signers tab shows for each contributor, and `is_current_version` marks signatures for the current CLA.

The file contains contributor emails, so store it accordingly. Each export is recorded in the audit log.

## We use CLA Assistant today. Do our contributors have to sign again?
Most don't. Use **Migrate → From CLA Assistant** on your org. It brings over every agreement version and every signature, so people who signed the version that becomes current pass the CLA check in CLA Bot. People who only signed older or excluded versions, or whose GitHub account can't be matched, are asked to sign the current CLA. If you choose to keep your current CLA Bot agreement instead of the latest CLA Assistant version, everyone who hasn't signed that exact agreement in CLA Bot is asked to sign it. See [Migrate from CLA Assistant](/docs/admin/migrate-from-cla-assistant).
