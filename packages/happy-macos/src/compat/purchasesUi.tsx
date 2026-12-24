export const PAYWALL_RESULT = {
    NOT_PRESENTED: 'NOT_PRESENTED',
    ERROR: 'ERROR',
    CANCELLED: 'CANCELLED',
    PURCHASED: 'PURCHASED',
    RESTORED: 'RESTORED',
} as const;

const RevenueCatUI = {
    presentPaywall: async (_options?: unknown) => PAYWALL_RESULT.NOT_PRESENTED,
    presentPaywallIfNeeded: async (_options?: unknown) => PAYWALL_RESULT.NOT_PRESENTED,
};

export default RevenueCatUI;
