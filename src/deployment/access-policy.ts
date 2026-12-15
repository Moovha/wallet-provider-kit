import { appendAudit } from '../onboarding/records.js';
import type { AccessGrant, ProviderState } from '../onboarding/types.js';

/** Policy changes deny stale consent without turning it into an owner withdrawal. */
export function recordAccessPolicyChanges(
  state: ProviderState,
  policyRevision: string,
  actionRevision: (grant: AccessGrant) => string | undefined,
  now = Date.now(),
) {
  for (const grant of Object.values(state.grants)) {
    if (grant.state !== 'active') continue;
    let expected: string | undefined;
    let reason: string | undefined;
    if (grant.revision !== policyRevision) reason = 'access_policy_changed';
    else if (
      grant.permissions.some((permission) =>
        ['contracts:request', 'orders:authorize'].includes(permission),
      )
    ) {
      try {
        expected = actionRevision(grant);
        if (grant.actionPolicyRevision !== expected)
          reason = 'action_policy_changed';
      } catch {
        reason = 'policy_unavailable';
      }
    }
    if (!reason) continue;
    appendAudit(state, {
      at: now,
      event: 'access_policy_changed',
      resource: grant.id,
      revision: policyRevision,
      reason,
      previous_revision: grant.actionPolicyRevision ?? grant.revision,
      ...(expected ? { next_revision: expected } : {}),
    });
  }
}
