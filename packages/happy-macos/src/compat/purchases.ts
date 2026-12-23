export const LOG_LEVEL = {
    VERBOSE: 'VERBOSE',
    DEBUG: 'DEBUG',
    INFO: 'INFO',
    WARN: 'WARN',
    ERROR: 'ERROR',
} as const;

const unavailable = {
    configure: (_config: unknown) => {},
    getCustomerInfo: async () => {
        throw new Error('RevenueCat is not available in the macOS target yet');
    },
    getOfferings: async () => {
        throw new Error('RevenueCat is not available in the macOS target yet');
    },
    getProducts: async () => [],
    purchaseStoreProduct: async () => {
        throw new Error('RevenueCat is not available in the macOS target yet');
    },
    syncPurchases: async () => {},
    setLogLevel: (_level: unknown) => {},
};

export default unavailable;
