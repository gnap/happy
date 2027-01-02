/**
 * Daemon-side harness availability and profile compatibility types, shared with the
 * `getHarnessSupport` machine RPC. The daemon probes the binaries/versions and evaluates each
 * profile's expanded environment; the composer only renders the answer.
 */
export const HARNESS_IDS = [
    'claude',
    'codex',
    'cursor',
    'gemini',
    'agy',
    'grok',
    'happy-agent',
] as const;

export type HarnessId = typeof HARNESS_IDS[number];

export type HarnessIssueCode =
    | 'missing-cli'
    | 'cli-outdated'
    | 'cli-error'
    | 'profile-incompatible'
    | 'profile-missing-credentials'
    | 'profile-missing-env'
    | 'profile-config-error';

export type HarnessAvailability = {
    available: boolean;
    reasonCode?: HarnessIssueCode;
    reason?: string;
    version?: string;
    requiredVersion?: string;
    binary?: string;
};

export type ProfileHarnessSupport = {
    supported: boolean;
    reasonCode?: HarnessIssueCode;
    reason?: string;
    suggestedHarness?: HarnessId;
};

export type HarnessSupportProfile = {
    profileId: string;
    name?: string;
    environmentVariables: Record<string, string>;
    compatibility?: Record<string, boolean>;
    isBuiltIn?: boolean;
};

export type HarnessSupportRequest = {
    profiles?: HarnessSupportProfile[];
    refresh?: boolean;
};

export type HarnessSupportResponse = {
    detectedAt: number;
    harnesses: Record<HarnessId, HarnessAvailability>;
    profiles: Record<string, Partial<Record<HarnessId, ProfileHarnessSupport>>>;
};

export type HarnessSupportForAgent = {
    id: HarnessId;
    available: boolean | null;
    status?: HarnessAvailability;
};

/** The daemon's harness id for a new-session agent type. */
export function harnessIdForAgent(agent: string | null | undefined): HarnessId {
    switch (agent) {
        case 'codex':
            return 'codex';
        case 'cursor':
            return 'cursor';
        case 'gemini':
            return 'gemini';
        case 'agy':
            return 'agy';
        case 'grok':
            return 'grok';
        case 'happy-agent':
            return 'happy-agent';
        case 'claude':
        default:
            return 'claude';
    }
}

export function isValidHarnessSupportResponse(value: unknown): value is HarnessSupportResponse {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    const harnesses = record.harnesses;
    if (!harnesses || typeof harnesses !== 'object' || Array.isArray(harnesses)) return false;
    if (typeof record.detectedAt !== 'number') return false;
    return true;
}
