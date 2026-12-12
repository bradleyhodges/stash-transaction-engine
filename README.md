# Stash transaction catalogue

Contribute merchant matching rules through pull requests. Stash free instances
sync the signed monthly release under `releases/latest`. Pro instances receive
the latest approved release through Stash Pro.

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
