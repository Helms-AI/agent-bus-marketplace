/**
 * Cloudflare Workflow entrypoint for durable, retryable 9-step extension security scanning & publishing.
 */

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { MarketplaceEnv } from '../env';
import { FetchGitHubClient } from '../github/client';
import { defaultReleaseSource } from '../releases/github';
import {
  type ReleaseWorkflowParams,
  runReleaseSecurityWorkflow,
} from './release-security-runner';

export type { ReleaseWorkflowParams };

export class ReleaseSecurityWorkflow extends WorkflowEntrypoint<MarketplaceEnv, ReleaseWorkflowParams> {
  async run(event: WorkflowEvent<ReleaseWorkflowParams>, step: WorkflowStep): Promise<void> {
    const github = new FetchGitHubClient({
      oauthClientId: this.env.GITHUB_OAUTH_CLIENT_ID,
      oauthClientSecret: this.env.GITHUB_OAUTH_CLIENT_SECRET,
      appId: this.env.GITHUB_APP_ID,
      appPrivateKeyPem: this.env.GITHUB_APP_PRIVATE_KEY,
    });

    const releases = defaultReleaseSource(this.env, github, event.payload.installationId);
    await runReleaseSecurityWorkflow(this.env, releases, event.payload, {
      async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
        return step.do(
          name,
          {
            retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' },
            timeout: '2 minutes',
          },
          fn as () => Promise<never>,
        ) as Promise<T>;
      },
    });
  }
}
