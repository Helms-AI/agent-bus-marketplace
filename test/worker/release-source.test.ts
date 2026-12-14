import { afterEach, describe, expect, it, vi } from 'vitest';
import { FetchGitHubClient, type GitHubReleaseAsset, type GitHubReleasePayload } from '../../worker/src/github/client';
import { defaultReleaseSource, GitHubReleaseSource, type GitHubReleaseReader } from '../../worker/src/releases/github';
import type { ReadAssetInput } from '../../worker/src/releases/source';

const sha256 = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
const publicUrl = 'https://github.com/Owner/Repo/releases/download/v1/hello.txt';
const assetApiUrl = 'https://api.github.com/repos/Owner/Repo/releases/assets/23';
const asset: GitHubReleaseAsset = {
  id: 23, name: 'hello.txt', size: 5, digest: 'sha256:' + sha256,
  browser_download_url: publicUrl, url: assetApiUrl,
};
const release: GitHubReleasePayload = {
  id: 7, tag_name: 'v1', name: 'Test release', body: null, draft: false,
  prerelease: false, published_at: null, assets: [asset],
};
const find = { source: 'Owner/Repo', version: 'v1' };
const read: ReadAssetInput = { ...find, releaseId: '7', assetId: '23', maxBytes: 5, expectedSha256: sha256 };

afterEach(() => vi.unstubAllGlobals());

describe('GitHub Releases SPI provider', () => {
  it('resolves exact versions and verifies bytes on authenticated reads and retries', async () => {
    const github = {
      createInstallationToken: vi.fn<GitHubReleaseReader['createInstallationToken']>().mockResolvedValue('fixture-token'),
      fetchReleaseByTag: vi.fn<GitHubReleaseReader['fetchReleaseByTag']>().mockResolvedValue(release),
      downloadAsset: vi.fn<GitHubReleaseReader['downloadAsset']>().mockResolvedValue(new TextEncoder().encode('hello')),
    };
    const provider = defaultReleaseSource({ GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: 'fixture-key' }, github, 8);
    await expect(provider.findRelease(find)).resolves.toEqual({
      id: '7', version: 'v1', body: null, draft: false, prerelease: false,
      assets: [{ id: '23', name: 'hello.txt', size: 5, sha256, downloadUrl: publicUrl }],
    });
    const expected = { contentBase64: 'aGVsbG8=', size: 5, sha256 };
    await expect(provider.readAsset(read)).resolves.toEqual(expected);
    await expect(provider.readAsset(read)).resolves.toEqual(expected);
    expect(github.createInstallationToken).toHaveBeenCalledExactlyOnceWith(8);
    expect(github.fetchReleaseByTag).toHaveBeenCalledExactlyOnceWith('Owner/Repo', 'v1', 'fixture-token');
    expect(github.downloadAsset).toHaveBeenNthCalledWith(2, asset, 5, 'fixture-token');
  });

  it('reads a legacy release without an upstream digest, using the public asset ID', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ...release, assets: [{ ...asset, digest: null }] }))
      .mockResolvedValueOnce(new Response('hello'));
    vi.stubGlobal('fetch', fetch);
    const provider = new GitHubReleaseSource(new FetchGitHubClient({}), {});
    await expect(provider.readAsset(read)).resolves.toEqual({ contentBase64: 'aGVsbG8=', size: 5, sha256 });
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.github.com/repos/Owner/Repo/releases/tags/v1');
    expect(fetch.mock.calls[1]?.[0]).toBe(assetApiUrl);
    expect(fetch.mock.calls[1]?.[1]?.headers).not.toHaveProperty('Authorization');
  });

  it('drops installation credentials before following a signed asset redirect', async () => {
    const destination = 'https://release-assets.githubusercontent.com/artifact?signature=fixture';
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: destination } }))
      .mockResolvedValueOnce(new Response('hello'));
    vi.stubGlobal('fetch', fetch);
    const bytes = await new FetchGitHubClient({}).downloadAsset(asset, 5, 'fixture-token');
    expect(new TextDecoder().decode(bytes)).toBe('hello');
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      headers: { Authorization: 'Bearer fixture-token' }, redirect: 'manual',
    });
    expect(String(fetch.mock.calls[1]?.[0])).toBe(destination);
    expect(fetch.mock.calls[1]?.[1]?.headers).not.toHaveProperty('Authorization');
  });

  it('rejects an asset redirect outside GitHub without contacting it', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://example.com/asset' } }));
    vi.stubGlobal('fetch', fetch);
    await expect(new FetchGitHubClient({}).downloadAsset(asset, 5, 'fixture-token')).rejects.toThrow('Invalid GitHub asset redirect');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ releaseId: '8' }, 'NOT_FOUND'],
    [{ assetId: '8' }, 'NOT_FOUND'],
    [{ maxBytes: 4 }, 'TOO_LARGE'],
  ])('rejects identity or size changes before downloading %j', async (overrides, reason) => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(release));
    vi.stubGlobal('fetch', fetch);
    const provider = new GitHubReleaseSource(new FetchGitHubClient({}), {});
    await expect(provider.readAsset({ ...read, ...overrides })).rejects.toMatchObject({
      code: 'INVALID_PARAMS', retryable: false, detail: { reason },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['HELLO', 'hey'])('rejects corrupted or truncated downloads %s', async body => {
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(release))
      .mockResolvedValueOnce(new Response(body)));
    const provider = new GitHubReleaseSource(new FetchGitHubClient({}), {});
    await expect(provider.readAsset(read)).rejects.toMatchObject({ code: 'SCHEMA_MISMATCH', retryable: false });
  });

  it('enforces the byte ceiling even when a response omits Content-Length', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(release))
      .mockResolvedValueOnce(new Response('longer than claimed')));
    const provider = new GitHubReleaseSource(new FetchGitHubClient({}), {});
    await expect(provider.readAsset(read)).rejects.toMatchObject({
      code: 'INVALID_PARAMS', detail: { reason: 'TOO_LARGE' },
    });
  });

  it.each([
    [404, {}, 'INVALID_PARAMS', false],
    [403, {}, 'PERMISSION_DENIED', false],
    [403, { 'x-ratelimit-remaining': '0' }, 'UNAVAILABLE', true],
    [503, {}, 'UNAVAILABLE', true],
  ] as const)('classifies HTTP %i with headers %j', async (status, headers, code, retryable) => {
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status, headers })));
    const provider = new GitHubReleaseSource(new FetchGitHubClient({}), {});
    await expect(provider.findRelease(find)).rejects.toMatchObject({ code, retryable });
  });

  it('rejects asset URLs outside GitHub on the API boundary', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({
      ...release, assets: [{ ...asset, url: 'https://example.com/assets/23' }],
    })));
    const provider = new GitHubReleaseSource(new FetchGitHubClient({}), {});
    await expect(provider.findRelease(find)).rejects.toThrow('Invalid GitHub release metadata');
  });

  it('does not fall back from an exact lookup to a different version or repository', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ ...release, tag_name: 'latest' }));
    vi.stubGlobal('fetch', fetch);
    const provider = new GitHubReleaseSource(new FetchGitHubClient({}), {});
    await expect(provider.findRelease({ ...find, source: 'Owner/..' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(fetch).not.toHaveBeenCalled();
    await expect(provider.findRelease(find)).rejects.toMatchObject({ code: 'SCHEMA_MISMATCH' });
  });
});
