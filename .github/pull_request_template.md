<!--
Thank you for contributing to Kiki!
See https://github.com/X-T-E-R/kiki/blob/kiki/CONTRIBUTING.md for scope,
discussion, and verification guidelines before opening a PR.
-->

## Related Issue

<!-- Link the related issue or discussion (e.g. `Closes #123`), or write `None` for direct-PR changes and explain the context below. -->

## Problem

<!-- Briefly state the user need, bug, or limitation. If the linked issue already covers this, write "See linked issue". -->

## What changed

<!-- Summarize the approach and key tradeoffs. Leave exhaustive file lists to the diff. -->

## Verification & Evidence

<!-- Report what you actually ran and observed (exact commands, test results, manual reproduction steps) and note any unverified boundaries honestly.
For user-visible GUI changes, attach before/after screenshots or a short recording (not required for non-visual changes). -->

## Documentation impact

<!-- Tick None on its own (and pair it with Completed below), or tick every category affected by this change (keep every affected category ticked even if Maintainer or User docs are deferred). -->

- [ ] None — no generated, maintainer, or user-facing contract is affected (exclusive; must pair with Completed below).
- [ ] Generated — one or more checked-in generated projections (config/state/wire manifest) are affected (must be regenerated and verified in this PR; never deferrable).
- [ ] Maintainer — one or more owner, extension seam, recovery, verification, or stable internal contract views are affected.
- [ ] User — one or more supported behavior, configuration, command, compatibility, migration, or reader-decision views are affected.

## Documentation completion

<!-- Tick exactly one. `None` must pair with `Completed`. `Generated` impact is never deferrable: in mixed changes, regenerate and verify all `Generated` work in this PR and defer only named `Maintainer` or `User` views. See docs/AGENTS.md#documentation-lifecycle. -->

- [ ] Completed — all affected docs and projections are updated in this PR, or Documentation impact is None.
- [ ] Deferred — all affected Generated projections (if any) are regenerated and verified in this PR; only named Maintainer/User views remain outstanding below.

<!-- For each deferred Maintainer/User view, keep its impact category ticked above and list: exact path or section, accountable owner, and latest delivery boundary (maintainer docs before stable reuse or handoff; user docs in both locales before default-on or public release; views serving both audiences use whichever boundary arrives first — not "later" or a bare date). -->

- Outstanding: <!-- exact doc path/section, owner, and delivery boundary (or N/A) -->

## Checklist

- [ ] Linked a related issue or discussion, or explained the problem and scope above.
- [ ] Verified the change locally and recorded exact commands, observed results, and any unverified gaps in `## Verification & Evidence`.
- [ ] Added a changeset (`pnpm changeset`), or confirmed this change does not affect release artifacts.
- [ ] Classified every affected documentation category above and either completed all due updates in this PR or recorded exact deferred Maintainer/User paths, owner, and delivery boundary (with any Generated projections regenerated and verified now).
