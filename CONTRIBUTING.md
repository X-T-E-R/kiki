# Contributing to Kiki

This guide covers what Kiki expects from a pull request, how to set up the
repo, and which checks run before merge. Before writing code, read
[PHILOSOPHY.md](PHILOSOPHY.md) to align on product scope, core vs. extension
boundaries, and maintenance tradeoffs.

## Before You Start

Kiki has strong opinions on CLI/TUI behavior, GUI simplicity, agent workflows,
and public contracts. If your change shifts that direction, open an issue or
discussion first so we can align before you invest time in a PR.

**Discuss first** — open an issue or discussion before coding. Unaligned PRs
without prior discussion may be closed without review:

- New capabilities or user-visible features
- Changes to public protocols, SDK contracts, or compatibility guarantees
- Default behavior changes or substantial UI/interaction flow changes
- Structural refactors, or bug fixes where the root cause or design direction is still unclear

**Direct PR welcome** — link an existing issue when there is one:

- Clear, reproducible bug fixes with a focused diff
- Documentation corrections, typos, and small CI or build fixes
- Community README translations under `docs/i18n/`
- Small changes that clearly match an agreed issue or maintainer request

### AI-Assisted Contributions

AI coding tools are welcome here, and AI-assisted PRs are held to the same
review standard as hand-written code.

- **Human accountability**: You must understand every part of your diff, verify
  it locally, and be able to explain edge cases and tradeoffs during review.
  Unattended or automated batch PR submissions are not accepted.
- **Brief, human communication**: English and Chinese are both welcome in
  issues and PRs. Write your own reasoning first before translating or
  polishing, keep descriptions concise and factual, and do not post unverified
  AI summaries or automated review replies.
- **No agent attribution**: Do not add tool attribution, agent identity,
  `Co-authored-by:`, or `Assisted-by:` trailers to commits, PRs, or public
  prose (see [AGENTS.md](AGENTS.md)). We do not require an AI-assistance
  disclosure tier; optional notes that help explain how a change was verified
  are welcome.

## Project Layout

This is a pnpm monorepo. The most relevant entry points are:

- `apps/kimi-code` — CLI / TUI, published to npm as `kiki-agent` / `kiki-agent-lite`
- `apps/vscode` — VS Code extension
- `apps/kiki-gui` — the GUI that `apps/kimi-code` serves from `kiki web`
- `packages/agent-core-v2` — the agent engine
- `packages/klient` — client SDK used by the server and GUI
- `packages/kap-server` — the Kiki server
- `docs/` — VitePress documentation site

Most `packages/*` are workspace packages marked `private: true`, so they are not
published to npm as their own releases. That flag describes distribution, not
API design: these packages still have real, used contracts, and their READMEs
document them. Check a package's `package.json` `private` and `publishConfig`
fields for its current distribution state. For the full map, see
[AGENTS.md](AGENTS.md).

## Development Setup

Prerequisites: Node.js >=24.22.1 <25 or >=26.12.1, pnpm 10.33.0, Git.

```sh
git clone https://github.com/X-T-E-R/kiki.git
cd kiki
pnpm install
```

Useful scripts:

- `pnpm dev:cli` — run the CLI in dev mode
- `pnpm test` — run tests (vitest; L0 + L1; L2 files self-skip unless env-gated)
- `pnpm test:fast` — L0 only (`*.test.ts`, skips `*.integration.ts` / `*.e2e.ts`)
- `pnpm test:integration` — L1 files (`*.integration.ts`)
- `pnpm test:promote` — the local promote gate: engine/CLI/GUI L0+L1, the kap-server L0/fast subset, plus `packages/pi-tui` (`node --test`). Run `pnpm test:kap-server:integration` for kap-server's full `*.integration.ts` set
- `pnpm typecheck` — TypeScript check (note: builds packages first)
- `pnpm lint` — oxlint
- `pnpm lint:fix` — oxlint with auto-fix
- `pnpm build` — build all packages

## Commit Convention

All commits and PR titles must follow [Conventional Commits](https://www.conventionalcommits.org/).

| Type     | Use for                                     | Example                                   |
|----------|---------------------------------------------|-------------------------------------------|
| feat     | A new feature                               | feat(agent-core-v2): add tool dedup          |
| fix      | A bug fix                                   | fix(tui): correct status bar alignment    |
| docs     | Documentation only                          | docs: clarify install instructions        |
| chore    | Tooling / housekeeping                      | chore: bump dependencies                  |
| refactor | Internal refactor without behavior change   | refactor(core): extract retry helper      |
| test     | Adding or improving tests                   | test(agent-core-v2): cover skill resolver    |
| ci       | CI / build pipeline changes                 | ci: cache pnpm store                      |
| build    | Build system / artifact changes             | build(native): add win32-arm64 target     |
| perf     | Performance improvement                     | perf(session): batch event flushes        |
| style    | Formatting only (no logic)                  | style: apply oxlint --fix                 |

The `pr-title-checker` workflow checks PR titles against the repository's configured pattern (see `.github/pr-title-checker-config.json`).

## Changesets

This repo uses [changesets](https://github.com/changesets/changesets) to manage versioning and releases.

- Every PR that affects release artifacts (code, behavior, public API) **must** include a changeset.
- Docs-only, test-only, or CI-only PRs may skip changesets.
- Generate one with `pnpm changeset` and follow the prompts (which packages are touched, which bump level).
- For repo-specific conventions on package selection and bump levels, see `.changeset/README.md`. When working in this repo with coding agents, use the `gen-changesets` skill.

## Pull Requests

- **One PR, one concern**: Keep each PR focused on a single problem or agreed
  change. Avoid bundling unrelated fixes across areas, and avoid splitting
  closely related minor tweaks into a burst of tiny PRs.
- **Open PR concurrency**: First-time external contributors are encouraged to
  start with **1** focused PR to get familiar with the review flow. External
  contributors without repository write access should keep at most **3** open
  non-draft PRs at a time.
  - If a larger change genuinely requires a coordinated series of PRs, align on
    the sequence, review checkpoints, and any concurrency exception with
    maintainers in an issue first; keep dependent follow-up PRs in Draft until
    earlier ones land unless agreed otherwise.
  - Draft PRs do not count toward the review queue, but they still trigger main
    CI (`.github/workflows/ci.yml`), so please open drafts sparingly.
- **Template and verification**: Fill out the [PR template](.github/pull_request_template.md)
  for every pull request and record concrete verification evidence (commands
  run, results observed, and any unverified boundaries). For user-visible GUI
  changes, attach before/after screenshots or a short recording; non-visual
  changes do not require screenshots.
- **Checks**: PR titles must follow [Commit Convention](#commit-convention);
  CI runs build, lint, typecheck, docs-governance checks, and test suites on
  pull requests.
- **Documentation lifecycle**: If your change alters generated manifests,
  maintainer contracts, or reader-visible behavior (commands, settings,
  protocols, defaults), record every affected category in the PR template and
  follow [the documentation lifecycle](docs/AGENTS.md#documentation-lifecycle)
  — `Generated` projections must be updated in the same PR, while named
  `Maintainer` or `User` views may be completed in the PR or explicitly
  deferred with target paths, an owner, and a delivery boundary.

## Code Style

- TypeScript across the codebase.
- Linting via `oxlint` (config in `.oxlintrc.json`).
- Auto-formatting via `pnpm lint:fix`.
- Follow existing local patterns when the lint rules do not cover a style choice.

## Translations

Kiki uses a two-tier README translation policy so the repository root stays clean and installation instructions never silently drift:

- **Tier 1 (maintainer-synced, repository root — 2 files max):** `README.md` (canonical English) and `README.zh-CN.md` (Simplified Chinese, mirroring `docs/en/` and `docs/zh/`). Both stay in lockstep on every release PR.
- **Tier 2 (community-maintained, `docs/i18n/`):** Community README translations live at `docs/i18n/README.<lang>.md` (never in the repository root). Up to two community locales are linked directly from the root language switcher; once three or more community translations exist, the root switcher points to a `docs/i18n/README.md` index table with each locale's last-synced version.

When opening a translation PR:

- Place the file at `docs/i18n/README.<lang>.md` and include the two-line community translation notice at the top naming the synced Kiki version and linking back to `../../README.md` and `../../README.zh-CN.md`.
- Keep all relative links (`../public/...`, `../../LICENSE`, `../../.github/SECURITY.md`, etc.) verified against the repository tree.
- Do not add links to third-party auto-translation proxy hosts (such as `openaitx.github.io`).

## Code of Conduct

Participation in this repository is governed by the [Code of Conduct](.github/CODE_OF_CONDUCT.md).

## Reporting Security Issues

Found a security issue? Please see [.github/SECURITY.md](.github/SECURITY.md) instead of opening a public issue.

## License

By contributing to this repository, you agree that your contributions will be licensed under the [MIT License](LICENSE).
