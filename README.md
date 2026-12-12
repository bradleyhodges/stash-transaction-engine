# Stash transaction catalogue

Contribute merchant matching rules through pull requests to this repository, or 
via the [**Report a merchant** feature in Stash](https://docs.usestash.net/features/transactions#correct-a-merchant-match).

## Submit a rule

1. Check `rules/` for an existing rule covering the brand or branch.
2. Add or edit a hyphenated lower-case YAML file using the
   [rule schema](rule.schema.json). The filename is the rule ID.
3. Describe what should match and give nearby counterexamples using synthetic
   transactions. Keep bank descriptions, amounts and account details private.
4. To include artwork, add an icon under `icons/` with the same rule ID. Use a
   sharp, still JPEG, PNG, WebP, or AVIF that measures at least 128 pixels on
   each side. Add `rights/<rule-id>.json` with the original `source` URL and the
   `owner` of the artwork's rights.

Stashguard checks the PR and updates one comment with the results. It crops
accepted icons through the centre, fills transparent areas with white, and
encodes them as metadata-free 128×128 `.jpg` files with Stash's MozJPEG settings.
It commits the replacements when GitHub lets the App write to the branch.
If GitHub denies the write, the comment links to the prepared JPEGs for you to
commit. Stashguard checks again after you push fixes and requests a maintainer
once an open, non-draft PR passes. Staff review the rule and its accuracy before
a release can include it.

## Stashguard setup

- Install the App on this repository with write access to **Checks**,
  **Contents**, and **Pull requests**. Configure the Actions variable
  `STASHGUARD_CLIENT_ID` and the Actions secret `STASHGUARD_PRIVATE_KEY`.
- Use `STASHGUARD_MAINTAINERS` for comma-separated GitHub logins with review
  access. An empty setting uses the repository owner. Authors cannot review
  their own PRs, so configure another maintainer for owner-authored PRs.
- In **Settings → Actions → Policies**, allow `pull_request_target` and
  `workflow_dispatch` for `.github/workflows/stashguard.yml`. This allows the
  bot to check first-time fork contributions when they open.
- After confirming the first live run, require **Stashguard / catalogue** from
  the Stashguard App in the default branch ruleset and require a maintainer
  approval. If review dismissal is restricted, permit Stashguard to dismiss
  its superseded reviews. The bot never approves or merges PRs.
- Maintainers can rerun a specific PR from **Actions → Stashguard → Run
  workflow** on the default branch.

The workflow validates the latest version of files touched by the PR, using
trusted code and schemas. Run `npm ci --ignore-scripts` followed by
`node --test stashguard/*.test.mjs` in `catalogue-check/` to test the tooling.
`npm run check` audits the entire checkout, including historical icons that
predate the current size and filename rules.

## Stash Merchant Realtime Sync Engine (Merchant RTSE)

The [Stash project](https://github.com/bradleyhodges/stash) maintainers manage our 
closed-source crowdsourced merchant suggestions engine, known as the *Stash Merchant Realtime Sync Engine* 
(Merchant RTSE). This engine is a self-improving management backplane responsible for 
assessing contribution quality, matching-rule compilation, and rule delivery to 
Stash Pro-subscribed instances.

Community-contributed merchant matching rules which are provided directly to the 
Stash team via the UI are verified and added to our closed-source Merchant Realtime 
Sync Engine (Merchant RTSE). 

At the start of each month, all verified matching rules available in the Stash 
Merchant RTSE are synced to this repository as a signed monthly release under the 
[`releases/latest` branch](https://github.com/bradleyhodges/stash-transaction-engine/tree/releases/latest), 
which all non-Pro Stash instances consume.

Stash instances subscribed to [Stash Pro](https://usestash.net#pro) automatically receive the 
latest matching rules from the Stash Merchant RTSE daily.
