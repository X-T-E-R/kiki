# Kiki Philosophy

Kiki is a local-first, multi-model agent workbench. This page outlines how we
weigh product scope, core vs. extension boundaries, and long-term maintenance
cost.

For contribution workflow, discussion guidelines, and verification rules, see
[CONTRIBUTING.md](CONTRIBUTING.md). For workspace architecture, UI bases,
generated contracts, and package ownership, see [AGENTS.md](AGENTS.md) and
[MAINTAINERS.md](MAINTAINERS.md).

## Product and Engineering Principles

- **Subtraction-first**: Default to consolidating existing workflows and
  removing friction rather than adding buttons, panels, settings, or
  abstractions. Every new control or code path adds permanent cognitive load
  for users and ongoing maintenance cost for the project. Surface-specific UI
  contracts belong in their owning guides (such as
  [apps/kiki-gui/AGENTS.md](apps/kiki-gui/AGENTS.md)).
- **Lean core, rich extension layers**: Core carries continuous runtime,
  prompt-context, testing, and cross-surface maintenance cost. Capabilities
  tied to a specific domain, device, workflow, or model belong in an extension
  layer; core absorbs only general-purpose seams proven across multiple real
  use cases.
- **Defaults over knobs**: Ship features with sensible default behavior instead
  of accumulating settings switches for narrow personal preferences or
  indefinite legacy fallbacks. Reserve gating for genuine rollout or rollback
  boundaries.
- **Reuse and maintenance discipline**: Prefer existing repository primitives,
  standard libraries, and mature dependencies over parallel implementations.
  Keep shared behavior in a single owning layer rather than duplicating it
  across surfaces or packages.

## Core vs. Extension Boundaries

When deciding where a capability belongs, start from the outermost layer that
can cleanly express it:

| Layer | What belongs here | Where it lives |
| --- | --- | --- |
| **Core** | Shared agent engine, session and transcript contracts, wire protocols, client UI surfaces, and proven general-purpose extension seams | This repository (`X-T-E-R/kiki`) |
| **Plugins** | Domain tools, external app or hardware integrations, custom panels, and specialized workflows | [`kiki-plugins`](https://github.com/X-T-E-R/kiki-plugins), `@kiki/plugin-sdk`, or MCP ([guide](docs/en/customization/plugins.md)) |
| **Recipes** | Model- and provider-specific prompt tuning, request defaults, and compatibility adaptations | [`kiki-recipes`](https://github.com/X-T-E-R/kiki-recipes) ([guide](docs/en/customization/recipes.md)) |
| **Skills** | Reusable task playbooks and procedural workflows (loaded on demand or bundled with plugins) | User, workspace, or plugin skills ([guide](docs/en/customization/skills.md)) |
| **Agent Profiles** | User-owned Markdown role definitions, model bindings, and tool scopes | User or workspace profiles ([guide](docs/en/customization/agent-profiles.md)) |

## Changes We Usually Won't Merge

Well-written code is not automatically a fit for core. Every merged line is an
ongoing commitment across platforms, tests, and future releases. We usually
decline:

- **Single-case switches or special-case branches** added to accommodate one
  niche workflow, personal preference, or non-standard provider quirk that
  should be isolated in configuration, a recipe, or an adapter.
- **Parallel UIs or duplicated wheels** that introduce another graphical
  surface or re-implement logic already owned by an existing package or
  standard library.
- **Unaligned changes to public contracts or defaults**, including public
  protocols, SDK surfaces, default behaviors, or substantial interaction flows
  submitted without prior alignment with maintainers.
- **Drive-by refactors without evidence** — broad reorganizations, style-only
  sweeps, or speculative abstractions not tied to a concrete bug, measurement,
  or agreed roadmap need.
- **Domain-specific capabilities pushed into core** when they fit cleanly as a
  plugin, recipe, skill, or profile.

These are guardrails, not rigid laws — concrete evidence and real user demand
can move a boundary. When you are unsure where an idea belongs, see
[CONTRIBUTING.md](CONTRIBUTING.md) for how to align before coding.
