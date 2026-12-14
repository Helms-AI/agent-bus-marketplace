/**
 * GitHub OAuth & GitHub App API client (pure Fetch + Web Crypto RS256 JWT).
 * Enforces bounded streaming downloads so oversized upstream assets fail closed.
 */

import { signGitHubAppJwt } from '../crypto/ed25519';

const GITHUB_API_BASE = 'https://api.github.com';
const USER_AGENT = 'agent-bus-marketplace/1.0 (+https://agent-bus.helms.ai/marketplace)';

export interface GitHubOAuthUser {
  readonly id: number;
  readonly login: string;
  readonly name: string | null;
  readonly bio: string | null;
  readonly avatar_url: string;
  readonly blog: string | null;
  readonly html_url: string;
}

export interface GitHubReleaseAsset {
  readonly id: number;
  readonly name: string;
  readonly size: number;
  readonly browser_download_url: string;
  readonly digest?: string | null;
  readonly url: string;
}

export interface GitHubReleasePayload {
  readonly id: number;
  readonly tag_name: string;
  readonly name: string | null;
  readonly body: string | null;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly published_at: string | null;
  readonly assets: readonly GitHubReleaseAsset[];
}

export interface GitHubRepoSummary {
  readonly full_name: string;
  readonly default_branch: string;
  readonly private: boolean;
  readonly html_url: string;
  readonly description: string | null;
}

export class GitHubReleaseHttpError extends Error {
  constructor(message: string, readonly status: number, readonly rateLimited: boolean) {
    super(message);
  }
}

export class GitHubDownloadLimitError extends Error {}

function releaseHttpError(message: string, response: Response): GitHubReleaseHttpError {
  return new GitHubReleaseHttpError(
    message, response.status,
    response.status === 429 || response.headers.has('retry-after') || response.headers.get('x-ratelimit-remaining') === '0',
  );
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function githubUrl(value: unknown, host: string): value is string {
  return typeof value === 'string' && value.startsWith(`https://${host}/`);
}

function isReleaseAsset(value: unknown): value is GitHubReleaseAsset {
  return typeof value === 'object' && value !== null &&
    'id' in value && positiveId(value.id) &&
    'name' in value && typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 512 &&
    'size' in value && typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size >= 0 &&
    'browser_download_url' in value && githubUrl(value.browser_download_url, 'github.com') &&
    'url' in value && githubUrl(value.url, 'api.github.com') &&
    (!('digest' in value) || value.digest === null || typeof value.digest === 'string');
}

function isRelease(value: unknown): value is GitHubReleasePayload {
  return typeof value === 'object' && value !== null &&
    'id' in value && positiveId(value.id) &&
    'tag_name' in value && typeof value.tag_name === 'string' &&
    'name' in value && (value.name === null || typeof value.name === 'string') &&
    'body' in value && (value.body === null || typeof value.body === 'string') &&
    'draft' in value && typeof value.draft === 'boolean' &&
    'prerelease' in value && typeof value.prerelease === 'boolean' &&
    'published_at' in value && (value.published_at === null || typeof value.published_at === 'string') &&
    'assets' in value && Array.isArray(value.assets) && value.assets.every(isReleaseAsset);
}

export async function readResponseBounded(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  if (!response.body) {
    return new Uint8Array(0);
  }
  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new GitHubDownloadLimitError(`${label} exceeds size ceiling (${parsed} > ${maxBytes} bytes)`);
    }
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new GitHubDownloadLimitError(`${label} exceeds size ceiling (${maxBytes} bytes)`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export interface GitHubClient {
  exchangeOAuthCode(code: string, redirectUri: string): Promise<string>;
  fetchOAuthUser(accessToken: string): Promise<GitHubOAuthUser>;
  createInstallationToken(installationId: number): Promise<string>;
  fetchReleaseByTag(repoFullName: string, tag: string, token?: string): Promise<GitHubReleasePayload>;
  downloadAsset(asset: GitHubReleaseAsset, maxBytes: number, token?: string): Promise<Uint8Array>;
  listInstallationRepos(installationId: number): Promise<readonly GitHubRepoSummary[]>;
  fetchUserInstallations(accessToken: string): Promise<readonly { id: number; account_login: string }[]>;
}

export class FetchGitHubClient implements GitHubClient {
  constructor(
    private readonly config: {
      readonly oauthClientId?: string;
      readonly oauthClientSecret?: string;
      readonly appId?: string;
      readonly appPrivateKeyPem?: string;
    },
  ) {}

  async exchangeOAuthCode(code: string, redirectUri: string): Promise<string> {
    if (!this.config.oauthClientId || !this.config.oauthClientSecret) {
      throw new Error('GitHub OAuth is not configured on this marketplace instance');
    }
    const res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        client_id: this.config.oauthClientId,
        client_secret: this.config.oauthClientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    });
    if (!res.ok) {
      throw new Error(`GitHub OAuth token exchange failed (${res.status})`);
    }
    const data = (await res.json()) as { access_token?: string; error_description?: string };
    if (!data.access_token) {
      throw new Error(data.error_description || 'GitHub OAuth returned no access token');
    }
    return data.access_token;
  }

  async fetchOAuthUser(accessToken: string): Promise<GitHubOAuthUser> {
    const res = await fetch(`${GITHUB_API_BASE}/user`, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`GitHub user lookup failed (${res.status})`);
    }
    return (await res.json()) as GitHubOAuthUser;
  }

  async fetchUserInstallations(accessToken: string): Promise<readonly { id: number; account_login: string }[]> {
    const res = await fetch(`${GITHUB_API_BASE}/user/installations`, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      installations?: Array<{ id: number; account?: { login?: string } }>;
    };
    return (data.installations ?? []).map((inst) => ({
      id: inst.id,
      account_login: inst.account?.login ?? '',
    }));
  }

  async createInstallationToken(installationId: number): Promise<string> {
    if (!this.config.appId || !this.config.appPrivateKeyPem) {
      throw new Error('GitHub App credentials are not configured');
    }
    const jwt = await signGitHubAppJwt(this.config.appId, this.config.appPrivateKeyPem);
    const res = await fetch(`${GITHUB_API_BASE}/app/installations/${installationId}/access_tokens`, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${jwt}`,
        'User-Agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw releaseHttpError(`GitHub installation token request failed (${res.status})`, res);
    }
    const data = (await res.json()) as { token?: string };
    if (!data.token) {
      throw new Error('GitHub installation token response missing token');
    }
    return data.token;
  }

  async listInstallationRepos(installationId: number): Promise<readonly GitHubRepoSummary[]> {
    const token = await this.createInstallationToken(installationId);
    const res = await fetch(`${GITHUB_API_BASE}/installation/repositories?per_page=100`, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': USER_AGENT,
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`GitHub installation repositories lookup failed (${res.status})`);
    }
    const data = (await res.json()) as { repositories?: GitHubRepoSummary[] };
    return data.repositories ?? [];
  }

  async fetchReleaseByTag(
    repoFullName: string,
    tag: string,
    token?: string,
  ): Promise<GitHubReleasePayload> {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': USER_AGENT,
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(
      `${GITHUB_API_BASE}/repos/${repoFullName}/releases/tags/${encodeURIComponent(tag)}`,
      { headers, signal: AbortSignal.timeout(15_000) },
    );
    if (!res.ok) {
      throw releaseHttpError(`GitHub release lookup for ${repoFullName}@${tag} failed (${res.status})`, res);
    }
    const payload: unknown = await res.json();
    if (!isRelease(payload)) throw new Error('Invalid GitHub release metadata');
    return payload;
  }

  async downloadAsset(
    asset: GitHubReleaseAsset,
    maxBytes: number,
    token?: string,
  ): Promise<Uint8Array> {
    const headers: Record<string, string> = {
      Accept: 'application/octet-stream',
      'User-Agent': USER_AGENT,
    };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const signal = AbortSignal.timeout(30_000);
    let res = await fetch(asset.url, { headers, redirect: 'manual', signal });
    if (res.status === 302) {
      const location = res.headers.get('location');
      if (!location) throw new Error('GitHub asset redirect is missing a destination');
      const redirect = new URL(location);
      if (redirect.protocol !== 'https:' || redirect.username || redirect.password ||
          !(redirect.hostname === 'github.com' || redirect.hostname.endsWith('.githubusercontent.com'))) {
        throw new Error('Invalid GitHub asset redirect destination');
      }
      // Installation tokens are scoped to the API request, including on Workers.
      res = await fetch(redirect, { headers: { 'User-Agent': USER_AGENT }, redirect: 'manual', signal });
    }
    if (!res.ok) {
      throw releaseHttpError(`GitHub asset download failed for ${asset.name} (${res.status})`, res);
    }
    return readResponseBounded(res, maxBytes, asset.name);
  }
}
