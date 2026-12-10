import type { createClerkClient } from '@clerk/backend';
import type { Config } from './config.js';
import { digest } from './content.js';
import { AppError } from './errors.js';

// Exact primary addresses, hashed to keep the owner's email addresses out of public source.
const personalEmails = new Set([
  '732872cdb6f5633ac8121de9be82f7c9df6e7273ddbc73ec240b19409db209d4',
  '4a32367927f977a163ae6e37c0d195390be1ab4897a7a1f833215722102e20e0',
  '09cf4b18ee8463df7257d655e4004de4bcf07b46139dd41bb2035e5072dffaa7',
]);

type Clerk = ReturnType<typeof createClerkClient>;
export function personalWorkspace(config: Pick<Config, 'environment' | 'origin'>, clerk: {
  organizations: Pick<Clerk['organizations'], 'getOrganizationMembershipList'>;
  users: Pick<Clerk['users'], 'getUser'>;
}, allowed: ReadonlySet<string> = personalEmails) {
  const production = config.environment === 'production' && [
    'https://flockletter.frostyflamingosoftware.com', 'https://flockletter-production.onrender.com',
  ].includes(config.origin);
  const staging = config.environment === 'staging' && config.origin === 'https://flockletter-staging.onrender.com';
  if (!production && !staging) return;

  return async (workspace: string) => {
    try {
      // Billing is shared. Never extend personal access to an unrelated teammate.
      const { data, totalCount } = await clerk.organizations.getOrganizationMembershipList({
        organizationId: workspace, limit: allowed.size + 1,
      });
      if (totalCount !== data.length || totalCount > allowed.size ||
          new Set(data.map(member => member.publicUserData?.userId)).size !== totalCount ||
          !data.some(member => member.role === 'org:admin')) return false;
      const checks = await Promise.all(data.map(async member => {
        const id = member.publicUserData?.userId;
        if (!id || member.organization.id !== workspace) return false;
        const user = await clerk.users.getUser(id);
        const primary = user.primaryEmailAddress;
        return user.id === id && !user.banned && !user.locked && !user.deprovisioned &&
          primary?.verification?.status === 'verified' &&
          allowed.has(digest('flockletter:personal:' + primary.emailAddress.toLowerCase()));
      }));
      return checks.every(Boolean);
    } catch {
      throw new AppError(503, 'membership_unavailable', 'Workspace access could not be verified. Retry shortly.');
    }
  };
}
