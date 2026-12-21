const variant = process.env.APP_ENV || 'development';
const name = {
    development: "Happy (dev)",
    "dev-testflight": "Happy (dev)",
    preview: "Happy (preview)",
    production: "Happy"
}[variant];
const bundleId = {
    development: "com.slopus.happy.dev.personal",
    "dev-testflight": "com.slopus.happy.dev.testflight",
    preview: "com.slopus.happy.preview.testflight",
    production: "com.ex3ndr.happy"
}[variant];

export default {
    expo: {
        name,
        slug: "happy-enhanced",
        version: "1.6.2",
        runtimeVersion: "20",
        orientation: "default",
        icon: "./sources/assets/images/icon.png",
        scheme: "happy",
        userInterfaceStyle: "automatic",
        newArchEnabled: true,
        notification: {
            icon: "./sources/assets/images/icon-notification.png",
            iosDisplayInForeground: true
        },
        ios: {
            supportsTablet: true,
            bundleIdentifier: bundleId,
            // Build number (CFBundleVersion). Prebuild writes this literally; for
            // direct xcodebuild runs the script passes CURRENT_PROJECT_VERSION instead.
            buildNumber: process.env.IOS_BUILD_NUMBER || '3',
            config: {
                usesNonExemptEncryption: false
            },
            infoPlist: {
                NSMicrophoneUsageDescription: "Allow $(PRODUCT_NAME) to access your microphone for voice conversations with AI.",
                NSLocalNetworkUsageDescription: "Allow $(PRODUCT_NAME) to find and connect to local devices on your network.",
                // _happy._tcp is the service the CLI daemon advertises (see docs/p2p-roadmap.md §10).
                NSBonjourServices: ["_http._tcp", "_https._tcp", "_happy._tcp"],
                // The LAN API is deliberately plain HTTP; ATS blocks cleartext to a LAN address
                // unless local networking is exempted. Declared explicitly rather than relying on
                // the generated default, which is not part of this config.
                NSAppTransportSecurity: {
                    NSAllowsArbitraryLoads: false,
                    NSAllowsLocalNetworking: true
                }
            },
            associatedDomains: variant === 'production' ? ["applinks:app.happy.engineering"] : []
        },
        android: {
            adaptiveIcon: {
                foregroundImage: "./sources/assets/images/icon-adaptive.png",
                monochromeImage: "./sources/assets/images/icon-monochrome.png",
                backgroundColor: "#18171C"
            },
            permissions: [
                "android.permission.RECORD_AUDIO",
                "android.permission.MODIFY_AUDIO_SETTINGS",
                "android.permission.ACCESS_NETWORK_STATE",
                "android.permission.POST_NOTIFICATIONS",
            ],
            blockedPermissions: [
                "android.permission.ACTIVITY_RECOGNITION"
            ],
            edgeToEdgeEnabled: true,
            package: bundleId,
            googleServicesFile: "./google-services.json",
            intentFilters: variant === 'production' ? [
                {
                    "action": "VIEW",
                    "autoVerify": true,
                    "data": [
                        {
                            "scheme": "https",
                            "host": "app.happy.engineering",
                            "pathPrefix": "/"
                        }
                    ],
                    "category": ["BROWSABLE", "DEFAULT"]
                }
            ] : []
        },
        web: {
            bundler: "metro",
            output: "single",
            favicon: "./sources/assets/images/favicon.png"
        },
        plugins: [
            require("./plugins/withEinkCompatibility.js"),
            require("./plugins/withPersonalTeamEntitlements.js"),
            require("./plugins/withSceneLifecycle.js"),
            [
                "expo-router",
                {
                    root: "./sources/app"
                }
            ],
            "expo-asset",
            "expo-localization",
            "expo-mail-composer",
            "expo-secure-store",
            "expo-web-browser",
            "react-native-enriched-markdown",
            "react-native-vision-camera",
            "@more-tech/react-native-libsodium",
            [
                // The plugin only prepends a leading underscore, so the protocol suffix has to be
                // spelled out here — passing "happy" would yield "_happy" and NSBonjourServices
                // entries must be of the form _type._tcp for the browse to match.
                "expo-zeroconf",
                {
                    serviceTypes: ["_happy._tcp"]
                }
            ],
            "react-native-audio-api",
            "@livekit/react-native-expo-plugin",
            "@config-plugins/react-native-webrtc",
            [
                "expo-audio",
                {
                    microphonePermission: "Allow $(PRODUCT_NAME) to access your microphone for voice conversations."
                }
            ],
            [
                "expo-location",
                {
                    locationAlwaysAndWhenInUsePermission: "Allow $(PRODUCT_NAME) to improve AI quality by using your location.",
                    locationAlwaysPermission: "Allow $(PRODUCT_NAME) to improve AI quality by using your location.",
                    locationWhenInUsePermission: "Allow $(PRODUCT_NAME) to improve AI quality by using your location."
                }
            ],
            [
                "expo-calendar",
                {
                    "calendarPermission": "Allow $(PRODUCT_NAME) to access your calendar to improve AI quality."
                }
            ],
            [
                "expo-camera",
                {
                    cameraPermission: "Allow $(PRODUCT_NAME) to access your camera to scan QR codes and share photos with AI.",
                    microphonePermission: "Allow $(PRODUCT_NAME) to access your microphone for voice conversations.",
                    recordAudioAndroid: true
                }
            ],
            // Push notifications require paid Apple Developer account.
            // Personal team dev builds skip this plugin to avoid aps-environment entitlement.
            ...(variant === 'development' ? [] : [[
                "expo-notifications",
                {
                    "enableBackgroundRemoteNotifications": true
                }
            ]]),
            [
                'expo-splash-screen',
                {
                    ios: {
                        backgroundColor: "#F2F2F7",
                        dark: {
                            backgroundColor: "#1C1C1E",
                        }
                    },
                    android: {
                        image: "./sources/assets/images/splash-android-light.png",
                        backgroundColor: "#F5F5F5",
                        dark: {
                            image: "./sources/assets/images/splash-android-dark.png",
                            backgroundColor: "#1e1e1e",
                        }
                    }
                }
            ]
        ],
        updates: {
            url: "https://u.expo.dev/a8b38014-43de-48eb-9985-0b02a84b9c06",
            requestHeaders: {
                "expo-channel-name": "production"
            }
        },
        experiments: {
            typedRoutes: true
        },
        extra: {
            router: {
                root: "./sources/app"
            },
            // New App (dev/preview): only render session protocol; drop output/codex/cursor to avoid duplicate text/tools
            enableSessionProtocolSend: variant !== 'production',
            eas: {
                projectId: "a8b38014-43de-48eb-9985-0b02a84b9c06"
            },
            app: {
                postHogKey: process.env.EXPO_PUBLIC_POSTHOG_API_KEY,
                revenueCatAppleKey: process.env.EXPO_PUBLIC_REVENUE_CAT_APPLE,
                revenueCatGoogleKey: process.env.EXPO_PUBLIC_REVENUE_CAT_GOOGLE,
                revenueCatStripeKey: process.env.EXPO_PUBLIC_REVENUE_CAT_STRIPE,
                githubOAuthClientId: process.env.EXPO_PUBLIC_GITHUB_OAUTH_CLIENT_ID || 'Ov23li30WA2TO7gPzF21'
            }
        },
        owner: "gnapans-team"
    }
};