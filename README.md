# Stash transaction catalogue

Contribute merchant matching rules through pull requests to this repository, or 
via the [**Report a merchant** feature in Stash](https://docs.usestash.net/features/transactions#correct-a-merchant-match).

## Submit a rule

1. Check [`rules/`](rules/) for a rule that already covers the brand or branch.

2. Add or edit a lower-case YAML file using the [rule schema](rule.schema.json).
   Separate words with hyphens, as in `rules/example-shop.yaml`.
   **The filename without `.yaml` is the rule ID and must be unique.**

3. Specify the conditions that should match. In your pull request, include
   synthetic examples that should match and similar examples that should not.
   Keep real bank descriptions, amounts and account details private.

4. To include a logo, add one still JPEG, PNG, WebP or AVIF under `icons/`
   using the same rule ID, for example `icons/example-shop.png`. Use a sharp
   original at least 128 pixels on each side. Add `rights/<rule-id>.json`
   using the [rights schema](rights.schema.json), with the original `source`
   URL and the `owner` of the artwork's rights.

5. With [Node.js](https://nodejs.org/) 24 and npm installed, run this command
   from the **repository root** on Windows, macOS or Linux.

   ```sh
   npm --prefix catalogue-check run check
   ```

   If you are already in `catalogue-check/`, run `npm run check`. The checker
   installs its dependencies automatically when needed. It checks staged,
   unstaged and new files in `rules/`, `icons/` and `rights/` without changing
   your files. Fix any reported issues and rerun the same command.

6. Open a pull request with your changes.

<details>
<summary>How does the checker find my changes?</summary>

- To catch duplicate match conditions, the checker indexes existing rules
  on first use and reuses their signatures on subsequent runs. A changed
  icon also triggers a check of its rights record.
- To include commits on your branch since it diverged from `origin/main`,
  run `npm --prefix catalogue-check run check -- --base origin/main`.
  This uses your local Git references and does not fetch from GitHub.
- Without a Git checkout, the checker requests the public file list and hashes
  for `main` from GitHub. It compares them locally without uploading your files.
  Older downloads may include differences introduced upstream. If GitHub is
  unavailable, the checker warns you and checks the whole catalogue.
- To check all submissions without contacting GitHub, run
  `npm --prefix catalogue-check run check -- --all`.

</details>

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
For a release audit, run `npm run check -- --release` in the same directory.
This also enforces the final metadata-free 128×128 JPEG format on every icon,
including historical artwork that predates the current requirements.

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
