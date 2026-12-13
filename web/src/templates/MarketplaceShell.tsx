import type { ReactElement, ReactNode } from 'react';
import { Avatar, Button, SiteFooter, SiteHeader, type SiteNavLink } from '@helms-ai/ui';
import type { ContributorProfile, MarketplaceMetaResponse } from '../../../shared/contracts';
import { initialsFor } from '../atoms/MarketplaceBadges';
import type { MarketplaceRoute } from '../router/useMarketplaceRoute';

interface MarketplaceShellProps {
  route: MarketplaceRoute;
  meta: MarketplaceMetaResponse | null;
  contributor: ContributorProfile | null;
  onNavigate: (href: string) => void;
  onLogout: () => void;
  children: ReactNode;
}

export function MarketplaceShell({
  route,
  meta,
  contributor,
  onNavigate,
  onLogout,
  children,
}: MarketplaceShellProps): ReactElement {
  const navLinks: SiteNavLink[] = [
    { label: 'Agent Bus', href: 'https://agent-bus.helms.ai/', external: true },
    { label: 'Docs', href: 'https://agent-bus.helms.ai/docs', external: true },
    { label: 'Catalog', href: '/marketplace', active: route.kind === 'catalog' || route.kind === 'extension' },
    { label: 'Contributor Portal', href: '/marketplace/dashboard', active: route.kind === 'dashboard' },
    ...(contributor?.is_admin
      ? [{ label: 'Admin', href: '/marketplace/admin', active: route.kind === 'admin' }]
      : []),
    { label: 'Open Source', href: 'https://helms.ai/open-source/#agent-bus', reload: true },
  ];

  const extraActions = contributor ? (
    <div className="abm-row">
      <button
        type="button"
        onClick={() => onNavigate(`/marketplace/contributors/${encodeURIComponent(contributor.handle)}`)}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          background: 'transparent',
          border: 'none',
          color: 'var(--text-100)',
          cursor: 'pointer',
          font: 'inherit',
        }}
      >
        <Avatar
          initials={initialsFor(contributor.display_name || contributor.handle)}
          src={contributor.avatar_url || undefined}
          size="sm"
          ring="none"
        />
        <span>@{contributor.handle}</span>
      </button>
      <Button size="sm" variant="secondary" onClick={onLogout}>
        Sign out
      </Button>
    </div>
  ) : (
    <Button size="sm" variant="primary" onClick={() => onNavigate('/marketplace/dashboard')}>
      Become a Contributor
    </Button>
  );

  return (
    <div className="abm-shell">
      <SiteHeader
        brandName="Agent Bus Marketplace"
        brandHref="/marketplace"
        versionTag={meta ? `seq #${meta.index_sequence}` : 'signed index'}
        versionTitle={meta ? `Ed25519 Key ID: ${meta.key_id}` : 'Ed25519-signed extension index'}
        navLinks={navLinks}
        onNavigate={onNavigate}
        repositoryUrl="https://github.com/Helms-AI/agent-bus-marketplace"
        repositoryLabel="GitHub"
        extraActions={extraActions}
      />
      <main className="abm-main">{children}</main>
      <SiteFooter
        statusLabel="Signed Extension Index"
        stateLabel={meta ? `Ed25519 verified · ${meta.extension_count} extensions` : 'Active'}
        stateTone="ok"
        statusItems={[
          { id: 'key', label: 'Key', value: meta?.key_id ?? 'abm-ed25519-2026-91528cddc0b3' },
          { id: 'idx-seq', label: 'Index Seq', value: String(meta?.index_sequence ?? 0) },
          { id: 'rev-seq', label: 'Revocations Seq', value: String(meta?.revocations_sequence ?? 0) },
        ]}
        links={[
          { label: 'index.json', href: '/marketplace/index.json', external: true },
          { label: 'index.json.sig', href: '/marketplace/index.json.sig', external: true },
          { label: 'revocations.json', href: '/marketplace/revocations.json', external: true },
          { label: 'Agent Bus Docs', href: 'https://agent-bus.helms.ai/docs', external: true },
          { label: 'Marketplace Repo', href: 'https://github.com/Helms-AI/agent-bus-marketplace', external: true },
        ]}
        onNavigate={onNavigate}
      />
    </div>
  );
}
