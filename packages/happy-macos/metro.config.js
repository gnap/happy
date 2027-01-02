const path = require('path');
const { getDefaultConfig } = require('@expo/metro-config');
const { mergeConfig } = require('@expo/metro/metro-config');

const projectRoot = __dirname;
const happyAppRoot = path.resolve(projectRoot, '..', 'happy-app');
const happyAppSources = path.join(happyAppRoot, 'sources');
const happyWireRoot = path.resolve(projectRoot, '..', 'happy-wire');
const projectPackage = path.join(projectRoot, 'package.json');
const projectNodeModules = path.join(projectRoot, 'node_modules');

// Expo's Metro config supplies the expo-router require.context transform and
// resolves the shared happy-app sources through the project-local dependencies.
const expoConfig = getDefaultConfig(projectRoot, { isCSSEnabled: true });

// Platform adapters that replace iOS/Expo-native modules that cannot build or
// run on macOS. Paths are relative to this package root.
const compatAliases = {
    'expo-clipboard': './src/compat/expoClipboard.ts',
    'expo-secure-store': './src/compat/expoSecureStore.ts',
    'expo-notifications': './src/compat/expoNotifications.ts',
    'expo-audio': './src/compat/expoAudio.ts',
    'expo-image': './src/compat/expoImage.tsx',
    '@shopify/react-native-skia': './src/compat/skia.tsx',
    '@elevenlabs/react-native': './src/compat/elevenLabsNative.tsx',
    'mermaid': './src/compat/mermaid.ts',
    'expo-glass-effect': './src/compat/expoGlassEffect.ts',
    'expo-blur': './src/compat/expoBlur.tsx',
    'expo-haptics': './src/compat/expoHaptics.ts',
    'expo-status-bar': './src/compat/expoStatusBar.tsx',
    '@react-native-masked-view/masked-view': './src/compat/maskedView.tsx',
    'expo-system-ui': './src/compat/expoSystemUi.ts',
    'expo-splash-screen': './src/compat/expoSplashScreen.ts',
    'expo-network': './src/compat/expoNetwork.ts',
    'expo-localization': './src/compat/expoLocalization.ts',
    'expo-application': './src/compat/expoApplication.ts',
    'expo-camera': './src/compat/expoCamera.tsx',
    'expo-image-picker': './src/compat/expoImagePicker.ts',
    'expo-document-picker': './src/compat/expoDocumentPicker.ts',
    'expo-sharing': './src/compat/expoSharing.ts',
    'expo-store-review': './src/compat/expoStoreReview.ts',
    'expo-zeroconf': './src/compat/expoZeroconf.ts',
    'expo-ios-background-task': './src/compat/expoIosBackgroundTask.ts',
    'react-native-keyboard-controller': './src/compat/keyboardController.tsx',
    'react-native-quick-base64': './src/compat/quickBase64.ts',
    'react-native-device-info': './src/compat/deviceInfo.ts',
    'react-native-typography': './src/compat/typography.ts',
    'react-native-view-shot': './src/compat/viewShot.ts',
    'react-native-purchases': './src/compat/purchases.ts',
    'react-native-purchases-ui': './src/compat/purchasesUi.tsx',
    'react-native-screen-transitions': './src/compat/screenTransitions.tsx',
    'react-native-screens': './src/compat/screens.tsx',
};

const sharedOriginPrefixes = [happyAppSources + path.sep, path.join(projectRoot, 'app') + path.sep];

function isSharedSource(origin) {
    return Boolean(origin) && sharedOriginPrefixes.some(prefix => origin.startsWith(prefix));
}

const config = mergeConfig(expoConfig, {
    watchFolders: [happyAppSources, happyWireRoot],
    resolver: {
        platforms: ['macos'],
        unstable_enableSymlinks: true,
        nodeModulesPaths: [projectNodeModules],
        assetExts: [...expoConfig.resolver.assetExts, 'wasm'],
        resolveRequest(context, name, platform) {
            if (name === '@/utils/platform') {
                return context.resolveRequest(
                    {
                        ...context,
                        originModulePath: projectPackage,
                        nodeModulesPaths: [projectNodeModules],
                    },
                    path.join(projectRoot, 'src/compat/platform.ts'),
                    platform,
                );
            }

            if (platform === 'macos' && name === '@/sync/codexLogin') {
                return context.resolveRequest(
                    {
                        ...context,
                        originModulePath: projectPackage,
                        nodeModulesPaths: [projectNodeModules],
                    },
                    path.join(projectRoot, 'src/compat/codexLogin.ts'),
                    platform,
                );
            }

            if (platform === 'macos' && name === '@/sync/agyLogin') {
                return context.resolveRequest(
                    {
                        ...context,
                        originModulePath: projectPackage,
                        nodeModulesPaths: [projectNodeModules],
                    },
                    path.join(projectRoot, 'src/compat/agyLogin.ts'),
                    platform,
                );
            }

            if (platform === 'macos' && name === '@/sync/grokLogin') {
                return context.resolveRequest(
                    {
                        ...context,
                        originModulePath: projectPackage,
                        nodeModulesPaths: [projectNodeModules],
                    },
                    path.join(projectRoot, 'src/compat/grokLogin.ts'),
                    platform,
                );
            }

            if (name.startsWith('@/')) {
                return context.resolveRequest(
                    {
                        ...context,
                        originModulePath: path.join(happyAppSources, '__happy_alias__.ts'),
                        nodeModulesPaths: [projectNodeModules],
                    },
                    './' + name.slice(2),
                    platform,
                );
            }

            if (platform === 'macos' && Object.prototype.hasOwnProperty.call(compatAliases, name)) {
                return context.resolveRequest(
                    {
                        ...context,
                        originModulePath: projectPackage,
                        nodeModulesPaths: [projectNodeModules],
                    },
                    path.join(projectRoot, compatAliases[name]),
                    platform,
                );
            }

            if (name === 'react-native' || name.startsWith('react-native/')) {
                name = 'react-native-macos' + name.slice('react-native'.length);
            }

            const isBare = !name.startsWith('.') && !path.isAbsolute(name);
            const sharedOrigin = isBare && isSharedSource(context.originModulePath);
            const nextContext = sharedOrigin
                ? {
                    ...context,
                    originModulePath: projectPackage,
                    nodeModulesPaths: [projectNodeModules],
                }
                : {
                    ...context,
                    nodeModulesPaths: [projectNodeModules],
                };

            return context.resolveRequest(nextContext, name, platform);
        },
    },
});

// Assets live in the shared happy-app sources outside this package root. Metro's
// default asset URL contains a literal `/assets/../` segment which HTTP clients
// normalize away; encode the traversal into the path segment instead.
config.transformer.assetPlugins = [
    ...(config.transformer.assetPlugins ?? []),
    path.join(projectRoot, 'scripts/asset-url-plugin.js'),
];

// Asset URLs for shared sources outside the project root can arrive with
// percent-encoded slashes that native URL handling encodes a second time.
// Normalize them into Metro's `unstable_path` form so /assets can read them.
const previousRewriteRequestUrl = config.server.rewriteRequestUrl;
function safeDecodeAssetSegment(value) {
    let current = value;
    for (let i = 0; i < 4; i += 1) {
        try {
            const next = decodeURIComponent(current);
            if (next === current) break;
            current = next;
        } catch {
            break;
        }
    }
    return current;
}
config.server.rewriteRequestUrl = (url) => {
    try {
        const absolute = url.startsWith('/');
        const parsed = new URL(url, 'http://localhost');
        if (parsed.pathname.startsWith('/assets/')) {
            const rawRelative = parsed.pathname.slice('/assets/'.length);
            const decodedRelative = rawRelative
                .split('/')
                .map(safeDecodeAssetSegment)
                .join('/');
            let externalRelative = null;
            if (decodedRelative.startsWith('_external/')) {
                // Release-safe path assigned by scripts/asset-url-plugin.js.
                externalRelative = '../' + decodedRelative.slice('_external/'.length);
            } else if (decodedRelative.startsWith('..') || decodedRelative.includes('/../')) {
                externalRelative = decodedRelative;
            }
            if (externalRelative) {
                const params = new URLSearchParams(parsed.search);
                params.set('unstable_path', externalRelative);
                const rewritten = `/assets/?${params.toString()}`;
                return absolute ? rewritten : parsed.origin + rewritten;
            }
        }
    } catch {
        // fall through
    }
    return typeof previousRewriteRequestUrl === 'function' ? previousRewriteRequestUrl(url) : url;
};

config.transformer.getTransformOptions = async () => ({
    transform: {
        experimentalImportSupport: false,
        inlineRequires: true,
    },
});

module.exports = config;
