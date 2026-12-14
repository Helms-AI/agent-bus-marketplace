import type { MarketplaceEnv } from '../env';
import { sha256Hex, toBase64 } from '../crypto/ed25519';
import { GitHubDownloadLimitError, GitHubReleaseHttpError, type GitHubClient, type GitHubReleasePayload } from '../github/client';
import {
  ReleaseReadError, type DiscoveredRelease, type FindReleaseInput, type ReadAssetInput,
  type ReadAssetResult, type ReleaseAsset, type ReleaseSource,
} from './source';

const digestPattern = /^[a-f0-9]{64}$/;
const maxAssetBytes = 67_108_864;

export type GitHubReleaseReader = Pick<GitHubClient, 'createInstallationToken' | 'fetchReleaseByTag' | 'downloadAsset'>;

export interface GitHubReleaseOptions {
  readonly installationId?: number;
}

interface GitHubDiscovery {
  readonly release: DiscoveredRelease;
  readonly source: string;
  readonly payload: GitHubReleasePayload;
  readonly token: string | undefined;
}

async function upstream<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof GitHubDownloadLimitError) throw new ReleaseReadError('INVALID_PARAMS', message, { reason: 'TOO_LARGE' });
    if (error instanceof GitHubReleaseHttpError) {
      if (error.status === 404) throw new ReleaseReadError('INVALID_PARAMS', message, { reason: 'NOT_FOUND' });
      if (error.status === 401 || error.status === 403 && !error.rateLimited) {
        throw new ReleaseReadError('PERMISSION_DENIED', message);
      }
    }
    throw new ReleaseReadError('UNAVAILABLE', message);
  }
}

export class GitHubReleaseSource implements ReleaseSource {
  private discovered?: GitHubDiscovery;

  constructor(private readonly github: GitHubReleaseReader, private readonly options: GitHubReleaseOptions) {}

  async findRelease(input: FindReleaseInput): Promise<DiscoveredRelease> {
    const discovery = await this.discover(input);
    this.discovered = discovery;
    return discovery.release;
  }

  private async discover(input: FindReleaseInput): Promise<GitHubDiscovery> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(input.source) || input.source.split('/').some(part => part === '.' || part === '..') ||
        input.source.length > 512 || input.version.length === 0 || input.version.length > 512) {
      throw new ReleaseReadError('INVALID_PARAMS', 'A GitHub owner/repository and exact release tag are required');
    }
    const { installationId } = this.options;
    const token = installationId === undefined ? undefined : await upstream(() => this.github.createInstallationToken(installationId));
    const payload = await upstream(() => this.github.fetchReleaseByTag(input.source, input.version, token));
    if (payload.tag_name !== input.version) {
      throw new ReleaseReadError('SCHEMA_MISMATCH', 'GitHub returned a different release tag');
    }
    const release: DiscoveredRelease = {
      id: String(payload.id), version: payload.tag_name, draft: payload.draft,
      prerelease: payload.prerelease, body: payload.body,
      assets: payload.assets.map((asset): ReleaseAsset => {
        const sha256 = asset.digest?.startsWith('sha256:') ? asset.digest.slice(7) : undefined;
        return {
          id: String(asset.id), name: asset.name, size: asset.size,
          downloadUrl: asset.browser_download_url,
          ...(sha256 && digestPattern.test(sha256) ? { sha256 } : {}),
        };
      }),
    };
    return { release, source: input.source, payload, token };
  }

  async readAsset(input: ReadAssetInput): Promise<ReadAssetResult> {
    if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes < 0 || input.maxBytes > maxAssetBytes ||
        input.expectedSha256 !== undefined && !digestPattern.test(input.expectedSha256)) {
      throw new ReleaseReadError('INVALID_PARAMS', 'Invalid release asset byte ceiling or digest');
    }
    const cached = this.discovered;
    const discovery = cached?.source === input.source && cached.release.version === input.version
      ? cached : await this.discover(input);
    if (discovery.release.id !== input.releaseId) {
      throw new ReleaseReadError('INVALID_PARAMS', 'The requested release identity is no longer available', { reason: 'NOT_FOUND' });
    }
    const metadata = discovery.release.assets.find(asset => asset.id === input.assetId);
    const asset = discovery.payload.assets.find(candidate => String(candidate.id) === input.assetId);
    if (!asset || !metadata) throw new ReleaseReadError('INVALID_PARAMS', 'The asset is not part of the requested release', { reason: 'NOT_FOUND' });
    if (asset.size > input.maxBytes) throw new ReleaseReadError('INVALID_PARAMS', 'The release asset exceeds the size ceiling', { reason: 'TOO_LARGE' });

    const bytes = await upstream(() => this.github.downloadAsset(asset, input.maxBytes, discovery.token));
    if (bytes.byteLength > input.maxBytes) throw new ReleaseReadError('INVALID_PARAMS', 'The release asset exceeds the size ceiling', { reason: 'TOO_LARGE' });
    const sha256 = await sha256Hex(bytes);
    if (bytes.byteLength !== asset.size || metadata.sha256 !== undefined && metadata.sha256 !== sha256 ||
        input.expectedSha256 !== undefined && input.expectedSha256 !== sha256) {
      throw new ReleaseReadError('SCHEMA_MISMATCH', 'The release asset size or digest changed');
    }
    return { contentBase64: toBase64(bytes), size: bytes.byteLength, sha256 };
  }
}

export function defaultReleaseSource(
  env: Pick<MarketplaceEnv, 'GITHUB_APP_ID' | 'GITHUB_APP_PRIVATE_KEY'>,
  github: GitHubReleaseReader,
  installationId: number,
): ReleaseSource {
  return new GitHubReleaseSource(github, {
    installationId: installationId > 0 && env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY ? installationId : undefined,
  });
}
