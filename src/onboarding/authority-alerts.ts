import type { ProviderState } from './types.js';

/** Emit committed authority changes without account, application or grant identifiers. */
export function reportAuthorityChanges(events: ProviderState['audit']) {
  const counts: Record<string, number> = {};
  for (const event of events) {
    if (
      !['access_policy_changed', 'grant_authority_revoked'].includes(
        event.event,
      )
    )
      continue;
    const reason =
      event.reason && /^[a-z_]{1,64}$/.test(event.reason)
        ? event.reason
        : 'authorization_changed';
    const key = event.event + ':' + reason;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  if (!Object.keys(counts).length) return;
  try {
    process.stderr.write(
      JSON.stringify({
        level: 'warn',
        event: 'provider_authority_changed',
        changes: counts,
      }) + '\n',
    );
  } catch {
    // A logging transport cannot roll back authority already committed to storage.
  }
}
