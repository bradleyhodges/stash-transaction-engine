# Transaction merchants

A reviewed merchant catalogue and deterministic transaction matcher. Stash consumes
this workspace package before OpenAI identity research and Brandfetch transaction
matching. The package is private for now; it can be extracted into a public repository
without taking application database code with it.

```ts
import { matchTransaction } from "@repo/txn-merchant";

const result = matchTransaction({
    description: "PAYPAL *APPLE.COM/BILL",
    amount: { value: "19.99", currency: "AUD" },
    debit: true,
});
// result.status is matched, unmatched, or ambiguous.
// matched results include rule.id and rule.identity.
```

Use `createMatcher` from `@repo/txn-merchant/matcher` with an independent rule list.
The runtime has no YAML, filesystem, network, application or database dependency.
RE2JS supplies non-backtracking regular expressions; Zod validates the public rule
boundary. YAML and Sharp are development-only catalogue validation tools.

## Rule contract

```yaml
priority: 100
match:
  description:
    contains: ["PAYPAL", "EXAMPLE"]
    not_contains: ["REFUND"]
    regex:
      pattern: '^PAYPAL\s+\*EXAMPLE'
      flags: i
  amount:
    gte: "0.01"
    lt: "100.00"
    currency:
      in: [AUD, USD]
  debit: true
identity:
  brand: Example
  domain: example.com
```

- Every condition is AND, including each `contains` and `not_contains` list item.
  `currency.in` means membership in that list. For alternatives, create separate rules.
- Description: `eq`, `contains`, `not_contains`, `regex`; optional `case_sensitive`
  controls literal comparisons. Literals default to case insensitive. Both input
  and literal conditions normalize Unicode NFKC and collapse/trim whitespace.
- Regex is a string or `{ pattern, flags }`. It searches normalized, case-preserved
  text; anchor with `^`/`$` for full matches. Flags default to empty; only `i`, `m`,
  `s` are accepted. RE2 syntax excludes backreferences and lookaround. Patterns
  are limited to 256 characters and descriptors to 4096 (oversized input fails).
  Whitespace normalization collapses line breaks before regex evaluation.
- Amount: `eq`, `gt`, `gte`, `lt`, `lte`. Use quoted nonnegative decimal **major units**
  (dollars, not cents); up to 30 integer and 18 fractional digits. No exponent notation.
  Finite safe numeric literals are accepted, but strings preserve exact author intent.
- Currency: `eq`, `in`, uppercase three-letter codes. Input codes are case insensitive.
- `debit: true` means outgoing; `false` means incoming. Missing fields fail only the
  conditions that require them. The Redbark adapter uses signed integer minor units,
  ISO currency precision and treats zero as having no direction. Unknown currencies
  and unsafe numeric inputs never produce an inferred amount or direction.
- `priority` defaults to 0. Highest priority wins; multiple matches at that priority
  are ambiguous and use normal provider fallback. File order never breaks a tie.
- Identity requires `brand`; optional fields: `domain`, `entity`, `description`,
  `help`, `abn`, `location`, `phone`. Domains are bare lowercase hostnames, help is
  HTTPS, ABNs must pass their checksum, phone numbers use E.164. Omit unknown facts.

## Contributing

1. Add `rules/<stable-kebab-case-id>.yaml`. The filename supplies the rule ID.
   Use `rule.schema.json` for editor completion. Keep rules narrow enough to avoid
   false positives, and use priority explicitly when overriding a broader rule.
2. Optionally add `icons/<same-id>.png`, `.webp`, `.jpg` or `.jpeg`. Supply a single,
   static raster image, at most 2048 by 2048 and 256 KiB. No SVG or remote icon URLs.
   Only contribute artwork you are permitted to redistribute; document its source
   and permission in the PR. Do not submit private transaction screenshots.
3. Run `pnpm --filter @repo/txn-merchant build`, `test`, `typecheck`, and `check`.
   Commit the source and generated changes together. PR checks reject malformed
   YAML, invalid rules and regexes, orphan icons, invalid images and stale output.

A valid YAML rule and an optional icon are the only contribution inputs. No
separate examples file is required.

The build first runs the shared image optimizer against `packages/txn-merchant/icons`
only. It fits each icon into a 180x180 canvas without cropping, removes metadata,
and optimizes the original format before generating the catalogue. Transparent
formats retain transparency; JPEG padding is white. New, untracked icons are included.
Resize and metadata removal are mandatory even when the result is larger.

Run `pnpm --filter @repo/txn-merchant icons:optimize` independently, or use
`pnpm images:optimize --only <repo-relative-folder>` to optimize another folder
without processing the default scopes. Add `--apple-icon` for 180x180 output,
`--dry-run` to preview, or `--check` to verify without writing images.

Catalogue releases ship with the application. `catalogueVersion` uses the first
32 bytes of a SHA-512 digest covering rules, icon digests and package version.
Bundled icons use full SHA-512 digests. The equivalent SHA-256 version remains
valid for existing transactions evaluated with the same catalogue.
Increment the package version when releasing changed matcher semantics. Rule/icon
edits automatically change the hash. Production never fetches executable rules.

## Stash integration

The database adapter matches each imported transaction and links it to a merchant
keyed by rule ID. Identity stores `source: txn_merchant`, `rule_id` and
`catalogue_version`. Each transaction records its own evaluation hash and rule ID.
Existing private logo delivery serves bundled bytes; bundled icons do not expire.
Known catalogue domains with no icon can use Brandfetch's existing logo stage.

The cron rematches a bounded batch before provider work. Jobs with no live
transactions, or any transaction awaiting the current catalogue, cannot consume
provider quota. Rule changes and removals are reapplied from original transaction
data. Unmatched transactions retain the original provider enrichment path.
