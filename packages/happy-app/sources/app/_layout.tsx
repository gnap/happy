import 'react-native-quick-base64';
import '../theme.css';

// Inject only @font-face declarations for KaTeX fonts (no layout rules).
// Full KATEX_CSS would break MathML layout when EnrichedMarkdownText renders with it.
(function injectFonts() {
    if (typeof document === 'undefined') return;
    const CDN = 'https://cdn.jsdelivr.net/npm/katex@0.17.0/dist/fonts/';
    const families = [
        'KaTeX_AMS', 'KaTeX_Caligraphic', 'KaTeX_Fraktur', 'KaTeX_Main',
        'KaTeX_Math', 'KaTeX_SansSerif', 'KaTeX_Script',
        'KaTeX_Size1', 'KaTeX_Size2', 'KaTeX_Size3', 'KaTeX_Size4', 'KaTeX_Typewriter',
    ];
    const fontsCSS = families.map(f => {
        const name = f.replace(/_/g, '-');
        return `@font-face{font-family:${f};src:url(${CDN}${name}-Regular.woff2) format("woff2"),url(${CDN}${name}-Regular.woff) format("woff"),url(${CDN}${name}-Regular.ttf) format("truetype")}`;
    }).join('');
    const s = document.createElement('style');
    s.id = 'katex-fonts-css';
    s.textContent = fontsCSS;
    document.head.appendChild(s);
})();

// Polyfill for WebKit2GTK (Linux/Tauri): screen.orientation is not implemented.
if (typeof screen !== 'undefined' && !screen.orientation) {
  Object.defineProperty(screen, 'orientation', {
    value: {
      type: 'portrait-primary' as OrientationType,
      angle: 0,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      onchange: null,
      lock: () => Promise.resolve(),
      unlock: () => {},
    },
    writable: true,
    configurable: true,
  });
}

import * as React from 'react';
import * as SplashScreen from 'expo-splash-screen';
import * as Fonts from 'expo-font';
import * as Notifications from 'expo-notifications';
import { AuthCredentials, TokenStorage } from '@/auth/tokenStorage';
import { AuthProvider } from '@/auth/AuthContext';
import { DarkTheme, DefaultTheme, ThemeProvider } from '@react-navigation/native';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { initialWindowMetrics, SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SidebarNavigator } from '@/components/SidebarNavigator';
import { SidebarProvider } from '@/components/SidebarContext';
import sodium from '@/encryption/libsodium.lib';
import { View, Platform } from 'react-native';
import { ModalProvider } from '@/modal';
import { PostHogProvider } from 'posthog-react-native';
import { tracking } from '@/track/tracking';
import { syncRestore } from '@/sync/sync';
import { log } from '@/log';
import { useTrackScreens } from '@/track/useTrackScreens';
import { RealtimeProvider } from '@/realtime/RealtimeProvider';
import { FaviconPermissionIndicator } from '@/components/web/FaviconPermissionIndicator';
import { CommandPaletteProvider } from '@/components/CommandPalette/CommandPaletteProvider';
import { StatusBarProvider } from '@/components/StatusBarProvider';
// import * as SystemUI from 'expo-system-ui';
import { monkeyPatchConsoleForRemoteLoggingForFasterAiAutoDebuggingOnlyInLocalBuilds } from '@/utils/remoteLogger';
import { useUnistyles } from 'react-native-unistyles';
import { AsyncLock } from '@/utils/lock';

// Configure notification handler for foreground notifications
Notifications.setNotificationHandler({
    handleNotification: async () => ({
        shouldShowAlert: true,
        shouldPlaySound: true,
        shouldSetBadge: true,
        shouldShowBanner: true,
        shouldShowList: true,
    }),
});

// Setup Android notification channel (required for Android 8.0+)
if (Platform.OS === 'android') {
    Notifications.setNotificationChannelAsync('default', {
        name: 'Default',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 250, 250, 250],
        lightColor: '#FF231F7C',
    });
}

export {
    // Catch any errors thrown by the Layout component.
    ErrorBoundary,
} from 'expo-router';

// Configure splash screen
SplashScreen.setOptions({
    fade: true,
    duration: 300,
})
SplashScreen.preventAutoHideAsync();

// Set window background color - now handled by Unistyles
// SystemUI.setBackgroundColorAsync('white');

// NEVER ENABLE REMOTE LOGGING IN PRODUCTION
// This is for local debugging with AI only
// So AI will have all the logs easily accessible in one file for analysis
if (!!process.env.PUBLIC_EXPO_DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING) {
    monkeyPatchConsoleForRemoteLoggingForFasterAiAutoDebuggingOnlyInLocalBuilds()
}

// Component to apply horizontal safe area padding
function HorizontalSafeAreaWrapper({ children }: { children: React.ReactNode }) {
    const insets = useSafeAreaInsets();
    return (
        <View style={{
            flex: 1,
            paddingLeft: insets.left,
            paddingRight: insets.right
        }}>
            {children}
        </View>
    );
}

let lock = new AsyncLock();
let loaded = false;
async function loadFonts() {
    await lock.inLock(async () => {
        if (loaded) {
            return;
        }
        loaded = true;
        // Check if running in Tauri
        const isTauri = Platform.OS === 'web' &&
            typeof window !== 'undefined' &&
            (window as any).__TAURI_INTERNALS__ !== undefined;

        if (!isTauri) {
            // Normal font loading for non-Tauri environments (native and regular web)
            await Fonts.loadAsync({
                // Keep existing font
                SpaceMono: require('@/assets/fonts/SpaceMono-Regular.ttf'),

                // IBM Plex Sans family
                'IBMPlexSans-Regular': require('@/assets/fonts/IBMPlexSans-Regular.ttf'),
                'IBMPlexSans-Italic': require('@/assets/fonts/IBMPlexSans-Italic.ttf'),
                'IBMPlexSans-SemiBold': require('@/assets/fonts/IBMPlexSans-SemiBold.ttf'),

                // IBM Plex Mono family  
                'IBMPlexMono-Regular': require('@/assets/fonts/IBMPlexMono-Regular.ttf'),
                'IBMPlexMono-Italic': require('@/assets/fonts/IBMPlexMono-Italic.ttf'),
                'IBMPlexMono-SemiBold': require('@/assets/fonts/IBMPlexMono-SemiBold.ttf'),

                // Bricolage Grotesque  
                'BricolageGrotesque-Bold': require('@/assets/fonts/BricolageGrotesque-Bold.ttf'),

                // Figtree: the desktop UI face
                'Figtree-Regular': require('@/assets/fonts/Figtree-Regular.ttf'),
                'Figtree-Italic': require('@/assets/fonts/Figtree-Italic.ttf'),
                'Figtree-Medium': require('@/assets/fonts/Figtree-Medium.ttf'),
                'Figtree-SemiBold': require('@/assets/fonts/Figtree-SemiBold.ttf'),
                'Figtree-Bold': require('@/assets/fonts/Figtree-Bold.ttf'),
                'Figtree-ExtraBold': require('@/assets/fonts/Figtree-ExtraBold.ttf'),
            });
        } else {
            // For Tauri, skip Font Face Observer as fonts are loaded via CSS
            console.log('Do not wait for fonts to load');
            (async () => {
                try {
                    await Fonts.loadAsync({
                        // Keep existing font
                        SpaceMono: require('@/assets/fonts/SpaceMono-Regular.ttf'),

                        // IBM Plex Sans family
                        'IBMPlexSans-Regular': require('@/assets/fonts/IBMPlexSans-Regular.ttf'),
                        'IBMPlexSans-Italic': require('@/assets/fonts/IBMPlexSans-Italic.ttf'),
                        'IBMPlexSans-SemiBold': require('@/assets/fonts/IBMPlexSans-SemiBold.ttf'),

                        // IBM Plex Mono family  
                        'IBMPlexMono-Regular': require('@/assets/fonts/IBMPlexMono-Regular.ttf'),
                        'IBMPlexMono-Italic': require('@/assets/fonts/IBMPlexMono-Italic.ttf'),
                        'IBMPlexMono-SemiBold': require('@/assets/fonts/IBMPlexMono-SemiBold.ttf'),

                        // Bricolage Grotesque  
                        'BricolageGrotesque-Bold': require('@/assets/fonts/BricolageGrotesque-Bold.ttf'),

                        // Figtree: the desktop UI face
                        'Figtree-Regular': require('@/assets/fonts/Figtree-Regular.ttf'),
                        'Figtree-Italic': require('@/assets/fonts/Figtree-Italic.ttf'),
                        'Figtree-Medium': require('@/assets/fonts/Figtree-Medium.ttf'),
                        'Figtree-SemiBold': require('@/assets/fonts/Figtree-SemiBold.ttf'),
                        'Figtree-Bold': require('@/assets/fonts/Figtree-Bold.ttf'),
                        'Figtree-ExtraBold': require('@/assets/fonts/Figtree-ExtraBold.ttf'),
                    });
                } catch (e) {
                    // Ignore
                }
            })();
        }
    });
}

export default function RootLayout() {
    const { theme } = useUnistyles();
    const navigationTheme = React.useMemo(() => {
        if (theme.dark) {
            return {
                ...DarkTheme,
                colors: {
                    ...DarkTheme.colors,
                    background: theme.colors.groupped.background,
                }
            }
        }
        return {
            ...DefaultTheme,
            colors: {
                ...DefaultTheme.colors,
                background: theme.colors.groupped.background,
            }
        };
    }, [theme.dark]);

    //
    // Init sequence
    //
    const [initState, setInitState] = React.useState<{ credentials: AuthCredentials | null } | null>(null);
    React.useEffect(() => {
        (async () => {
            try {
                await loadFonts();
                await sodium.ready;
                const credentials = await TokenStorage.getCredentials();
                if (credentials) {
                    log.log('Init: credentials present, restoring sync');
                    await syncRestore(credentials);
                } else {
                    log.log('Init: no stored credentials (not logged in)');
                }

                setInitState({ credentials });
            } catch (error) {
                console.error('Error initializing:', error);
            }
        })();
    }, []);

    React.useEffect(() => {
        if (initState) {
            setTimeout(() => {
                SplashScreen.hideAsync();
            }, 100);
        }
    }, [initState]);

    // React's development user-timing records a measure for every component render. React Native's
    // native performance buffer keeps them unbounded, so a long-lived Debug app accumulates hundreds
    // of thousands of entries (and their prop diffs) until the process is gigabytes deep and the JS
    // thread starts starving. Clear the dev-only timeline periodically; Release has no user timing.
    React.useEffect(() => {
        if (!__DEV__) return;
        const perf = globalThis.performance as Performance & { clearMeasures?: () => void };
        if (typeof perf?.clearMeasures !== 'function') return;
        const timer = setInterval(() => {
            try {
                perf.clearMeasures!();
            } catch {
                // Best-effort dev cleanup.
            }
        }, 30_000);
        return () => clearInterval(timer);
    }, []);


    // Track the screens
    useTrackScreens()

    //
    // Not inited
    //

    if (!initState) {
        return null;
    }

    //
    // Boot
    //

    let providers = (
        <SafeAreaProvider initialMetrics={initialWindowMetrics}>
            <KeyboardProvider>
                <GestureHandlerRootView style={{ flex: 1 }}>
                    <AuthProvider initialCredentials={initState.credentials}>
                        <ThemeProvider value={navigationTheme}>
                            <StatusBarProvider />
                            <ModalProvider>
                                <CommandPaletteProvider>
                                    <SidebarProvider>
                                        <RealtimeProvider>
                                            <HorizontalSafeAreaWrapper>
                                                <SidebarNavigator />
                                            </HorizontalSafeAreaWrapper>
                                        </RealtimeProvider>
                                    </SidebarProvider>
                                </CommandPaletteProvider>
                            </ModalProvider>
                        </ThemeProvider>
                    </AuthProvider>
                </GestureHandlerRootView>
            </KeyboardProvider>
        </SafeAreaProvider>
    );
    if (tracking) {
        providers = (
            <PostHogProvider client={tracking}>
                {providers}
            </PostHogProvider>
        );
    }

    return (
        <>
            <FaviconPermissionIndicator />
            {providers}
        </>
    );
}