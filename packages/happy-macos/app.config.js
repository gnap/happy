const variant = process.env.APP_ENV || 'development';

const bundleId = {
    development: 'com.slopus.happy.mac.dev',
    preview: 'com.slopus.happy.mac.preview',
    production: 'com.slopus.happy.mac',
}[variant] || 'com.slopus.happy.mac.dev';

const displayName = variant === 'production' ? 'Happy' : 'Happy Mac';

module.exports = {
    expo: {
        name: displayName,
        slug: 'happy-macos',
        scheme: 'happy',
        version: '1.6.2',
        newArchEnabled: true,
        userInterfaceStyle: 'automatic',
        ios: {
            bundleIdentifier: bundleId,
        },
        extra: {
            router: {
                root: './app',
            },
            enableSessionProtocolSend: variant !== 'production',
            app: {
                postHogKey: process.env.EXPO_PUBLIC_POSTHOG_API_KEY,
                revenueCatAppleKey: process.env.EXPO_PUBLIC_REVENUE_CAT_APPLE,
                revenueCatGoogleKey: process.env.EXPO_PUBLIC_REVENUE_CAT_GOOGLE,
                revenueCatStripeKey: process.env.EXPO_PUBLIC_REVENUE_CAT_STRIPE,
                githubOAuthClientId: process.env.EXPO_PUBLIC_GITHUB_OAUTH_CLIENT_ID || 'Ov23li30WA2TO7gPzF21',
            },
        },
    },
};
