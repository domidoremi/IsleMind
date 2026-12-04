# Provider maintenance revalidation — 2026-11-09

This review closes the two overdue maintenance checks exposed by the P6w
application regression. It covers the public advisory sources, exact locked
versions and consumers, registered patches and offline security regressions.
It does not refresh provider API documentation or qualify a release artifact.
The reviewer was Codex; existing owner fields identify responsibility roles,
not a claim that a human maintainer approved this review.

The previous ledger is preserved byte-for-byte in
`test-evidence/design/production-v10-p6x-ledger-before.json`. The expired
2026-11-07 deadlines and previous scopes also remain in each renewed exception's
`previousReview`. P6w's failed report remains unchanged.

## Source and lock review

All 14 tracked GitHub advisories were fetched from the public GitHub API and
archived with retrieval time, HTTP status, URL and response. Their affected
ranges were compared with the current lock using semver; every locked version
and consumer list still matches the previous ledger. The initial public npm
scan failed only on the two expired glob/minimatch reviews. The independently
saved post-review scan passes with four visible advisory/version matches:

| Package | Locked version matched | Current affected range | Review outcome |
| --- | --- | --- | --- |
| deepmerge | 4.3.1 | >=4.2.0 <=4.3.1 | Existing own-property-write mitigation; no upstream patched version listed |
| zod | 3.25.76 | <4.6.6 | Existing v3 collection limits; v4 and other collection paths remain outside the mitigation |
| glob | 13.0.6 | >=9.0.0 <=14.0.1 | Existing cancellation backport matches the upstream fix |
| minimatch | 10.2.6 | >=7.0.0 <11.0.1 | Existing preprocessing backport matches the upstream fix |

The [minimatch advisory](https://github.com/advisories/GHSA-g3hv-75wg-m249)
was updated on November 4. Locked 3.1.5 no longer matches its affected range;
it remains in the full lock and consumer inventory. The exception therefore
now covers only 10.2.6, with `mitigated-tooling-static-review` scope. This is a
source-based scope correction, not removal of the installed legacy dependency.

The [glob fix](https://github.com/isaacs/node-glob/commit/4682e8c9babee1b385202ede36389634e12076d7)
returns after cancellation in all four walking methods and allows resume
callbacks to settle. The existing raw CJS/ESM patches and public bundles cover
these changes. The [minimatch fix](https://github.com/isaacs/minimatch/commit/77a0f5c4b80bdc641c3c930a1d9edf5ad2db57f8)
limits first-phase expansion and skips quadratic second-phase deduplication
above 1,000 patterns. The existing CJS/ESM and glob-bundled patches cover these
changes. The two other advisory-linked minimatch commits are the 2023
introduction of preprocessing and its optimization-level option.

The ten previously resolved advisory identities remain outside the locked
versions' affected ranges. In particular, [node-forge's advisory](https://github.com/advisories/GHSA-86w9-cpqp-85rv)
lists `<=1.4.0` and no first patched version: locked 1.4.2 is outside that range,
which is narrower than claiming an officially listed safe release.

No direct production import was found for the reviewed packages. This check
and the locked consumer inventory are static evidence; they do not prove
absence of transitive or bundled reachability in an APK or Web artifact.
All four registered patch hashes remain unchanged. No dependency was upgraded.

## Review window and verification

The new maintenance/advisory review deadline is **2026-11-14**, with exception
expiry at **00:00 Asia/Taipei**. Deepmerge and Zod retain their existing November
14 deadline. Glob and minimatch receive a new bounded review after the actual
source comparison and regression above; the overdue interval remains recorded.
Unknown advisory identities, versions, severity changes, consumer changes,
production imports, patch mismatch and expiry still fail closed.

Provider API sources retain their October 31 review dates. The top-level
November 9 date means the scoped maintenance review described here, not a fresh
review of every supplier contract. Historical provider/SQLite verification
counters and source hashes were not rewritten.

`dependency-backport-tests.js` and `dependency-security-tests.js` pass under
the offline guard. They cover cancellation without further directory reads,
public/raw CJS/ESM, paused-stream recovery, preprocessing limits, ordinary
legacy matches, parser budgets and the documented partial deepmerge/Zod fixes.
The latter command includes the backport suite; the two logs are not additive
test counts.

The maintenance and official-doc fixture contracts are rerun separately from
the preserved P6w full regression. Mocked scans now select a time inside the
reviewed window; the real-date maintenance contracts continue to use
`Date.now()`. Expiry counterexamples use the exact exception deadline. No
assertion, suite, scanner isolation or failure gate was removed.
The final targeted run passes both suites and all 68 tests. The P6w manifest
comparison finds only two changed inputs among 1,965: the maintenance ledger
and the test time fixtures. This combines preserved full-regression evidence
with the new targeted result; it is not a new full-suite execution.

Evidence is recorded in `test-evidence/design/production-v10-p6x-` files:

- `source-lock-review.json` and `upstream-20261109/`: 14 source reviews, four
  commit receipts, static consumers and patch integrity.
- `advisories-20261109/`: original failing public registry scan.
- `advisories-reviewed-20261109/`: independent successful exception review;
  raw scanner findings remain present.
- `contracts-before.{json,log}`: three fixed-date fixture failures after the
  real ledger review; neither overdue integration check remains failed.
- `contracts.{json,log}` and `validation.json`: final targeted verification
  and comparison with the P6w source manifest.

This batch adds no visual or native acceptance. The application source,
dependencies and patch files remain at P6w's verified state. No application
build, install, version change, commit, push, publication or supplier request
was performed.
