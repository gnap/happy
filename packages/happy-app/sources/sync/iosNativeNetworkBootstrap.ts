import { Platform } from 'react-native';
import { MMKV } from 'react-native-mmkv';
import { localSettingsParse } from './localSettings';
import { configureIosNativeNetworkAtStartup } from './iosNativeNetwork';

// This module must be the first import in index.ts. It runs before expo-router,
// socket.io-client and the sync engine load, so the RN HTTP hook is registered
// before the first fetch/XHR and engine.io captures the native WebSocket shim.
if (Platform.OS === 'ios' || Platform.OS === 'macos') {
    try {
        const storage = new MMKV();
        const raw = storage.getString('local-settings');
        const parsed = raw ? JSON.parse(raw) : {};
        const settings = localSettingsParse(parsed);
        configureIosNativeNetworkAtStartup(settings.iosNativeNetwork === true);
    } catch (error) {
        console.warn('[ios-native-network] startup configuration skipped', error);
    }
}
