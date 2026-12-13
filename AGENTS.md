# Agent Bus Marketplace Development Guide

This repository contains the standalone Cloudflare Workers + D1 + R2 + Workflows extension marketplace for Agent Bus (`https://agent-bus.helms.ai/marketplace`).

## Boundaries & Invariants

- **External Ecosystem Only:** Keep core `agent-bus` transport runtime, NATS broker logic, and TOC UI in `Helms-AI/agent-bus`. This repository owns contributor accounts/profiles, linked GitHub repos, automated release security scanning, R2 artifact mirroring, Ed25519 index signing, admin moderation, and the `/marketplace` portal.
- **Zero Secrets in Git:** Never commit `CLOUDFLARE_ACCOUNT_ID`, Cloudflare API tokens, Ed25519 private signing keys, GitHub App private keys, OAuth secrets, or Turnstile secrets. Keep the Cloudflare API token and account ID in GitHub Actions repository secrets and runtime secrets in Cloudflare Worker secrets. Use the built-in GitHub token with package read access for builds.
- **Frozen Contracts:** Keep `shared/contracts.ts`, `schemas/index.v1.schema.json`, and `schemas/revocations.v1.schema.json` strictly backwards-compatible with `agent-bus` Go `IndexClient` and `ExtensionSupervisor`.
- **Architecture:** Maintain GoF Facade (`MarketplaceFacade`), Strategy (`worker/src/security/checks.ts`), Chain of Responsibility (`worker/src/security/pipeline.ts`), and Atomic Design (`web/src/{atoms,molecules,templates,pages}`) built on `@helms-ai/tokens` and `@helms-ai/ui`.
- **Verification:** Always run `npm test && npm run build` before committing or opening pull requests.
