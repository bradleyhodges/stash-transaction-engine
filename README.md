# Stash transaction catalogue

Contribute merchant matching rules through pull requests to this repository, or 
via the [**Report a merchant** feature in Stash](https://docs.usestash.net/features/transactions#correct-a-merchant-match).

## Submit a rule

1. Check `rules/` for an existing rule covering the brand or branch.

2. Add or edit a hyphenated lower-case YAML file using the
   [rule schema](rule.schema.json). **The filename is the rule ID**, and it
   **must be unique**.

3. Configure the rule with the positive match conditions, and give nearby 
   counterexamples using synthetic transactions. Keep bank descriptions, 
   amounts, and account details private.

4. To include the merchant's logo, add an icon under `icons/` with the same rule ID. 
   Use a high-resolution JPEG, PNG, WebP, or AVIF, which is at least 128x128px.
   Add a `rights/<rule-id>.json` using the [rights schema](rights.schema.json) with 
   the original `source` URL and the `owner` of the artwork's rights.

5. With [Node.js](https://nodejs.org/) 24 and npm installed, run this command
   from the **repository root** on Windows, macOS, or Linux to verify that your new 
   rule meets the engine's requirements:

   ```sh
   npm --prefix catalogue-check run check
   ```

   The checker installs its dependencies automatically when needed. It checks staged,
   unstaged and new files in `rules/`, `icons/` and `rights/` without changing
   your files. Fix any reported issues and rerun the same command.

6. Open a pull request with your changes.

Stashguard validates artwork, rule schemas and the matching rights records.
It commits the finished JPEGs to the pull request when it can update the source
branch. For a read-only branch, valid source artwork can pass review and
Stashguard applies the same normalization to the target branch after merge.
Undersized or poor-quality artwork and missing or invalid catalogue data still
require changes before merge. If the target requires changes through a pull
request, Stashguard submits the prepared JPEGs in a follow-up and GitHub applies
the usual merge requirements.

## Voting on other people's rule suggestions

You can help our maintainers prioritise reviews by voting on others' rule suggestions.

To do this, visit any [open Pull Request](https://github.com/bradleyhodges/stash-transaction-engine/pulls) 
and use the 👍 and 👎 reactions on submissions to vote for, or against, a 
suggestion. Staff review the proposed rule and its accuracy before a release can 
include it.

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
