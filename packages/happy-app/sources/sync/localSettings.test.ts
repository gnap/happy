import { describe, expect, it } from 'vitest';
import { applyLocalSettings, localSettingsDefaults, localSettingsParse } from './localSettings';

describe('localSettings iosNativeNetwork', () => {
    it('defaults to on', () => {
        expect(localSettingsDefaults.iosNativeNetwork).toBe(true);
        expect(localSettingsParse({}).iosNativeNetwork).toBe(true);
    });

    it('round-trips an explicit disabled value', () => {
        expect(localSettingsParse({ iosNativeNetwork: false }).iosNativeNetwork).toBe(false);
    });

    it('falls back to the default for an invalid value', () => {
        const parsed = localSettingsParse({ iosNativeNetwork: 'yes' });
        expect(parsed.iosNativeNetwork).toBe(true);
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
