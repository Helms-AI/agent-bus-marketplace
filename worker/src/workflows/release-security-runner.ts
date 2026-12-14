/**
 * Core 9-step release ingestion, security verification, R2 mirroring,
 * approval gating, and signed index publication runner.
 * Called step-by-step by Cloudflare ReleaseSecurityWorkflow and directly in tests.
 */

import type { SecurityCheckStepResult } from '../../../shared/contracts';
import { fromBase64 } from '../crypto/ed25519';
import { getPublicBaseUrl, type MarketplaceEnv } from '../env';
import type { DiscoveredRelease, ReleaseAsset, ReleaseSource } from '../releases/source';
import { makeStep } from '../security/checks';
import { evaluateReleaseSecurityPipeline } from '../security/pipeline';
import { MAX_METADATA_BYTES, MAX_TARBALL_BYTES } from '../security/tar';
import { IndexPublisher } from '../storage/index-publisher';
import { MarketplaceRepository } from '../storage/repository';

export interface ReleaseWorkflowParams {
  readonly runId: string;
  readonly linkedRepoId: string;
  readonly repoFullName: string;
  readonly releaseTag: string;
  readonly installationId: number;
}

export interface StepExecutor {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

const directExecutor: StepExecutor = {
  async do<T>(_name: string, fn: () => Promise<T>): Promise<T> {
    return fn();
  },
};

export interface ReleaseWorkflowResult {
  readonly ok: boolean;
  readonly approvalStatus: string;
  readonly error?: string;
}

export async function runReleaseSecurityWorkflow(
  env: MarketplaceEnv,
  releases: ReleaseSource,
  params: ReleaseWorkflowParams,
  step: StepExecutor = directExecutor,
): Promise<ReleaseWorkflowResult> {
  const repo = new MarketplaceRepository(env.DB);
  const publisher = new IndexPublisher(env, repo);

  const linkedRepo = await step.do('load-linked-repo', async () => {
    const lr = await repo.getLinkedRepoById(params.linkedRepoId);
    if (!lr) {
      throw new Error(`Linked repository ${params.linkedRepoId} not found`);
    }
    return lr;
  });

  // Discover release metadata and read assets from the configured source.
  let releasePayload: Pick<DiscoveredRelease, 'draft' | 'prerelease' | 'body'>;
  let manifestBytes: Uint8Array;
  let checksumsBytes: Uint8Array;
  let tarballBytes: Uint8Array;
  let tarballFilename: string;
  let fallbackUrl: string | undefined;

  try {
    const fetched = await step.do('fetch-github-release-assets', async () => {
      const identity = { source: linkedRepo.repo_full_name, version: params.releaseTag };
      const rel = await releases.findRelease(identity);
      const manifestAsset = rel.assets.find((a) => a.name === 'extension.json');
      const checksumsAsset = rel.assets.find((a) => a.name === 'checksums.txt');
      const tarballAsset = rel.assets.find((a) => a.name.endsWith('.tar.gz'));

      if (!manifestAsset || !checksumsAsset || !tarballAsset) {
        throw new Error(
          'Release is missing required assets (expected extension.json, checksums.txt, and <name>-v<version>.tar.gz)',
        );
      }

      const read = (asset: ReleaseAsset, maxBytes: number) => releases.readAsset({
        ...identity, releaseId: rel.id, assetId: asset.id, maxBytes, expectedSha256: asset.sha256,
      });
      const [manifest, checksums, tarball] = await Promise.all([
        read(manifestAsset, MAX_METADATA_BYTES),
        read(checksumsAsset, MAX_METADATA_BYTES),
        read(tarballAsset, MAX_TARBALL_BYTES),
      ]);

      return {
        release: { draft: rel.draft, prerelease: rel.prerelease, body: rel.body },
        manifestBase64: manifest.contentBase64,
        checksumsBase64: checksums.contentBase64,
        tarballBase64: tarball.contentBase64,
        tarballFilename: tarballAsset.name,
        fallbackUrl: tarballAsset.downloadUrl ?? null,
      };
    });

    releasePayload = fetched.release;
    manifestBytes = fromBase64(fetched.manifestBase64);
    checksumsBytes = fromBase64(fetched.checksumsBase64);
    tarballBytes = fromBase64(fetched.tarballBase64);
    tarballFilename = fetched.tarballFilename;
    fallbackUrl = fetched.fallbackUrl ?? undefined;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const failStep = makeStep(2, 'asset_fetch', 'Fetch release assets', 'failed', Date.now(), msg);
    await repo.updateSecurityRun(params.runId, {
      status: 'failed',
      approval_status: 'rejected',
      capability_escalated: false,
      escalation_reasons: [],
      steps: [failStep],
      error_message: msg,
      completed: true,
    });
    await repo.markLinkedRepoRunStatus(linkedRepo.id, params.releaseTag, 'failed');
    return { ok: false, approvalStatus: 'rejected', error: msg };
  }

  // Run Steps 1–7 fail-closed security pipeline
  const previousManifest = await repo.getLatestPublishedManifest(linkedRepo.slug);
  const evaluation = await evaluateReleaseSecurityPipeline({
    repoFullName: linkedRepo.repo_full_name,
    expectedSlug: linkedRepo.slug,
    releaseTag: params.releaseTag,
    isDraft: releasePayload.draft,
    isPrerelease: releasePayload.prerelease,
    repoSuspended: linkedRepo.suspended,
    firstReleaseApproved: linkedRepo.first_release_approved,
    autoPublishEnabled: linkedRepo.auto_publish_enabled,
    previousManifest,
    manifestBytes,
    checksumsBytes,
    tarballBytes,
    tarballFilename,
  });

  if (!evaluation.ok || !evaluation.manifest || !evaluation.inspected || !evaluation.tarballSha256 || !evaluation.capabilitiesHash) {
    const msg = evaluation.errorMessage ?? 'Security pipeline rejected release';
    await repo.updateSecurityRun(params.runId, {
      status: 'failed',
      approval_status: 'rejected',
      capability_escalated: evaluation.capabilityEscalated,
      escalation_reasons: evaluation.escalationReasons,
      steps: evaluation.steps,
      error_message: msg,
      completed: true,
    });
    await repo.markLinkedRepoRunStatus(linkedRepo.id, params.releaseTag, 'failed');
    return { ok: false, approvalStatus: 'rejected', error: msg };
  }

  const allSteps: SecurityCheckStepResult[] = [...evaluation.steps];
  const manifest = evaluation.manifest;
  const sha = evaluation.tarballSha256;

  // Step 8: Mirror verified immutable artifacts to R2 & record release/extension in D1
  const tMirror = Date.now();
  const artifactR2Key = `artifacts/${sha}/${manifest.artifact.filename}`;
  const manifestR2Key = `artifacts/${sha}/extension.json`;
  const readmeR2Key = evaluation.inspected.readmeMarkdown ? `artifacts/${sha}/README.md` : '';
  const changelogSource = evaluation.inspected.changelogMarkdown || releasePayload.body || '';
  const changelogR2Key = changelogSource ? `artifacts/${sha}/CHANGELOG.md` : '';

  await step.do('mirror-artifacts-to-r2', async () => {
    await Promise.all([
      env.ARTIFACTS.put(artifactR2Key, tarballBytes, {
        httpMetadata: {
          contentType: 'application/gzip',
          cacheControl: 'public, max-age=31536000, immutable',
        },
        customMetadata: {
          slug: linkedRepo.slug,
          version: manifest.version,
          sha256: sha,
        },
      }),
      env.ARTIFACTS.put(manifestR2Key, manifestBytes, {
        httpMetadata: {
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'public, max-age=31536000, immutable',
        },
      }),
      ...(readmeR2Key
        ? [
            env.ARTIFACTS.put(readmeR2Key, evaluation.inspected!.readmeMarkdown, {
              httpMetadata: { contentType: 'text/markdown; charset=utf-8' },
            }),
          ]
        : []),
      ...(changelogR2Key
        ? [
            env.ARTIFACTS.put(changelogR2Key, changelogSource, {
              httpMetadata: { contentType: 'text/markdown; charset=utf-8' },
            }),
          ]
        : []),
    ]);
  });

  const publishNow = evaluation.approvalStatus === 'published';
  allSteps.push(
    makeStep(
      8,
      'r2_mirror_gate',
      'R2 mirror & approval gate',
      'passed',
      tMirror,
      publishNow
        ? `Mirrored immutable tarball (${sha.slice(0, 12)}...) to R2 and auto-approved release.`
        : `Mirrored verified tarball (${sha.slice(0, 12)}...) to R2; queued for maintainer approval.`,
      { artifact_r2_key: artifactR2Key, approval_status: evaluation.approvalStatus },
    ),
  );

  await step.do('persist-release-d1', async () => {
    await repo.upsertExtensionFromManifest({
      linkedRepo,
      manifest,
      readmeR2Key,
      changelogR2Key,
      publishNow,
    });
    await repo.upsertRelease({
      slug: linkedRepo.slug,
      version: manifest.version,
      release_tag: params.releaseTag,
      approval_status: evaluation.approvalStatus,
      security_status: 'passed',
      tarball_sha256: sha,
      entrypoint_sha256: manifest.artifact.entrypoint_sha256,
      size_bytes: tarballBytes.byteLength,
      artifact_filename: manifest.artifact.filename,
      artifact_r2_key: artifactR2Key,
      manifest_r2_key: manifestR2Key,
      fallback_url: fallbackUrl ?? `${getPublicBaseUrl(env).replace(/\/+$/, '')}/artifacts/${sha}/${encodeURIComponent(manifest.artifact.filename)}`,
      manifest,
      capabilities_hash: evaluation.capabilitiesHash!,
      capability_escalated: evaluation.capabilityEscalated,
      escalation_reasons: evaluation.escalationReasons,
    });
    if (publishNow) {
      await repo.recomputeLatestExtensionVersion(linkedRepo.slug);
    }
  });

  // Step 9: Rebuild & Ed25519-sign index.json if auto-published
  const tSign = Date.now();
  if (publishNow) {
    const published = await step.do('rebuild-signed-index', async () => {
      return publisher.rebuildAndPublishIndex();
    });
    allSteps.push(
      makeStep(
        9,
        'index_publish',
        'Signed index publication',
        'passed',
        tSign,
        `Published signed index.json sequence #${published.sequence} and purged edge cache.`,
        { sequence: published.sequence, etag: published.etag },
      ),
    );
  } else {
    allSteps.push(
      makeStep(
        9,
        'index_publish',
        'Signed index publication',
        'skipped',
        tSign,
        'Awaiting maintainer approval in Admin Moderation Console before indexing.',
      ),
    );
  }

  await repo.updateSecurityRun(params.runId, {
    version: manifest.version,
    status: 'passed',
    approval_status: evaluation.approvalStatus,
    capability_escalated: evaluation.capabilityEscalated,
    escalation_reasons: evaluation.escalationReasons,
    steps: allSteps,
    error_message: null,
    completed: true,
  });
  await repo.markLinkedRepoRunStatus(linkedRepo.id, params.releaseTag, 'passed');

  return { ok: true, approvalStatus: evaluation.approvalStatus };
}
