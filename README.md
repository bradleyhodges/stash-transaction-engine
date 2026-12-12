# Stash transaction catalogue

Contribute merchant matching rules through pull requests to this repository, or 
via the [**Report a merchant** feature in Stash](https://docs.usestash.net/features/transactions#correct-a-merchant-match).

## Submit a rule

1. Check `rules/` for an existing rule covering the brand or branch.
2. Add or edit a hyphenated lower-case YAML file using the
   [rule schema](rule.schema.json). The filename is the rule ID.
3. Describe what should match and give nearby counterexamples using synthetic
   transactions. Keep bank descriptions, amounts and account details private.
4. Include optional logos as 128×128 JPEGs under `icons/`, with metadata
   removed. Add `rights/<rule-id>.json` with `source` and `owner` fields
   documenting where the artwork came from and who the owner of the 
   artwork's rights is.

In `catalogue-check/`, run `npm install --ignore-scripts` and `npm run check`.
Use 👍 and 👎 reactions on submissions to help staff prioritise reviews. Staff
review the proposed rule and its accuracy before a release can include it.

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