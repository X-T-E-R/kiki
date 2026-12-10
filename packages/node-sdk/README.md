# @kiki/node-sdk

The TypeScript surface Kiki applications embed: host setup, session control,
and provider wiring, without pulling in the CLI.

This is a private workspace package, not an npm distribution. To connect an
external application to an installed Kiki server, use the [REST and WebSocket
API](../../docs/en/server/rest-api.md).

`@kiki/klient` is the contract-validated client facade, and it is the surface to
reach for when you want zod-checked calls and swappable transports. Reach for
this package when you are hosting the agent inside your own process —
`apps/kimi-code` builds its CLI on it.

For a checkout example, see [kimi-harness-smoke.ts](./examples/kimi-harness-smoke.ts).
It creates a session in a temporary home, renames it and exports it without
sending a prompt. Install the workspace dependencies and set
`KIKI_CODE_SMOKE_VERSION` to the host version before running the example.

## License

MIT
