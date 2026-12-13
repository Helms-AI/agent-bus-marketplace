// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MARKETPLACE_CATEGORIES, type IndexExtensionEntry } from '../../shared/contracts';
import { App } from '../../web/src/App';

const SAMPLE_EXT: IndexExtensionEntry = {
  slug: 'discord-bridge',
  name: 'discord-bridge',
  display_name: 'Discord Bridge',
  summary: 'Bidirectional NATS JetStream bridge for Discord channels.',
  category: 'messaging-bridges',
  tags: ['discord', 'chat'],
  trust_tier: 'official',
  featured: true,
  author: {
    handle: 'ryanhelms',
    display_name: 'Ryan Helms',
    avatar_url: '',
    profile_url: 'https://agent-bus.helms.ai/marketplace/contributors/ryanhelms',
  },
  repository: 'ryanhelms/agent-bus-ext-discord',
  homepage: 'https://github.com/ryanhelms/agent-bus-ext-discord',
  license: 'MIT',
  default_mode: 'bridge',
  runtime: { kind: 'subprocess', command: 'node', min_version: '22.18.0', ipc: 'stdio' },
  capabilities: { replicate: true, ingest: true, rooms: true, tap: false, ui_enhance: false },
  latest_version: '1.2.0',
  installs_30d: 420,
  installs_total: 1200,
  marketplace_url: 'https://agent-bus.helms.ai/marketplace/extensions/discord-bridge',
  versions: [
    {
      version: '1.2.0',
      release_tag: 'v1.2.0',
      published_at: '2026-12-11T05:00:00Z',
      artifact_url: 'https://agent-bus.helms.ai/marketplace/artifacts/abc/discord-bridge-v1.2.0.tar.gz',
      fallback_url: 'https://github.com/ryanhelms/agent-bus-ext-discord/releases/download/v1.2.0/discord-bridge-v1.2.0.tar.gz',
      manifest_url: 'https://agent-bus.helms.ai/marketplace/artifacts/abc/extension.json',
      sha256: 'a'.repeat(64),
      entrypoint_sha256: 'b'.repeat(64),
      size_bytes: 20480,
      capabilities_hash: 'c'.repeat(64),
      security_status: 'passed',
      security_report_url: 'https://agent-bus.helms.ai/marketplace/extensions/discord-bridge/releases/1.2.0',
    },
  ],
};

describe('Marketplace Atomic Design UI', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.pushState(null, '', '/marketplace');
  });

  it('renders categorized catalog and navigates to extension details with CLI/MCP/Auto-Update install tabs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/meta')) {
          return new Response(
            JSON.stringify({
              version: '1.0.0',
              key_id: 'abm-ed25519-2026-91528cddc0b3',
              public_key_pem: 'PEM',
              index_url: 'https://agent-bus.helms.ai/marketplace/index.json',
              index_sig_url: 'https://agent-bus.helms.ai/marketplace/index.json.sig',
              revocations_url: 'https://agent-bus.helms.ai/marketplace/revocations.json',
              revocations_sig_url: 'https://agent-bus.helms.ai/marketplace/revocations.json.sig',
              index_sequence: 5,
              revocations_sequence: 1,
              extension_count: 1,
              contributor_count: 1,
              turnstile_site_key: null,
              github_app_slug: 'agent-bus-marketplace',
              oauth_configured: true,
            }),
            { status: 200 },
          );
        }
        if (url.includes('/api/auth/me')) {
          return new Response(
            JSON.stringify({ authenticated: false, contributor: null, csrf_token: null }),
            { status: 200 },
          );
        }
        if (url.includes('/api/catalog')) {
          return new Response(
            JSON.stringify({ categories: MARKETPLACE_CATEGORIES, extensions: [SAMPLE_EXT], total: 1 }),
            { status: 200 },
          );
        }
        if (url.includes('/api/extensions/discord-bridge')) {
          return new Response(
            JSON.stringify({
              extension: SAMPLE_EXT,
              readme_markdown: '# Discord Bridge\n\nStream NATS JetStream rooms to Discord.',
              changelog_markdown: '## v1.2.0\n\nAdded thread mapping.',
              env_vars: ['DISCORD_BOT_TOKEN'],
              default_filters: { rooms: ['work-*'] },
              supervision: { restart_policy: 'transient', network: 'default' },
              latest_security_run: null,
              revocations: [],
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 404 });
      }),
    );

    render(<App />);

    await waitFor(() => {
      expect(screen.getAllByText('Discord Bridge').length).toBeGreaterThan(0);
    });
    expect(screen.getByText('Messaging Bridges')).toBeInTheDocument();
    const repository = 'https://github.com/Helms-AI/agent-bus-marketplace';
    expect(screen.getByRole('link', { name: 'Marketplace Repo' })).toHaveAttribute('href', repository);
    expect(screen.getByRole('link', { name: 'GitHub' })).toHaveAttribute('href', repository);
    const header = within(screen.getByRole('navigation', { name: 'Primary' }));
    const openSource = header.getByRole('link', { name: 'Open Source' });
    expect(openSource).toHaveAttribute('href', 'https://helms.ai/open-source/#agent-bus');
    expect(openSource).not.toHaveAttribute('target');

    fireEvent.click(screen.getAllByText('Discord Bridge')[0]!);

    await waitFor(() => {
      expect(screen.getByText(/agent-bus extension install discord-bridge$/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Auto-Update' }));
    expect(screen.getByText(/agent-bus extension auto-update discord-bridge minor/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'MCP' }));
    expect(screen.getByText(/extension_install/)).toBeInTheDocument();
  });
});
