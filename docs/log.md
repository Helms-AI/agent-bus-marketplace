# Documentation Log

## 2026-12-12

- Updated the marketplace to use `@helms-ai/tokens` and `@helms-ai/ui`. The header and footer link to the [Helms AI repository](https://github.com/Helms-AI/agent-bus-marketplace). The deployment guide now points to the Helms AI vault.

## 2026-12-11

- Initial release of `Helms-AI/agent-bus-marketplace`: Cloudflare Worker API, D1 schema (`migrations/0001_init.sql`), R2 mirror & Ed25519 signed `index.json` / `revocations.json` publisher, 9-step `ReleaseSecurityWorkflow`, GitHub OAuth & App webhook handler, Turnstile middleware, Analytics Engine telemetry, and Atomic Design React+Vite `/marketplace` portal on `@ryanhelms/tokens` and `@ryanhelms/ui`.
