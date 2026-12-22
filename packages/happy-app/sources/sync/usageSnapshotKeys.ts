/**
 * Cursor quota fields that are snapshots of current billing-cycle state, not incremental counters.
 * Keeping them out of the pure usage projection lets the projection be imported without the
 * network/React Native graph.
 */
export const SNAPSHOT_KEYS = new Set([
    // new CLI key names (wip source)
    'plan_requests_used',
    'plan_requests_remaining',
    'plan_requests_limit',
    'on_demand_cents',
    'on_demand_limit',
    'on_demand_remaining',
    // legacy CLI key names (installed binary)
    'plan_used',
    'plan_limit',
    'on_demand_used_cents',
    'on_demand_limit_cents',
]);
