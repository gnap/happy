import { describe, expect, it } from 'vitest';
import { applyLocalSettings, localSettingsDefaults, localSettingsParse } from './localSettings';

describe('localSettings iosNativeNetwork', () => {
    it('defaults to off', () => {
        expect(localSettingsDefaults.iosNativeNetwork).toBe(false);
        expect(localSettingsParse({}).iosNativeNetwork).toBe(false);
    });

    it('round-trips an explicit enabled value', () => {
        expect(localSettingsParse({ iosNativeNetwork: true }).iosNativeNetwork).toBe(true);
    });

    it('falls back to the default for an invalid value', () => {
        const parsed = localSettingsParse({ iosNativeNetwork: 'yes' });
        expect(parsed.iosNativeNetwork).toBe(false);
    });

    it('updates only the requested delta', () => {
        const next = applyLocalSettings(
            { ...localSettingsDefaults, iosNativeNetwork: false, channelPriority: ['lan', 'relay', 'server'] },
            { iosNativeNetwork: true },
        );
        expect(next.iosNativeNetwork).toBe(true);
        expect(next.channelPriority).toEqual(['lan', 'relay', 'server']);
    });
});
