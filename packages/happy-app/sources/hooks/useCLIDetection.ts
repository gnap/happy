import { useState, useEffect, useMemo } from 'react';
import { machineBash } from '@/sync/ops';
import { sync } from '@/sync/sync';
import { getProfileEnvironmentVariables, type AIBackendProfile } from '@/sync/settings';
import {
    HARNESS_IDS,
    harnessIdForAgent,
    isValidHarnessSupportResponse,
    type HarnessAvailability,
    type HarnessId,
    type HarnessSupportProfile,
    type HarnessSupportRequest,
    type HarnessSupportResponse,
    type ProfileHarnessSupport,
} from '@/sync/harnessSupport';

interface CLIAvailability {
    claude: boolean | null; // null = unknown/loading, true = installed, false = not installed
    codex: boolean | null;
    cursor: boolean | null;
    gemini: boolean | null;
    agy: boolean | null;
    grok: boolean | null;
    isDetecting: boolean; // Explicit loading state
    timestamp: number; // When detection completed
    error?: string; // Detection error message (for debugging)
    /** Rich daemon report, when the daemon supports `getHarnessSupport`. */
    harnesses?: Record<HarnessId, HarnessAvailability>;
    profiles?: Record<string, Partial<Record<HarnessId, ProfileHarnessSupport>>>;
    source?: 'daemon' | 'bash';
}

export type { CLIAvailability };

function legacyAvailabilityResult(stdout: string): Pick<CLIAvailability, 'claude' | 'codex' | 'cursor' | 'gemini' | 'agy' | 'grok'> {
    const cliStatus: { claude?: boolean; codex?: boolean; cursor?: boolean; gemini?: boolean; agy?: boolean; grok?: boolean } = {};
    stdout.trim().split('\n').forEach((line) => {
        const [cli, status] = line.split(':');
        if (cli && status) {
            cliStatus[cli.trim() as 'claude' | 'codex' | 'cursor' | 'gemini' | 'agy' | 'grok'] = status.trim() === 'true';
        }
    });
    return {
        claude: cliStatus.claude ?? null,
        codex: cliStatus.codex ?? null,
        cursor: cliStatus.cursor ?? null,
        gemini: cliStatus.gemini ?? null,
        agy: cliStatus.agy ?? null,
        grok: cliStatus.grok ?? null,
    };
}

/**
 * Detects which harnesses (claude, codex, cursor, gemini, antigravity, happy-agent) are usable on
 * a remote machine and, when profiles are supplied, whether each profile can run each harness.
 *
 * The daemon owns the probe (`getHarnessSupport`): it knows the real binary resolution and
 * version gates its runners use, and evaluates profiles from the expanded environment it would
 * spawn with. Older daemons without the RPC fall back to the historical `command -v` check.
 *
 * NON-BLOCKING: detection runs asynchronously in useEffect. UI stays usable while it loads and
 * only blocks creation once the result says the selected target is unavailable.
 */
export function useCLIDetection(
    machineId: string | null,
    profiles?: readonly AIBackendProfile[],
): CLIAvailability {
    const [availability, setAvailability] = useState<CLIAvailability>({
        claude: null,
        codex: null,
        cursor: null,
        gemini: null,
        agy: null,
        grok: null,
        isDetecting: false,
        timestamp: 0,
    });

    // Profile values can carry secrets; only the serialized request is used as the effect key,
    // and the descriptor list is sent inside the machine-key-encrypted RPC envelope.
    const requestProfiles = useMemo<HarnessSupportProfile[]>(() => (
        (profiles ?? []).map((profile) => ({
            profileId: profile.id,
            name: profile.name,
            environmentVariables: getProfileEnvironmentVariables(profile),
            ...(profile.compatibility ? { compatibility: profile.compatibility } : {}),
            ...(profile.isBuiltIn ? { isBuiltIn: true } : {}),
        }))
    ), [profiles]);
    const requestSignature = useMemo(() => JSON.stringify(requestProfiles), [requestProfiles]);

    useEffect(() => {
        if (!machineId) {
            setAvailability({
                claude: null,
                codex: null,
                cursor: null,
                gemini: null,
                agy: null,
                grok: null,
                isDetecting: false,
                timestamp: 0,
            });
            return;
        }

        let cancelled = false;

        const detectCLIs = async () => {
            setAvailability(prev => ({ ...prev, isDetecting: true }));

            try {
                const request: HarnessSupportRequest = { profiles: requestProfiles };
                const response = await sync.machineRpc<HarnessSupportResponse, HarnessSupportRequest>(
                    machineId,
                    'getHarnessSupport',
                    request,
                );
                if (cancelled) return;
                if (!isValidHarnessSupportResponse(response)) {
                    throw new Error('Daemon returned an invalid harness support report');
                }
                const harnesses = response.harnesses;
                const status = (id: HarnessId): boolean | null => {
                    const entry = harnesses?.[id];
                    return entry && typeof entry.available === 'boolean' ? entry.available : null;
                };
                setAvailability({
                    claude: status('claude'),
                    codex: status('codex'),
                    cursor: status('cursor'),
                    gemini: status('gemini'),
                    agy: status('agy'),
                    grok: status('grok'),
                    isDetecting: false,
                    timestamp: Date.now(),
                    harnesses,
                    profiles: response.profiles && typeof response.profiles === 'object' ? response.profiles : {},
                    source: 'daemon',
                });
                return;
            } catch (daemonError) {
                // An older daemon does not register `getHarnessSupport`; keep the old shell probe
                // so the composer still works there. Any per-method refusal/network error lands
                // here too, and the fallback reports its own failure below.
                if (cancelled) return;
                console.log('[useCLIDetection] Daemon harness support unavailable, falling back:', daemonError instanceof Error ? daemonError.message : daemonError);
            }

            try {
                // Use login shell so PATH includes ~/.local/bin, /usr/local/bin (daemon may run with minimal env)
                // command -v is POSIX compliant; for Cursor check cursor-agent or agent (not "cursor"), or CURSOR_AGENT_PATH
                const inner =
                    '(command -v claude >/dev/null 2>&1 && echo "claude:true" || echo "claude:false") && ' +
                    '(command -v codex >/dev/null 2>&1 && echo "codex:true" || echo "codex:false") && ' +
                    '((command -v cursor-agent >/dev/null 2>&1 || command -v agent >/dev/null 2>&1 || ([ -n "$CURSOR_AGENT_PATH" ] && test -x "$CURSOR_AGENT_PATH")) && echo "cursor:true" || echo "cursor:false") && ' +
                    '(command -v gemini >/dev/null 2>&1 && echo "gemini:true" || echo "gemini:false") && ' +
                    // The official installer writes ~/.local/bin/agy, which a login shell's PATH
                    // may not include; check the known install location too.
                    '((command -v agy >/dev/null 2>&1 || test -x "$HOME/.local/bin/agy" || test -x /opt/homebrew/bin/agy) && echo "agy:true" || echo "agy:false") && ' +
                    '((command -v grok >/dev/null 2>&1 || test -x "$HOME/.local/bin/grok" || test -x /opt/homebrew/bin/grok) && echo "grok:true" || echo "grok:false")';
                const result = await machineBash(
                    machineId,
                    `bash -l -c ${JSON.stringify(inner)}`,
                    '/'
                );

                if (cancelled) return;

                if (result.success && result.exitCode === 0) {
                    setAvailability({
                        ...legacyAvailabilityResult(result.stdout),
                        isDetecting: false,
                        timestamp: Date.now(),
                        source: 'bash',
                    });
                } else {
                    setAvailability({
                        claude: null,
                        codex: null,
                        cursor: null,
                        gemini: null,
                        agy: null,
                        grok: null,
                        isDetecting: false,
                        timestamp: 0,
                        source: 'bash',
                        error: `Detection failed: ${result.stderr || 'Unknown error'}`,
                    });
                }
            } catch (error) {
                if (cancelled) return;
                setAvailability({
                    claude: null,
                    codex: null,
                    cursor: null,
                    gemini: null,
                    agy: null,
                    grok: null,
                    isDetecting: false,
                    timestamp: 0,
                    source: 'bash',
                    error: error instanceof Error ? error.message : 'Detection error',
                });
            }
        };

        detectCLIs();

        return () => {
            cancelled = true;
        };
    }, [machineId, requestSignature]);

    return availability;
}

export function harnessStatusForAgent(
    availability: CLIAvailability,
    agent: string | null | undefined,
): { id: HarnessId; available: boolean | null; status?: HarnessAvailability } | undefined {
    const id = harnessIdForAgent(agent);
    if (availability.harnesses) {
        const status = availability.harnesses[id];
        return { id, available: status ? status.available : null, ...(status ? { status } : {}) };
    }
    if (agent === 'happy-agent') return { id, available: true };
    const key = agent === 'agy' ? 'agy' : agent === 'grok' ? 'grok' : agent === 'codex' ? 'codex' : agent === 'cursor' ? 'cursor' : agent === 'gemini' ? 'gemini' : 'claude';
    return { id, available: availability[key] };
}

/** The daemon's support answer for one profile under the selected harness, if it returned one. */
export function profileSupportFromDetection(
    availability: CLIAvailability,
    profileId: string | null | undefined,
    agent: string | null | undefined,
): ProfileHarnessSupport | undefined {
    if (!availability.profiles || !profileId) return undefined;
    return availability.profiles[profileId]?.[harnessIdForAgent(agent)];
}

/** All harness ids the daemon knows about; exported for tests/UI iterating the matrix. */
export { HARNESS_IDS };
