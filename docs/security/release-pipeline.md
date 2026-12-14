---
type: Security
title: Fail-Closed Release Security Pipeline
description: Nine-step Cloudflare Workflow validating extension.json v1/v2, checksums.txt, streaming tar.gz archives, static secrets, capability diffs, and Ed25519 signing.
generated:
  at: "2026-12-11"
  stale_after: "2027-06-11"
---

# Fail-Closed Release Security Pipeline

Every `release.published` webhook (verified in constant time with GitHub App HMAC-SHA-256 `X-Hub-Signature-256`) launches `ReleaseSecurityWorkflow`:

1. **Repository authorization:** Rejects suspended repos, drafts, and prereleases.
2. **Asset presence & bounds:** Enforces 1 MiB metadata and 64 MiB compressed tarball limits via bounded streaming downloads.
3. **Manifest schema (`extension.json` v1/v2):** Enforces exact parity with Go `agent-bus` `ValidateExtensionManifest`.
4. **SHA-256 integrity:** Verifies `checksums.txt` against both `extension.json` and the `.tar.gz` archive.
5. **Streaming tarball safety:** Pure Web Streams decompression (128 MiB uncompressed cap, max 4096 entries) rejecting absolute paths, `..` traversal, symlinks, hardlinks, devices, duplicate paths, entrypoint/file hash mismatches, and disguised native binaries in script extensions.
6. **Static secret & dangerous pattern scan:** Blocks leaked API tokens, PEM keys, personal paths, and `curl|sh` installers.
7. **Capability & permission diff:** Computes `capabilities_hash` and flags major semver bumps, new `env_vars`, `ingest` enablement, or widened network permissions.
8. **R2 mirror & approval gate:** Mirrors verified immutable blobs to R2; first releases and capability escalations enter `pending_approval`, while subsequent non-breaking releases of approved repos auto-publish.
9. **Signed index publication:** Increments monotonic `sequence`, signs raw JSON bytes with Ed25519 (`abm-ed25519-2026-91528cddc0b3`), writes to R2, and purges Workers Cache.

The release reader implements Harness SPI `marketplace-release@0.1` (revision `0.1.0`). The GitHub adapter resolves the exact tag, reads assets by their release and asset identities, and verifies byte ceilings, declared sizes, and available SHA-256 digests. The Cloudflare workflow and inline runner bind the same adapter. Both keep the existing GitHub App credentials and the marketplace checksum and approval checks.

The independent `marketplace-repository@0.1` contract concerns Git source refs and commit-pinned file reads. The release scanner needs only the release reader. R2 mirroring and signed catalog publication remain part of the marketplace workflow.

See also [Marketplace Platform Architecture](../architecture/marketplace-platform.md) and [Documentation Index](../index.md).
