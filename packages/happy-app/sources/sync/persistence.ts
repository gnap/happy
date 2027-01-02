import { MMKV } from 'react-native-mmkv';
import { Settings, settingsDefaults, settingsParse, SettingsSchema } from './settings';
import { LocalSettings, localSettingsDefaults, localSettingsParse } from './localSettings';
import { Purchases, purchasesDefaults, purchasesParse } from './purchases';
import { Profile, profileDefaults, profileParse } from './profile';
import type { MachineCapabilitySnapshot, RelayEndpoint } from './lan/types';
import type { PermissionModeKey } from '@/components/PermissionModeSelector';
import type { RelayKvSnapshot } from './relayKv';

/**
 * Settings and per-session preferences, written so that a full disk cannot take a screen down.
 *
 * On web `react-native-mmkv` is `localStorage`: one budget shared with the hot caches, and a write
 * past it throws `QuotaExceededError` *synchronously*. These writes happen inside store actions,
 * which means React meets the throw while a screen is rendering and the nearest error boundary
 * takes the screen — measured in the desktop webview, where `saveSessionProfileIds` was the last
 * hundred bytes over. Persisting is best-effort by nature: the state in memory is already right,
 * and the value already on disk is a usable older one.
 */
const storage = new MMKV();
const mmkv: Pick<MMKV, 'getString' | 'set' | 'delete' | 'clearAll'> = {
    getString: (key) => {
        try {
            return storage.getString(key);
        } catch {
            return undefined;
        }
    },
    set: (key, value) => {
        try {
            storage.set(key, value);
        } catch (error) {
            // Once per key is enough to explain the silence; a full store would otherwise log on
            // every keystroke that triggers a save.
            console.error(`persistence: could not write ${key}`, String(error));
        }
    },
    delete: (key) => {
        try {
            storage.delete(key);
        } catch {
            // A delete that fails changes nothing that was readable.
        }
    },
    clearAll: () => {
        try {
            storage.clearAll();
        } catch {
            // Same: a failed clear leaves what was there.
        }
    },
};

const NEW_SESSION_DRAFT_KEY = 'new-session-draft-v1';

export type NewSessionAgentType = 'claude' | 'codex' | 'cursor' | 'gemini' | 'agy' | 'grok' | 'happy-agent';
export type NewSessionSessionType = 'simple' | 'worktree';

export interface NewSessionDraft {
    input: string;
    selectedMachineId: string | null;
    selectedPath: string | null;
    agentType: NewSessionAgentType;
    permissionMode: PermissionModeKey;
    sessionType: NewSessionSessionType;
    updatedAt: number;
}

export function loadSettings(): { settings: Settings, version: number | null } {
    const settings = mmkv.getString('settings');
    if (settings) {
        try {
            const parsed = JSON.parse(settings);
            return { settings: settingsParse(parsed.settings), version: parsed.version };
        } catch (e) {
            console.error('Failed to parse settings', e);
            return { settings: { ...settingsDefaults }, version: null };
        }
    }
    return { settings: { ...settingsDefaults }, version: null };
}

export function saveSettings(settings: Settings, version: number) {
    mmkv.set('settings', JSON.stringify({ settings, version }));
}

export function loadPendingSettings(): Partial<Settings> {
    const pending = mmkv.getString('pending-settings');
    if (pending) {
        try {
            const parsed = JSON.parse(pending);
            return SettingsSchema.partial().parse(parsed);
        } catch (e) {
            console.error('Failed to parse pending settings', e);
            return {};
        }
    }
    return {};
}

export function savePendingSettings(settings: Partial<Settings>) {
    mmkv.set('pending-settings', JSON.stringify(settings));
}

export function loadLocalSettings(): LocalSettings {
    const localSettings = mmkv.getString('local-settings');
    if (localSettings) {
        try {
            const parsed = JSON.parse(localSettings);
            return localSettingsParse(parsed);
        } catch (e) {
            console.error('Failed to parse local settings', e);
            return { ...localSettingsDefaults };
        }
    }
    return { ...localSettingsDefaults };
}

export function saveLocalSettings(settings: LocalSettings) {
    mmkv.set('local-settings', JSON.stringify(settings));
}

export function loadThemePreference(): 'light' | 'dark' | 'adaptive' {
    const localSettings = mmkv.getString('local-settings');
    if (localSettings) {
        try {
            const parsed = JSON.parse(localSettings);
            const settings = localSettingsParse(parsed);
            return settings.themePreference;
        } catch (e) {
            console.error('Failed to parse local settings for theme preference', e);
            return localSettingsDefaults.themePreference;
        }
    }
    return localSettingsDefaults.themePreference;
}

export function loadPurchases(): Purchases {
    const purchases = mmkv.getString('purchases');
    if (purchases) {
        try {
            const parsed = JSON.parse(purchases);
            return purchasesParse(parsed);
        } catch (e) {
            console.error('Failed to parse purchases', e);
            return { ...purchasesDefaults };
        }
    }
    return { ...purchasesDefaults };
}

export function savePurchases(purchases: Purchases) {
    mmkv.set('purchases', JSON.stringify(purchases));
}

export function loadSessionDrafts(): Record<string, string> {
    const drafts = mmkv.getString('session-drafts');
    if (drafts) {
        try {
            return JSON.parse(drafts);
        } catch (e) {
            console.error('Failed to parse session drafts', e);
            return {};
        }
    }
    return {};
}

export function saveSessionDrafts(drafts: Record<string, string>) {
    mmkv.set('session-drafts', JSON.stringify(drafts));
}

/** Sessions whose latest completed turn the reader has not opened yet. */
export function loadUnreadSessions(): Record<string, true> {
    const raw = mmkv.getString('session-unread');
    if (raw) {
        try {
            const parsed = JSON.parse(raw) as unknown;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return Object.fromEntries(
                    Object.entries(parsed as Record<string, unknown>)
                        .filter(([, value]) => value === true)
                        .map(([id]) => [id, true as const]),
                );
            }
        } catch (error) {
            console.error('Failed to parse unread sessions', error);
        }
    }
    return {};
}

export function saveUnreadSessions(unread: Record<string, true>) {
    mmkv.set('session-unread', JSON.stringify(unread));
}

export type PersistedFailureResolution =
    | 'retried'
    | 'handled'
    | { switchedTo: string };

function isPersistedFailureResolution(value: unknown): value is PersistedFailureResolution {
    if (value === 'retried' || value === 'handled') {
        return true;
    }
    return value !== null
        && typeof value === 'object'
        && !Array.isArray(value)
        && typeof (value as { switchedTo?: unknown }).switchedTo === 'string'
        && (value as { switchedTo: string }).switchedTo.trim().length > 0;
}

/**
 * Failure-card resolutions remembered on this device.
 *
 * The legacy session protocol carries only `Error:` text, with no typed failure `resolution`
 * envelope, so Retried/Switched/Handled cannot be read back from the session. Keeping them here
 * lets the settled card survive an App restart on the same device; it is still local, not
 * account-synced.
 */
export function loadFailureResolutions(): Record<string, PersistedFailureResolution> {
    const raw = mmkv.getString('failure-resolutions-v1');
    if (!raw) {
        return {};
    }
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return Object.fromEntries(
                Object.entries(parsed as Record<string, unknown>)
                    .filter(([, value]) => isPersistedFailureResolution(value)),
            ) as Record<string, PersistedFailureResolution>;
        }
    } catch (error) {
        console.error('Failed to parse failure resolutions', error);
    }
    return {};
}

export function saveFailureResolutions(resolutions: Record<string, PersistedFailureResolution>) {
    mmkv.set('failure-resolutions-v1', JSON.stringify(resolutions));
}

/**
 * Where a session's loaded window sits in its daemon log: `cursor` is the boundary above the newest
 * message held, `floor` the one below the oldest, and `hasOlder` whether the log continues beneath
 * it. An anchor is a position in one machine's file, so it is kept with the machine that issued it.
 *
 * A daemon read can land anywhere in a log, so a window is only meaningful together with these:
 * without them a restart cannot tell whether a fresh page abuts what it already holds, and joining
 * two ranges that are not adjacent is what a silent hole looks like.
 */
export type PersistedLanWindow = {
    machineId: string;
    cursor: string;
    floor: string;
    hasOlder: boolean;
};

export function loadLanWindows(): Record<string, PersistedLanWindow> {
    const raw = mmkv.getString('lan-windows');
    if (raw) {
        try {
            return JSON.parse(raw);
        } catch (e) {
            console.error('Failed to parse LAN windows', e);
        }
    }
    return {};
}

export function saveLanWindows(windows: Record<string, PersistedLanWindow>) {
    mmkv.set('lan-windows', JSON.stringify(windows));
}

/**
 * Relay routes outlive the process on purpose: they are learned from the server, and the case they
 * exist for is the server being down at the next cold start, when nothing could re-learn them.
 */
export function loadRelayEndpoints(): Record<string, RelayEndpoint> {
    const raw = mmkv.getString('relay-endpoints');
    if (raw) {
        try {
            return JSON.parse(raw);
        } catch (e) {
            console.error('Failed to parse relay endpoints', e);
        }
    }
    return {};
}

export function saveRelayEndpoints(endpoints: Record<string, RelayEndpoint>) {
    mmkv.set('relay-endpoints', JSON.stringify(endpoints));
}

/**
 * What each machine's daemon last said it can do.
 *
 * Outlives the process on purpose: the capability a daemon advertises (like the Happy Harness
 * Agent API) is a durable fact about the machine, and the App has to know it at a cold start —
 * including one where the server is degraded and no fresh roster answer can be read yet. The
 * snapshot is replaced whenever a roster answer carries a newer one; a machine with no stored
 * snapshot is one whose capabilities are unknown, which reads as unsupported.
 */
export type PersistedMachineCapabilities = Record<string, { snapshot: MachineCapabilitySnapshot; at: number }>;

export function loadMachineCapabilities(): PersistedMachineCapabilities {
    const raw = mmkv.getString('machine-capabilities-v1');
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const result: PersistedMachineCapabilities = {};
        for (const [machineId, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (!machineId || !value || typeof value !== 'object') continue;
            const entry = value as { snapshot?: unknown; at?: unknown };
            const snapshot = entry.snapshot;
            if (!snapshot || typeof snapshot !== 'object') continue;
            const revision = (snapshot as { revision?: unknown }).revision;
            const capabilities = (snapshot as { capabilities?: unknown }).capabilities;
            if (typeof revision !== 'number' || !Array.isArray(capabilities)) continue;
            result[machineId] = {
                snapshot: { revision, capabilities: capabilities as MachineCapabilitySnapshot['capabilities'] },
                at: typeof entry.at === 'number' ? entry.at : 0,
            };
        }
        return result;
    } catch (e) {
        console.error('Failed to parse machine capabilities', e);
        return {};
    }
}

export function saveMachineCapabilities(machineCapabilities: PersistedMachineCapabilities): void {
    mmkv.set('machine-capabilities-v1', JSON.stringify(machineCapabilities));
}

/**
 * The machines the relay was holding the last time its directory arrived.
 *
 * Only a hint for the next cold start's roster fan-out: it lets that read skip stale stored routes
 * while the hub is still connecting. The live directory replaces it as soon as it arrives, and a
 * newly live machine triggers a fresh roster read, so a stale hint cannot hide a daemon forever.
 */
export function loadRelayDirectoryMachineIds(): string[] {
    const raw = mmkv.getString('relay-directory-machines-v1');
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed)
            ? parsed.filter((value): value is string => typeof value === 'string' && value.length > 0)
            : [];
    } catch {
        return [];
    }
}

export function saveRelayDirectoryMachineIds(machineIds: readonly string[]): void {
    mmkv.set('relay-directory-machines-v1', JSON.stringify([...new Set(machineIds)]));
}

/**
 * Route names the relay offers, cached so the profile route picker can show them at a cold start
 * before (or without) a fresh relay round trip.
 */
export function loadRelayRoutes(): string[] {
    const raw = mmkv.getString('relay-routes');
    if (raw) {
        try {
            const parsed = JSON.parse(raw) as unknown;
            if (Array.isArray(parsed)) {
                return parsed.filter((name): name is string => typeof name === 'string' && name.trim().length > 0);
            }
        } catch (e) {
            console.error('Failed to parse relay routes', e);
        }
    }
    return [];
}

export function saveRelayRoutes(routes: string[]) {
    mmkv.set('relay-routes', JSON.stringify(routes));
}


export function loadNewSessionDraft(): NewSessionDraft | null {
    const raw = mmkv.getString(NEW_SESSION_DRAFT_KEY);
    if (!raw) {
        return null;
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
            return null;
        }

        const input = typeof parsed.input === 'string' ? parsed.input : '';
        const selectedMachineId = typeof parsed.selectedMachineId === 'string' ? parsed.selectedMachineId : null;
        const selectedPath = typeof parsed.selectedPath === 'string' ? parsed.selectedPath : null;
        const agentType: NewSessionAgentType = parsed.agentType === 'codex' || parsed.agentType === 'cursor' || parsed.agentType === 'gemini' || parsed.agentType === 'agy' || parsed.agentType === 'grok' || parsed.agentType === 'happy-agent'
            ? parsed.agentType
            : 'claude';
        const permissionMode: PermissionModeKey = typeof parsed.permissionMode === 'string'
            ? parsed.permissionMode
            : 'default';
        const sessionType: NewSessionSessionType = parsed.sessionType === 'worktree' ? 'worktree' : 'simple';
        const updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now();

        return {
            input,
            selectedMachineId,
            selectedPath,
            agentType,
            permissionMode,
            sessionType,
            updatedAt,
        };
    } catch (e) {
        console.error('Failed to parse new session draft', e);
        return null;
    }
}

export function saveNewSessionDraft(draft: NewSessionDraft) {
    mmkv.set(NEW_SESSION_DRAFT_KEY, JSON.stringify(draft));
}

export function clearNewSessionDraft() {
    mmkv.delete(NEW_SESSION_DRAFT_KEY);
}

/**
 * Session preference maps are read on every `applySessions`. They change only from this device,
 * so a successful parse is reused until one of the save functions invalidates it; the returned
 * object is a shallow copy, because callers mutate it before saving.
 */
const sessionMapCache = new Map<string, { raw: string | null; value: Record<string, any> }>();

function loadSessionMap<T>(key: string, label: string): Record<string, T> {
    const raw = mmkv.getString(key) ?? null;
    const cached = sessionMapCache.get(key);
    if (cached && cached.raw === raw) {
        return { ...cached.value };
    }
    let value: Record<string, any> = {};
    if (raw) {
        try {
            value = JSON.parse(raw);
        } catch (e) {
            console.error(`Failed to parse ${label}`, e);
            value = {};
        }
    }
    sessionMapCache.set(key, { raw, value });
    return { ...value };
}

function saveSessionMap(key: string, value: Record<string, any>): void {
    mmkv.set(key, JSON.stringify(value));
    sessionMapCache.delete(key);
}

export function loadSessionPermissionModes(): Record<string, string> {
    return loadSessionMap('session-permission-modes', 'session permission modes');
}

export function saveSessionPermissionModes(modes: Record<string, string>) {
    saveSessionMap('session-permission-modes', modes);
}

/** Session id -> model mode key. Fallback when session.metadata.currentModelCode is absent. */
export function loadSessionModelModes(): Record<string, string> {
    return loadSessionMap('session-model-modes', 'session model modes');
}

export function saveSessionModelModes(modes: Record<string, string>) {
    saveSessionMap('session-model-modes', modes);
}

/** Session id -> Cursor max mode toggle. Fallback when session.metadata.currentMaxMode is absent. */
export function loadSessionMaxModes(): Record<string, boolean> {
    return loadSessionMap('session-max-modes', 'session max modes');
}

export function saveSessionMaxModes(modes: Record<string, boolean>) {
    saveSessionMap('session-max-modes', modes);
}

/** Session id -> Happy Agent service tier (`null` means regular service). */
export function loadSessionServiceTiers(): Record<string, string | null> {
    return loadSessionMap('session-service-tiers', 'session service tiers');
}

export function saveSessionServiceTiers(tiers: Record<string, string | null>) {
    saveSessionMap('session-service-tiers', tiers);
}

/** Session id -> env profile id. Applied on spawn and sent with each user message (like modelMode). */
export function loadSessionProfileIds(): Record<string, string> {
    return loadSessionMap('session-profile-ids', 'session profile ids');
}

export function saveSessionProfileIds(ids: Record<string, string>) {
    saveSessionMap('session-profile-ids', ids);
}

/** Session id -> Smart Profile group id. Applied on spawn and sent with each user message. */
export function loadSessionSmartProfileIds(): Record<string, string> {
    return loadSessionMap('session-smart-profile-ids', 'session smart profile ids');
}

export function saveSessionSmartProfileIds(ids: Record<string, string>) {
    saveSessionMap('session-smart-profile-ids', ids);
}

/** Session id -> sandbox isolation level. Sent with each user message (like permissionMode). */
export function loadSessionSandboxIsolations(): Record<string, string> {
    return loadSessionMap('session-sandbox-isolations', 'session sandbox isolations');
}

export function saveSessionSandboxIsolations(isolations: Record<string, string>) {
    saveSessionMap('session-sandbox-isolations', isolations);
}

/**
 * Sessions this device has deleted, by id.
 *
 * This is the device's own memory that a person asked for the row to be gone, not a cache of what
 * a channel said. It outlives a restart because a deletion takes time to reach every party: a
 * machine's replay to the server is a separate progress, and until it lands the session is still
 * offered by somebody. A deleted session id is never reused, so an entry never becomes wrong.
 *
 * The first generation of this memory lived under another name and also keyed entries by the
 * CLI's session tag. Only ids can name a session here, and the old ids are carried over so that a
 * row deleted before this build keeps staying deleted; the tag keys are simply inert.
 */
export function loadDeletedSessions(): Record<string, number> {
    const deletions = loadSessionMap<number>('session-deletions', 'deleted sessions');
    const legacy = loadSessionMap<number>('session-tombstones', 'session tombstones');
    let merged = deletions;
    for (const [key, at] of Object.entries(legacy)) {
        if (merged[key] === undefined && typeof at === 'number') {
            merged = { ...merged, [key]: at };
        }
    }
    return merged;
}

export function saveDeletedSessions(deletions: Record<string, number>) {
    saveSessionMap('session-deletions', deletions);
}

/**
 * Deletions remembered against a lineage rather than one server id.
 *
 * A server id is the name a deletion is usually recorded under, but it is not the only one a row
 * can come back with: a session that is resumed under a new id is the same conversation, and the
 * person's deletion of it still holds. The uid is the name that survives that, so it is kept
 * beside the id map — not instead of it, because a machine that predates the uid publishes none.
 *
 * Absent for every install that has never seen a uid, which is simply an empty map.
 */
export function loadDeletedSessionUids(): Record<string, number> {
    return loadSessionMap<number>('session-deletion-uids', 'deleted session uids');
}

export function saveDeletedSessionUids(deletions: Record<string, number>) {
    saveSessionMap('session-deletion-uids', deletions);
}


export function loadProfile(): Profile {
    const profile = mmkv.getString('profile');
    if (profile) {
        try {
            const parsed = JSON.parse(profile);
            return profileParse(parsed);
        } catch (e) {
            console.error('Failed to parse profile', e);
            return { ...profileDefaults };
        }
    }
    return { ...profileDefaults };
}

export function saveProfile(profile: Profile) {
    mmkv.set('profile', JSON.stringify(profile));
}

// Simple temporary text storage for passing large strings between screens
export function storeTempText(content: string): string {
    const id = `temp_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    mmkv.set(`temp_text_${id}`, content);
    return id;
}

export function retrieveTempText(id: string): string | null {
    const content = mmkv.getString(`temp_text_${id}`);
    if (content) {
        // Auto-delete after retrieval
        mmkv.delete(`temp_text_${id}`);
        return content;
    }
    return null;
}

/**
 * Machine data keys as the server hands them out: wrapped for this account, so what sits here is
 * no more sensitive than what the server already holds. Kept so the LAN channel can authenticate
 * at launch instead of waiting on the machines request, which is the slowest thing it could wait on.
 */
export function loadWrappedMachineKeys(): Record<string, string> {
    const raw = mmkv.getString('wrapped-machine-keys');
    if (!raw) {
        return {};
    }
    try {
        return JSON.parse(raw) as Record<string, string>;
    } catch {
        return {};
    }
}

export function saveWrappedMachineKeys(keys: Record<string, string>) {
    mmkv.set('wrapped-machine-keys', JSON.stringify(keys));
}

/**
 * The daemon vault public keys this App last verified by their relay directory announcements.
 *
 * Remembering them across launches lets the App publish a profile snapshot before the relay
 * directory arrives, without dropping daemon wraps. The proof is re-checked against the machine
 * key whenever a snapshot is built, so a stale or forged entry cannot receive the vault key.
 */
export type StoredVaultRecipient = {
    machineId: string;
    tag: string;
    vaultPublicKey: string;
    proof: string;
};

export type StoredVaultRecipients = {
    recipients: Record<string, StoredVaultRecipient>;
    removalPending: boolean;
};

export function loadProfileVaultRecipients(): StoredVaultRecipients {
    const raw = mmkv.getString('profile-vault-recipients-v1');
    if (!raw) {
        return { recipients: {}, removalPending: false };
    }
    try {
        const parsed = JSON.parse(raw) as Partial<StoredVaultRecipients> | null;
        const recipients: Record<string, StoredVaultRecipient> = {};
        if (parsed?.recipients && typeof parsed.recipients === 'object') {
            for (const [key, value] of Object.entries(parsed.recipients)) {
                if (!value || typeof value !== 'object') continue;
                const candidate = value as Partial<StoredVaultRecipient>;
                if (
                    typeof candidate.machineId === 'string' && candidate.machineId
                    && typeof candidate.tag === 'string' && candidate.tag
                    && typeof candidate.vaultPublicKey === 'string' && candidate.vaultPublicKey
                    && typeof candidate.proof === 'string' && candidate.proof
                ) {
                    recipients[key] = {
                        machineId: candidate.machineId,
                        tag: candidate.tag,
                        vaultPublicKey: candidate.vaultPublicKey,
                        proof: candidate.proof,
                    };
                }
            }
        }
        return {
            recipients,
            removalPending: parsed?.removalPending === true,
        };
    } catch {
        return { recipients: {}, removalPending: false };
    }
}

export function saveProfileVaultRecipients(value: StoredVaultRecipients) {
    mmkv.set('profile-vault-recipients-v1', JSON.stringify(value));
}

/**
 * Local replica of an account-scoped encrypted document.
 *
 * Both members are relay-shaped signed envelopes, so nothing plaintext is stored on disk. The
 * record is namespaced by vaultId and opaque key: switching accounts cannot read another account's
 * replica even when both use the same logical document key.
 */
export type StoredAccountDocument = {
    snapshot: RelayKvSnapshot | null;
    pending: RelayKvSnapshot | null;
};

function accountDocumentStorageKey(vaultId: string, key: string): string {
    return `account-document-v1:${vaultId}:${key}`;
}

function validStoredSnapshot(value: unknown, vaultId: string, key: string): value is RelayKvSnapshot {
    if (!value || typeof value !== 'object') return false;
    const snapshot = value as Partial<RelayKvSnapshot>;
    if (
        typeof snapshot.version !== 'number' || !Number.isInteger(snapshot.version) || snapshot.version < 1
        || !snapshot.envelope || typeof snapshot.envelope !== 'object'
        || typeof snapshot.proof !== 'string' || snapshot.proof.length === 0
    ) {
        return false;
    }
    const envelope = snapshot.envelope;
    if (
        envelope.vaultId !== vaultId
        || envelope.key !== key
        || envelope.version !== snapshot.version
        || typeof envelope.nonce !== 'string'
        || typeof envelope.ciphertext !== 'string'
        || typeof envelope.updatedAt !== 'number' || !Number.isFinite(envelope.updatedAt)
        || (envelope.deleted !== undefined && envelope.deleted !== true)
        || (envelope.deleted === true && envelope.ciphertext.length !== 0)
        || (envelope.deleted !== true && envelope.ciphertext.length === 0)
    ) {
        return false;
    }
    return true;
}

export function loadAccountDocument(vaultId: string, key: string): StoredAccountDocument {
    const raw = mmkv.getString(accountDocumentStorageKey(vaultId, key));
    if (!raw) return { snapshot: null, pending: null };
    try {
        const parsed = JSON.parse(raw) as { snapshot?: unknown; pending?: unknown };
        return {
            snapshot: validStoredSnapshot(parsed.snapshot, vaultId, key) ? parsed.snapshot : null,
            pending: validStoredSnapshot(parsed.pending, vaultId, key) ? parsed.pending : null,
        };
    } catch {
        // A local replica is a cache plus offline queue. Refusing to read corrupt state is safer
        // than trusting it; the relay copy is verified again on the next refresh.
        return { snapshot: null, pending: null };
    }
}

export function saveAccountDocument(vaultId: string, key: string, value: StoredAccountDocument) {
    mmkv.set(accountDocumentStorageKey(vaultId, key), JSON.stringify(value));
}

export function clearPersistence() {
    mmkv.clearAll();
}
