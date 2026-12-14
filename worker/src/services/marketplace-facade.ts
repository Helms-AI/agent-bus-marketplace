/**
 * GoF Facade: MarketplaceFacade
 * Single cohesive application boundary over D1 repository, R2 IndexPublisher,
 * GitHub OAuth/App client, Turnstile verification, Analytics Engine telemetry,
 * and ReleaseSecurityWorkflow dispatch.
 */

import {
  DEFAULT_MARKETPLACE_KEY_ID,
  DEFAULT_MARKETPLACE_PUBLIC_KEY_PEM,
  MARKETPLACE_CATEGORIES,
  MARKETPLACE_CATEGORY_IDS,
  type ContributorProfile,
  type ExtensionDetailResponse,
  type IndexExtensionEntry,
  type LinkedRepoRecord,
  type MarketplaceMetaResponse,
  type RevocationAction,
  type RevocationSeverity,
  type TrustTier,
} from '../../../shared/contracts';
import { randomTokenHex, sha256Hex, timingSafeEqualStrings, verifyGitHubWebhookSignature } from '../crypto/ed25519';
import { getAdminHandles, getPublicBaseUrl, type MarketplaceEnv } from '../env';
import { FetchGitHubClient, type GitHubClient } from '../github/client';
import { defaultReleaseSource } from '../releases/github';
import {
  SESSION_COOKIE_NAME,
  parseCookie,
  verifyTurnstileToken,
} from '../middleware/security';
import { IndexPublisher } from '../storage/index-publisher';
import { MarketplaceRepository } from '../storage/repository';
import { runReleaseSecurityWorkflow } from '../workflows/release-security-runner';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface AuthContext {
  readonly contributor: ContributorProfile;
  readonly csrfToken: string;
}

export class MarketplaceFacade {
  readonly repo: MarketplaceRepository;
  readonly publisher: IndexPublisher;
  readonly github: GitHubClient;

  constructor(
    private readonly env: MarketplaceEnv,
    deps?: { github?: GitHubClient },
  ) {
    this.repo = new MarketplaceRepository(env.DB);
    this.publisher = new IndexPublisher(env, this.repo);
    this.github =
      deps?.github ??
      new FetchGitHubClient({
        oauthClientId: env.GITHUB_OAUTH_CLIENT_ID,
        oauthClientSecret: env.GITHUB_OAUTH_CLIENT_SECRET,
        appId: env.GITHUB_APP_ID,
        appPrivateKeyPem: env.GITHUB_APP_PRIVATE_KEY,
      });
  }

  recordTelemetry(eventType: string, slug: string, version = ''): void {
    try {
      this.env.TELEMETRY?.writeDataPoint({
        blobs: [eventType, slug, version],
        doubles: [1],
        indexes: [slug || 'index'],
      });
    } catch {
      // Never block request handling on analytics writes
    }
  }

  // --- Public Metadata & Catalog ---

  async getMeta(): Promise<MarketplaceMetaResponse> {
    const base = getPublicBaseUrl(this.env);
    const [state, counts] = await Promise.all([this.repo.getIndexState(), this.repo.getCounts()]);
    return {
      version: '1.0.0',
      key_id: this.env.MARKETPLACE_KEY_ID || DEFAULT_MARKETPLACE_KEY_ID,
      public_key_pem: this.env.MARKETPLACE_PUBLIC_KEY_PEM || DEFAULT_MARKETPLACE_PUBLIC_KEY_PEM,
      index_url: `${base}/index.json`,
      index_sig_url: `${base}/index.json.sig`,
      revocations_url: `${base}/revocations.json`,
      revocations_sig_url: `${base}/revocations.json.sig`,
      index_sequence: state.index_sequence,
      revocations_sequence: state.revocations_sequence,
      extension_count: counts.extensions,
      contributor_count: counts.contributors,
      turnstile_site_key: this.env.TURNSTILE_SITE_KEY || null,
      github_app_slug: this.env.GITHUB_APP_SLUG || 'agent-bus-marketplace',
      oauth_configured: Boolean(this.env.GITHUB_OAUTH_CLIENT_ID && this.env.GITHUB_OAUTH_CLIENT_SECRET),
    };
  }

  async searchCatalog(params: {
    q?: string;
    category?: string;
    runtime?: string;
    tier?: string;
    capability?: string;
    sort?: string;
  }): Promise<{
    categories: typeof MARKETPLACE_CATEGORIES;
    extensions: IndexExtensionEntry[];
    total: number;
  }> {
    const base = getPublicBaseUrl(this.env);
    let entries = await this.repo.buildPublishedIndexEntries(base);

    const q = (params.q ?? '').trim().toLowerCase();
    if (q) {
      entries = entries.filter(
        (e) =>
          e.slug.toLowerCase().includes(q) ||
          e.display_name.toLowerCase().includes(q) ||
          e.summary.toLowerCase().includes(q) ||
          e.author.handle.toLowerCase().includes(q) ||
          e.tags.some((t) => t.toLowerCase().includes(q)),
      );
    }
    if (params.category) {
      entries = entries.filter((e) => e.category === params.category);
    }
    if (params.runtime) {
      entries = entries.filter(
        (e) =>
          e.runtime.kind === params.runtime ||
          (e.runtime.command && e.runtime.command.toLowerCase() === params.runtime?.toLowerCase()),
      );
    }
    if (params.tier) {
      entries = entries.filter((e) => e.trust_tier === params.tier);
    }
    if (params.capability) {
      const cap = params.capability as keyof IndexExtensionEntry['capabilities'];
      entries = entries.filter((e) => Boolean(e.capabilities[cap]));
    }

    if (params.sort === 'newest') {
      entries.sort((a, b) =>
        (b.versions[0]?.published_at ?? '').localeCompare(a.versions[0]?.published_at ?? ''),
      );
    } else if (params.sort === 'name') {
      entries.sort((a, b) => a.display_name.localeCompare(b.display_name));
    } else {
      entries.sort((a, b) => Number(b.featured) - Number(a.featured) || b.installs_30d - a.installs_30d);
    }

    return {
      categories: MARKETPLACE_CATEGORIES,
      extensions: entries,
      total: entries.length,
    };
  }

  async getExtensionDetail(slug: string): Promise<ExtensionDetailResponse> {
    const base = getPublicBaseUrl(this.env);
    const all = await this.repo.buildPublishedIndexEntries(base);
    const entry = all.find((e) => e.slug.toLowerCase() === slug.toLowerCase());
    const row = await this.repo.getExtensionRow(slug);
    if (!entry || !row) {
      throw new HttpError(404, 'not_found', `Extension "${slug}" not found`);
    }

    const [readmeObj, changelogObj, latestRun, revocations] = await Promise.all([
      row.readme_r2_key ? this.env.ARTIFACTS.get(row.readme_r2_key) : Promise.resolve(null),
      row.changelog_r2_key ? this.env.ARTIFACTS.get(row.changelog_r2_key) : Promise.resolve(null),
      this.repo.getLatestSecurityRunForExtension(row.slug),
      this.repo.listRevocations(row.slug),
    ]);

    const meta = this.repo.parseExtensionDetailMeta(row);
    return {
      extension: entry,
      readme_markdown: readmeObj ? await readmeObj.text() : '',
      changelog_markdown: changelogObj ? await changelogObj.text() : '',
      env_vars: meta.env_vars,
      default_filters: meta.default_filters,
      supervision: meta.supervision,
      latest_security_run: latestRun,
      revocations,
    };
  }

  async getContributorPublicProfile(handle: string): Promise<{
    contributor: Omit<ContributorProfile, 'is_admin'>;
    extensions: IndexExtensionEntry[];
  }> {
    const contributor = await this.repo.getContributorByHandle(handle);
    if (!contributor) {
      throw new HttpError(404, 'not_found', `Contributor "${handle}" not found`);
    }
    const base = getPublicBaseUrl(this.env);
    const all = await this.repo.buildPublishedIndexEntries(base);
    const extensions = all.filter((e) => e.author.handle.toLowerCase() === contributor.handle.toLowerCase());
    const { is_admin: _omitted, ...publicProfile } = contributor;
    return { contributor: publicProfile, extensions };
  }

  // --- Auth & Session ---

  async startGitHubOAuth(returnToRaw: string | null): Promise<string> {
    if (!this.env.GITHUB_OAUTH_CLIENT_ID) {
      throw new HttpError(503, 'oauth_unconfigured', 'GitHub OAuth is not configured on this instance yet.');
    }
    const returnTo =
      returnToRaw && returnToRaw.startsWith('/marketplace') && !returnToRaw.startsWith('//')
        ? returnToRaw
        : '/marketplace/dashboard';
    const state = randomTokenHex(24);
    await this.repo.createOAuthState(state, returnTo);
    const base = getPublicBaseUrl(this.env);
    const redirectUri = `${base}/api/auth/callback`;
    const params = new URLSearchParams({
      client_id: this.env.GITHUB_OAUTH_CLIENT_ID,
      redirect_uri: redirectUri,
      scope: 'read:user',
      state,
    });
    return `https://github.com/login/oauth/authorize?${params.toString()}`;
  }

  async finishGitHubOAuth(
    code: string,
    state: string,
  ): Promise<{ sessionToken: string; csrfToken: string; returnTo: string; contributor: ContributorProfile }> {
    const returnTo = await this.repo.consumeOAuthState(state);
    if (!returnTo) {
      throw new HttpError(400, 'invalid_state', 'OAuth state is invalid or expired.');
    }
    const base = getPublicBaseUrl(this.env);
    const accessToken = await this.github.exchangeOAuthCode(code, `${base}/api/auth/callback`);
    const ghUser = await this.github.fetchOAuthUser(accessToken);
    const admins = getAdminHandles(this.env);

    const contributor = await this.repo.upsertContributor({
      github_id: ghUser.id,
      handle: ghUser.login,
      display_name: ghUser.name || ghUser.login,
      bio: ghUser.bio || '',
      avatar_url: ghUser.avatar_url || '',
      website_url: ghUser.blog || '',
      github_url: ghUser.html_url || `https://github.com/${ghUser.login}`,
      is_admin: admins.has(ghUser.login.toLowerCase()),
    });

    // Record user's GitHub App installations if available
    const installs = await this.github.fetchUserInstallations(accessToken);
    for (const inst of installs) {
      await this.repo.upsertInstallation({
        installation_id: inst.id,
        account_login: inst.account_login || contributor.handle,
        account_type: 'User',
        contributor_id: contributor.id,
        active: true,
      });
    }

    const sessionToken = randomTokenHex(32);
    const tokenHash = await sha256Hex(sessionToken);
    const csrfToken = randomTokenHex(24);
    await this.repo.createSession(contributor.id, tokenHash, csrfToken);

    return { sessionToken, csrfToken, returnTo, contributor };
  }

  async resolveAuth(request: Request): Promise<AuthContext | null> {
    const rawToken = parseCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
    if (!rawToken) return null;
    const tokenHash = await sha256Hex(rawToken);
    const session = await this.repo.getSessionByTokenHash(tokenHash);
    if (!session) return null;
    return { contributor: session.contributor, csrfToken: session.csrf_token };
  }

  async requireAuth(request: Request, requireCsrf = false): Promise<AuthContext> {
    const auth = await this.resolveAuth(request);
    if (!auth) {
      throw new HttpError(401, 'unauthorized', 'Sign in with GitHub to perform this action.');
    }
    if (requireCsrf) {
      const provided = request.headers.get('X-CSRF-Token') || '';
      const valid = await timingSafeEqualStrings(provided, auth.csrfToken);
      if (!valid) {
        throw new HttpError(403, 'csrf_invalid', 'Invalid or missing CSRF token.');
      }
    }
    return auth;
  }

  async requireAdmin(request: Request, requireCsrf = false): Promise<AuthContext> {
    const auth = await this.requireAuth(request, requireCsrf);
    if (!auth.contributor.is_admin) {
      throw new HttpError(403, 'forbidden', 'Marketplace maintainer permissions required.');
    }
    return auth;
  }

  async logout(request: Request): Promise<void> {
    const rawToken = parseCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
    if (!rawToken) return;
    await this.repo.deleteSessionByTokenHash(await sha256Hex(rawToken));
  }

  // --- Contributor Profile & Repo Linking ---

  async updateProfile(
    auth: AuthContext,
    body: Record<string, unknown>,
    clientIp: string | null,
  ): Promise<ContributorProfile> {
    const turnstile = await verifyTurnstileToken(this.env, body['cf-turnstile-response'], 'profile_update', clientIp);
    if (!turnstile.ok) {
      throw new HttpError(403, 'turnstile_failed', turnstile.error || 'Bot verification failed');
    }
    const displayName = typeof body['display_name'] === 'string' ? body['display_name'].trim().slice(0, 80) : undefined;
    const bio = typeof body['bio'] === 'string' ? body['bio'].trim().slice(0, 500) : undefined;
    const websiteUrl = typeof body['website_url'] === 'string' ? body['website_url'].trim().slice(0, 200) : undefined;
    if (websiteUrl && !/^https?:\/\//i.test(websiteUrl)) {
      throw new HttpError(400, 'invalid_input', 'website_url must start with https:// or http://');
    }
    const updated = await this.repo.updateContributorProfile(auth.contributor.id, {
      ...(displayName !== undefined ? { display_name: displayName } : {}),
      ...(bio !== undefined ? { bio } : {}),
      ...(websiteUrl !== undefined ? { website_url: websiteUrl } : {}),
    });
    if (!updated) throw new HttpError(404, 'not_found', 'Profile not found');
    return updated;
  }

  async linkRepository(
    auth: AuthContext,
    body: Record<string, unknown>,
    clientIp: string | null,
  ): Promise<LinkedRepoRecord> {
    const turnstile = await verifyTurnstileToken(this.env, body['cf-turnstile-response'], 'repo_link', clientIp);
    if (!turnstile.ok) {
      throw new HttpError(403, 'turnstile_failed', turnstile.error || 'Bot verification failed');
    }

    const repoFullName = typeof body['repo_full_name'] === 'string' ? body['repo_full_name'].trim() : '';
    const slug = typeof body['slug'] === 'string' ? body['slug'].trim().toLowerCase() : '';
    const category = typeof body['category'] === 'string' ? body['category'].trim() : 'developer-tools';
    const installationId = Number(body['github_installation_id'] ?? 0);

    if (!REPO_RE.test(repoFullName) || repoFullName.includes('..')) {
      throw new HttpError(400, 'invalid_input', 'repo_full_name must be valid GitHub owner/repo');
    }
    if (!SLUG_RE.test(slug)) {
      throw new HttpError(400, 'invalid_input', 'slug must match ^[a-z0-9][a-z0-9-]{0,31}$');
    }
    if (!MARKETPLACE_CATEGORY_IDS.has(category)) {
      throw new HttpError(400, 'invalid_input', `Unknown category "${category}"`);
    }

    // Verify ownership: non-admin contributors may only link repos under their GitHub handle
    // or verified installation repositories
    const repoOwner = repoFullName.split('/')[0]!.toLowerCase();
    if (!auth.contributor.is_admin && repoOwner !== auth.contributor.handle.toLowerCase()) {
      if (installationId <= 0) {
        throw new HttpError(
          403,
          'repo_ownership',
          'Provide a valid GitHub App installation_id to link an organization repository.',
        );
      }
      const allowedRepos = await this.github.listInstallationRepos(installationId);
      if (!allowedRepos.some((r) => r.full_name.toLowerCase() === repoFullName.toLowerCase())) {
        throw new HttpError(
          403,
          'repo_ownership',
          `Repository ${repoFullName} is not authorized on GitHub App installation ${installationId}.`,
        );
      }
    }

    const existing = await this.repo.getLinkedRepoByFullName(repoFullName);
    if (existing) {
      throw new HttpError(409, 'already_linked', `Repository ${repoFullName} is already linked.`);
    }

    const linked = await this.repo.createLinkedRepo({
      contributor_id: auth.contributor.id,
      github_installation_id: Number.isFinite(installationId) && installationId >= 0 ? installationId : 0,
      repo_full_name: repoFullName,
      slug,
      category,
      first_release_approved: false,
    });

    await this.repo.appendAuditLog({
      actor_handle: auth.contributor.handle,
      action: 'repo.linked',
      target_type: 'linked_repo',
      target_id: linked.id,
      summary: `Linked ${repoFullName} as slug "${slug}" (${category})`,
    });

    return linked;
  }

  async triggerReleaseScan(
    linkedRepo: LinkedRepoRecord,
    releaseTag: string,
    ctx?: ExecutionContext,
  ): Promise<{ run_id: string; mode: 'workflow' | 'inline' }> {
    if (linkedRepo.suspended) {
      throw new HttpError(403, 'repo_suspended', 'Repository is suspended by marketplace moderation.');
    }
    const run = await this.repo.createSecurityRun({
      linked_repo_id: linkedRepo.id,
      repo_full_name: linkedRepo.repo_full_name,
      slug: linkedRepo.slug,
      release_tag: releaseTag,
    });

    const params = {
      runId: run.id,
      linkedRepoId: linkedRepo.id,
      repoFullName: linkedRepo.repo_full_name,
      releaseTag,
      installationId: linkedRepo.github_installation_id,
    };

    if (this.env.RELEASE_WORKFLOW) {
      await this.env.RELEASE_WORKFLOW.create({
        id: `scan-${run.id}`,
        params,
      });
      return { run_id: run.id, mode: 'workflow' };
    }

    const releases = defaultReleaseSource(this.env, this.github, params.installationId);
    const execPromise = runReleaseSecurityWorkflow(this.env, releases, params);
    if (ctx) {
      ctx.waitUntil(execPromise);
    } else {
      await execPromise;
    }
    return { run_id: run.id, mode: 'inline' };
  }

  // --- GitHub App Webhook ---

  async handleGitHubWebhook(
    request: Request,
    ctx?: ExecutionContext,
  ): Promise<{ handled: boolean; event: string; detail: string; run_id?: string }> {
    const secret = this.env.GITHUB_APP_WEBHOOK_SECRET || '';
    if (!secret) {
      throw new HttpError(503, 'webhook_unconfigured', 'GitHub webhook secret is not configured.');
    }
    const rawBody = new Uint8Array(await request.arrayBuffer());
    const sigHeader = request.headers.get('X-Hub-Signature-256');
    const valid = await verifyGitHubWebhookSignature(secret, rawBody, sigHeader);
    if (!valid) {
      throw new HttpError(401, 'invalid_signature', 'Invalid X-Hub-Signature-256 webhook signature.');
    }

    const event = request.headers.get('X-GitHub-Event') || '';
    const payload = JSON.parse(new TextDecoder().decode(rawBody)) as Record<string, unknown>;

    if (event === 'ping') {
      return { handled: true, event, detail: 'pong' };
    }

    if (event === 'installation') {
      const action = String(payload['action'] ?? '');
      const inst = payload['installation'] as { id?: number; account?: { login?: string; type?: string } } | undefined;
      if (inst?.id) {
        await this.repo.upsertInstallation({
          installation_id: inst.id,
          account_login: inst.account?.login ?? '',
          account_type: inst.account?.type ?? 'User',
          active: action !== 'deleted' && action !== 'suspend',
        });
      }
      return { handled: true, event, detail: `installation ${action}` };
    }

    if (event === 'release') {
      const action = String(payload['action'] ?? '');
      if (action !== 'published') {
        return { handled: false, event, detail: `ignored release action "${action}"` };
      }
      const repoObj = payload['repository'] as { full_name?: string } | undefined;
      const relObj = payload['release'] as { tag_name?: string; draft?: boolean; prerelease?: boolean } | undefined;
      const repoFullName = repoObj?.full_name ?? '';
      const tag = relObj?.tag_name ?? '';
      if (!repoFullName || !tag || relObj?.draft || relObj?.prerelease) {
        return { handled: false, event, detail: 'ignored draft/prerelease or incomplete payload' };
      }
      const linked = await this.repo.getLinkedRepoByFullName(repoFullName);
      if (!linked) {
        return { handled: false, event, detail: `repository ${repoFullName} is not linked` };
      }
      if (linked.suspended) {
        return { handled: false, event, detail: `repository ${repoFullName} is suspended` };
      }
      const triggered = await this.triggerReleaseScan(linked, tag, ctx);
      return { handled: true, event, detail: `triggered scan for ${repoFullName}@${tag}`, run_id: triggered.run_id };
    }

    return { handled: false, event, detail: `ignored event "${event}"` };
  }

  // --- Admin Moderation Console ---

  async approveRelease(auth: AuthContext, releaseId: string, note: string) {
    const updated = await this.repo.reviewRelease(releaseId, 'published', auth.contributor.handle, note);
    if (!updated) throw new HttpError(404, 'not_found', 'Release not found');
    const published = await this.publisher.rebuildAndPublishIndex();
    await this.repo.appendAuditLog({
      actor_handle: auth.contributor.handle,
      action: 'release.approved',
      target_type: 'release',
      target_id: releaseId,
      summary: `Approved ${updated.slug}@${updated.version} (index sequence #${published.sequence})`,
      metadata: { note, sequence: published.sequence },
    });
    return { release: updated, index_sequence: published.sequence };
  }

  async rejectRelease(auth: AuthContext, releaseId: string, note: string) {
    const updated = await this.repo.reviewRelease(releaseId, 'rejected', auth.contributor.handle, note);
    if (!updated) throw new HttpError(404, 'not_found', 'Release not found');
    await this.repo.appendAuditLog({
      actor_handle: auth.contributor.handle,
      action: 'release.rejected',
      target_type: 'release',
      target_id: releaseId,
      summary: `Rejected ${updated.slug}@${updated.version}: ${note || 'failed review'}`,
      metadata: { note },
    });
    return { release: updated };
  }

  async updateTrustTier(auth: AuthContext, slug: string, tier: TrustTier, featured?: boolean) {
    if (!['official', 'verified', 'community'].includes(tier)) {
      throw new HttpError(400, 'invalid_input', 'trust_tier must be official | verified | community');
    }
    const updated = await this.repo.setExtensionTrustTier(slug, tier, featured);
    if (!updated) throw new HttpError(404, 'not_found', `Extension "${slug}" not found`);
    const published = await this.publisher.rebuildAndPublishIndex();
    await this.repo.appendAuditLog({
      actor_handle: auth.contributor.handle,
      action: 'extension.tier_updated',
      target_type: 'extension',
      target_id: slug,
      summary: `Set ${slug} tier=${tier}${featured !== undefined ? ` featured=${featured}` : ''}`,
      metadata: { tier, featured, sequence: published.sequence },
    });
    return { extension: updated, index_sequence: published.sequence };
  }

  async revokeRelease(
    auth: AuthContext,
    body: Record<string, unknown>,
  ) {
    const slug = typeof body['slug'] === 'string' ? body['slug'].trim().toLowerCase() : '';
    const version = typeof body['version'] === 'string' ? body['version'].trim() : '';
    const sha256 = typeof body['sha256'] === 'string' ? body['sha256'].trim().toLowerCase() : '';
    const severity = (body['severity'] as RevocationSeverity) || 'high';
    const action = (body['action'] as RevocationAction) || 'quarantine';
    const reason = typeof body['reason'] === 'string' ? body['reason'].trim() : '';

    if (!SLUG_RE.test(slug) || !version || !SHA256_RE.test(sha256) || !reason) {
      throw new HttpError(400, 'invalid_input', 'slug, version, 64-hex sha256, and reason are required');
    }
    if (!['critical', 'high', 'yanked'].includes(severity)) {
      throw new HttpError(400, 'invalid_input', 'Invalid revocation severity');
    }
    if (!['quarantine', 'warn'].includes(action)) {
      throw new HttpError(400, 'invalid_input', 'Invalid revocation action');
    }

    const entry = await this.repo.createRevocation({
      slug,
      version,
      sha256,
      severity,
      action,
      reason,
      revoked_by: auth.contributor.handle,
    });
    const [revPub, idxPub] = await Promise.all([
      this.publisher.rebuildAndPublishRevocations(),
      this.publisher.rebuildAndPublishIndex(),
    ]);
    await this.repo.appendAuditLog({
      actor_handle: auth.contributor.handle,
      action: 'release.revoked',
      target_type: 'revocation',
      target_id: `${slug}@${version}`,
      summary: `Revoked ${slug}@${version} (${severity}/${action}): ${reason}`,
      metadata: { sha256, revocations_sequence: revPub.sequence, index_sequence: idxPub.sequence },
    });
    return { revocation: entry, revocations_sequence: revPub.sequence, index_sequence: idxPub.sequence };
  }

  async suspendRepo(auth: AuthContext, repoId: string, suspended: boolean, reason: string) {
    const updated = await this.repo.setLinkedRepoSuspended(repoId, suspended, reason || null);
    if (!updated) throw new HttpError(404, 'not_found', 'Linked repository not found');
    const [revPub, idxPub] = await Promise.all([
      this.publisher.rebuildAndPublishRevocations(),
      this.publisher.rebuildAndPublishIndex(),
    ]);
    await this.repo.appendAuditLog({
      actor_handle: auth.contributor.handle,
      action: suspended ? 'repo.suspended' : 'repo.reinstated',
      target_type: 'linked_repo',
      target_id: repoId,
      summary: `${suspended ? 'Suspended' : 'Reinstated'} ${updated.repo_full_name}${reason ? `: ${reason}` : ''}`,
      metadata: { revocations_sequence: revPub.sequence, index_sequence: idxPub.sequence },
    });
    return { repo: updated, revocations_sequence: revPub.sequence, index_sequence: idxPub.sequence };
  }
}
