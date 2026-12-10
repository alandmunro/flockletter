import type { Sql } from '../db.js';
import type { WorkspaceAccess, Usage, PlanId } from '../../shared/rehearsal.js';
import { plans } from '../../shared/contracts.js';
import { requireCondition } from '../errors.js';

// Read-only fallback. An operator decision (including revocation) or an existing
// billing agreement takes precedence. Unfinished card setup is not an agreement.
export async function hasPersonalAccess(sql: Sql) {
  if (!sql.isPersonalWorkspace) return false;
  const candidate = await sql.query(`SELECT FROM workspaces
    WHERE NOT EXISTS (SELECT FROM workspace_access_events)
      AND NOT EXISTS (SELECT FROM customer_subscriptions)
      AND NOT EXISTS (SELECT FROM customer_trial_setups WHERE approved_at IS NOT NULL)
      AND NOT EXISTS (SELECT FROM customer_billing_intents WHERE result->>'checkoutExpired' IS DISTINCT FROM 'true')
      AND NOT EXISTS (SELECT FROM sandbox_checkouts)`);
  return candidate.rowCount === 1 && sql.isPersonalWorkspace();
}

export async function workspaceAccess(sql: Sql): Promise<WorkspaceAccess> {
  const row = (
    await sql.query<{ plan: PlanId | null; revision: number; recorded_at: Date }>(
      'SELECT plan,revision,recorded_at FROM workspace_access_events ORDER BY revision DESC LIMIT 1',
    )
  ).rows[0];
  if (!row && await hasPersonalAccess(sql))
    return { status: 'complimentary', plan: 'pro', revision: -1, effectiveAt: null, personal: true };
  return {
    status: row?.plan ? 'complimentary' : 'preparation',
    plan: row?.plan ?? null,
    revision: row?.revision ?? 0,
    effectiveAt: row?.recorded_at.toISOString() ?? null,
  };
}

export async function practiceUsage(sql: Sql, period: string): Promise<Usage> {
  const row = (
    await sql.query<{
      campaigns: number;
      messages: number;
      reserved_campaigns: number;
      reserved_messages: number;
    }>(
      `
    SELECT coalesce(sum(slots) FILTER (WHERE settled),0)::int AS campaigns,
           coalesce(sum(messages) FILTER (WHERE settled),0)::int AS messages,
           coalesce(sum(slots) FILTER (WHERE NOT settled),0)::int AS reserved_campaigns,
           coalesce(sum(messages) FILTER (WHERE NOT settled),0)::int AS reserved_messages
    FROM rehearsal_reservations WHERE period=$1`,
      [period],
    )
  ).rows[0]!;
  return {
    period,
    campaigns: row.campaigns,
    messages: row.messages,
    reservedCampaigns: row.reserved_campaigns,
    reservedMessages: row.reserved_messages,
  };
}
export function utcPeriod(date: Date) {
  return date.toISOString().slice(0, 7) + '-01';
}

export async function reservePractice(
  sql: Sql,
  workspaceId: string,
  brand: string,
  id: string,
  period: string,
  messages: number,
  access: WorkspaceAccess,
  audience: 'test' | 'confirmed',
) {
  const plan = plans.find((item) => item.id === access.plan);
  requireCondition(
    audience === 'test' || plan,
    422,
    'access_required',
    'A complimentary plan is required to rehearse a brand audience.',
  );
  const used = await practiceUsage(sql, period);
  const slots = audience === 'confirmed' ? 1 : 0;
  requireCondition(
    access.personal || (used.messages + used.reservedMessages + messages <= (plan?.emails ?? 25) &&
      (!slots ||
        (plan &&
          used.campaigns + used.reservedCampaigns + slots <= plan.campaigns &&
          messages <= plan.recipients))),
    422,
    'practice_limit',
    'This rehearsal exceeds the available practice allowance for its scheduled month.',
  );
  await sql.query(
    'INSERT INTO rehearsal_reservations(workspace_id,brand_id,rehearsal_id,period,slots,messages) VALUES($1,$2,$3,$4,$5,$6)',
    [workspaceId, brand, id, period, slots, messages],
  );
}
