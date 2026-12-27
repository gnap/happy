import * as z from 'zod';

//
// Schema
//

export const LocalSettingsSchema = z.object({
    // Developer settings (device-specific)
    debugMode: z.boolean().describe('Enable debug logging'),
    devModeEnabled: z.boolean().describe('Enable developer menu in settings'),
    commandPaletteEnabled: z.boolean().describe('Enable CMD+K command palette (web only)'),
    themePreference: z.enum(['light', 'dark', 'adaptive']).describe('Theme preference: light, dark, or adaptive (follows system)'),
    markdownCopyV2: z.boolean().describe('Replace native paragraph selection with long-press modal for full markdown copy'),
    // CLI version acknowledgments - keyed by machineId
    acknowledgedCliVersions: z.record(z.string(), z.string()).describe('Acknowledged CLI versions per machine'),
    // Performance: fetch full diff content on demand via RPC instead of always streaming it
    lazyLoadToolContent: z.boolean().describe('Fetch full diff content on demand in detail view (requires CLI support)'),
    // Model preference is device-local: server sync must not overwrite the user's per-device choice
    lastUsedModelMode: z.string().nullable().describe('Last selected model mode for new sessions (device-local, not synced)'),
    lastUsedMaxMode: z.boolean().describe('Last Cursor max mode toggle for new sessions (device-local, not synced)'),
    channelPriority: z.array(z.enum(['lan', 'relay', 'server'])).describe('Enabled session channels in preference order (device-local debug setting)'),
    /** Appearance: collapse consecutive tool calls into one row (official iOS `groupsToolCalls`). */
    groupToolCalls: z.boolean().describe('Group consecutive tool calls into one row (device-local display setting)'),
    /** Dev-only: log frame intervals while a conversation is open (the native perf lane reads them). */
    perfFrameProbe: z.boolean().describe('Log JS frame pacing while a chat is open (device-local debug setting)'),
    /** iOS/macOS: use NSURLSession policy + URLSessionWebSocketTask instead of RN defaults. Applied at launch. */
    iosNativeNetwork: z.boolean().describe('Use the native NSURLSession network transport (restart required to apply)'),
    // Null means the layout's own default (open on touch, closed on the desktop shell until toggled).
    activityRailOpen: z.boolean().nullable().describe('Whether the right activity sidebar is open'),
});

//
// NOTE: Local settings are device-specific and should NOT be synced.
// These are preferences that make sense to be different on each device.
//

const LocalSettingsSchemaPartial = LocalSettingsSchema.passthrough().partial();

export type LocalSettings = z.infer<typeof LocalSettingsSchema>;

//
// Defaults
//

export const localSettingsDefaults: LocalSettings = {
    debugMode: false,
    devModeEnabled: false,
    commandPaletteEnabled: false,
    themePreference: 'adaptive',
    markdownCopyV2: false,
    acknowledgedCliVersions: {},
    lazyLoadToolContent: true,
    lastUsedModelMode: null,
    lastUsedMaxMode: false,
    channelPriority: ['lan', 'relay', 'server'],
    groupToolCalls: true,
    perfFrameProbe: false,
    iosNativeNetwork: true,
    activityRailOpen: null,
};
Object.freeze(localSettingsDefaults);

//
// Parsing
//

export function localSettingsParse(settings: unknown): LocalSettings {
    const parsed = LocalSettingsSchemaPartial.safeParse(settings);
    if (!parsed.success) {
        return { ...localSettingsDefaults };
    }
    return { ...localSettingsDefaults, ...parsed.data };
}

//
// Applying changes
//

export function applyLocalSettings(settings: LocalSettings, delta: Partial<LocalSettings>): LocalSettings {
    return { ...localSettingsDefaults, ...settings, ...delta };
}
