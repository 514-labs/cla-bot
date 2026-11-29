# Migrate from CLA Assistant

Move your org from [CLA Assistant](https://github.com/cla-assistant/cla-assistant) to CLA Bot without a moment where neither bot enforces your CLA. People who signed the version that becomes current don't sign again. People who only signed older or excluded versions, or whose GitHub account can't be matched, are asked to sign the current CLA, as they would be in CLA Assistant.

## What comes over

- **Every agreement version.** Each signature in CLA Assistant records the gist revision its signer was shown. CLA Bot fetches that exact revision from GitHub and adds it to your CLA history (the **Archives** tab), tagged **From CLA Assistant**. The text always comes from GitHub, never from the uploaded file.
- **Every signature, on the version it was made on.** Someone who signed three versions keeps all three. Migrated signatures are tagged **CLA Assistant** on the Signers tab and marked `source = migrated` in exports.
- **The latest CLA Assistant version becomes your current CLA**, so people who signed it pass the CLA check. On the Agreements step you can keep your current CLA Bot agreement instead.

Nothing already in CLA Bot is deleted. If the current CLA changes, the Agreements step names every CLA Bot signer who will be asked to sign again; their existing signatures stay in your records.

## Before you start

- You need admin access to the org in CLA Bot.
- Keep CLA Assistant installed and enforcing until the last step.

## Steps

Open your org in CLA Bot and choose **Migrate → From CLA Assistant**. New orgs also see a "Coming from CLA Assistant?" link above the tabs.

1. **Prepare.** Pause CLA Bot. While paused, CLA Bot passes its check on every pull request and posts no comments, so contributors don't get two CLA requests.
2. **Upload.** In CLA Assistant, open the report for your org or repository, clear the version filter so every version is included, and download **Complete History as JSON** (CSV works too). Upload one file per org or repository linked to its own CLA. CLA Bot reads the files, fetches each agreement version and matches usernames to GitHub accounts. You can leave the page while it works.
3. **Agreements.** Review each version and its text, untick any version your agreement doesn't cover, and choose which version is current afterwards.
4. **People.** Each person is listed once, as **Current**, **Must sign again** or **Skipped** with a reason. Confirm that the files are unedited CLA Assistant exports, then import.
5. **Go live**, in this order:
   1. Catch up: upload a fresh export to add anyone who signed in CLA Assistant since your first export.
   2. Turn CLA Bot back on. It rechecks every open pull request.
   3. Once the recheck finishes, require `CLA Bot / Contributor License Agreement` in branch protection or rulesets, and remove `license/cla`.
   4. Turn off CLA Assistant at cla-assistant.io.
   5. Run a final catch-up if anyone signed in CLA Assistant in between, then choose **Finish**. You land back on your organization's admin page.

## Who is skipped

| Reason | What it means |
| --- | --- |
| Bot account | Bots don't sign CLAs. Add a bypass rule instead. |
| No GitHub account with this username | The account was deleted or renamed. |
| GitHub account is newer than the signature | The username now belongs to someone else, so the signature can't be theirs. |
| Username belongs to a different CLA Bot account | CLA Bot already knows this username with another GitHub account. |
| Revoked in CLA Assistant | Every signature this person made was revoked. A later re-signature still counts. |
| Agreement version no longer on GitHub | The gist or revision was deleted, so we can't confirm what they signed. |
| Signed only versions you unticked | You excluded every version this person signed. |

## Limits and risks

- CLA Assistant's export has usernames, not GitHub account IDs. CLA Bot looks the usernames up at import time and stores the account IDs. Check the list before importing.
- Up to 10 files per migration.
- A migration waiting for review is cancelled after 14 days.

## Undo

While the migration isn't finished, **Undo migration** removes its signatures and the CLA versions nobody else uses, and puts your previous CLA back. Pause CLA Bot first. Undo isn't available after you've edited the CLA.
