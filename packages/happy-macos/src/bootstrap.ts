// Happy Mac bootstrap hooks. Platform adapters are wired through Metro aliases
// and platform-specific modules so the shared happy-app sources stay unchanged.

// Expo's async-require split-bundle loader downloads a lazy module and then
// calls its own HMRClient.registerBundle, but the native macOS host never runs
// Expo's HMRClient.setup() the way iOS/Android does. Without this, every
// dynamic `import()` (for example LAN discovery's lazy `expo-zeroconf` load)
// fails with "Expected HMRClient.setup() call at startup" and retries on each
// scan. Initialize Expo's client from the dev server URL the bundle came from;
// setup is wrapped to stay idempotent if another caller initializes it later.
if (__DEV__) {
    try {
        const getDevServer = require('react-native/Libraries/Core/Devtools/getDevServer').default as () => {
            url: string;
            fullBundleUrl?: string | null;
            bundleLoadedFromServer: boolean;
        };
        const HMRClient = require('expo/src/async-require/hmr').default as {
            setup: (...args: unknown[]) => void;
        };
        const server = getDevServer();
        if (server.bundleLoadedFromServer && server.fullBundleUrl) {
            const originalSetup = HMRClient.setup.bind(HMRClient);
            let initialized = false;
            HMRClient.setup = (...args: unknown[]) => {
                if (initialized) return;
                initialized = true;
                originalSetup(...args);
            };
            const bundleUrl = new URL(server.fullBundleUrl);
            HMRClient.setup(
                'macos',
                bundleUrl.pathname.replace(/^\//, ''),
                bundleUrl.hostname,
                bundleUrl.port || (bundleUrl.protocol === 'https:' ? '443' : '80'),
                true,
                bundleUrl.protocol.replace(':', ''),
            );
        }
    } catch {
        /* A failed HMR setup must not stop the app from starting. */
    }
}

export {};
