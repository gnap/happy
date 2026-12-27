import * as React from 'react';
import type { AgentWireDraftValue, AgentWirePermissionMode } from '@slopus/happy-wire';
import type { AgentApiSessionController } from '@/sync/agentApi/controller';
import type { AgentApiSessionState } from '@/sync/agentApi/store';
import { log } from '@/log';

const DRAFT_SAVE_DEBOUNCE_MS = 300;

export type HappyHarnessDraftMode = {
    providerId: string;
    modelId: string;
    effort: string;
    serviceTier: string | null;
    permissionMode: AgentWirePermissionMode;
};

/**
 * Two-way composer draft collaboration for a Happy Harness session.
 *
 * Local typing and mode selection are persisted through the Agent API draft route with a
 * last-write-wins timestamp, which also stays ahead of a remote clock so an earlier key's echo or
 * another device's clock cannot take typed text back. Remote updates only replace the composer
 * when nothing local was typed after them; the draft mode is handed to the caller so the model,
 * reasoning and permission selectors follow a change made on another device.
 */
export function useHappyHarnessDraftSync(options: {
    sessionId: string;
    enabled: boolean;
    controller: AgentApiSessionController | null;
    state: AgentApiSessionState | null;
    value: string;
    onChangeText: (text: string) => void;
    mode: HappyHarnessDraftMode;
    onRemoteMode?: (value: AgentWireDraftValue) => void;
}): { markLocalEdit: () => void } {
    const { sessionId, enabled, controller, state, value, onChangeText, mode, onRemoteMode } = options;
    const valueRef = React.useRef(value);
    valueRef.current = value;
    const modeRef = React.useRef(mode);
    modeRef.current = mode;
    const onChangeRef = React.useRef(onChangeText);
    onChangeRef.current = onChangeText;
    const onRemoteModeRef = React.useRef(onRemoteMode);
    onRemoteModeRef.current = onRemoteMode;
    const lastLocalEditAtRef = React.useRef(0);
    const lastSavedAtRef = React.useRef(0);
    const lastRemoteAtRef = React.useRef(0);
    const hydratedRef = React.useRef(false);
    const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const saveSignatureRef = React.useRef('');

    const draft = state?.bootstrap?.draft ?? null;
    const available = enabled && state?.availability === 'available' && controller !== null;

    const markLocalEdit = React.useCallback(() => {
        const at = Math.max(Date.now(), lastRemoteAtRef.current + 1);
        lastLocalEditAtRef.current = at;
    }, []);

    // Adopt the stored draft (first load) and later remote edits when they are newer than ours.
    React.useEffect(() => {
        if (!available || !state?.bootstrap) return;
        const incoming = draft;
        const at = incoming?.updatedAt ?? 0;
        if (incoming === null) {
            hydratedRef.current = true;
            return;
        }
        if (at <= lastRemoteAtRef.current) return;
        if (!hydratedRef.current) {
            hydratedRef.current = true;
            lastRemoteAtRef.current = at;
            if (incoming.value) {
                if (incoming.value.text !== valueRef.current) {
                    onChangeRef.current(incoming.value.text);
                }
                onRemoteModeRef.current?.(incoming.value);
            }
            return;
        }
        if (at <= lastLocalEditAtRef.current) {
            // The host echoed an older key or another device wrote with an older stamp; keep what
            // is being typed here.
            lastRemoteAtRef.current = at;
            return;
        }
        lastRemoteAtRef.current = at;
        if (incoming.value) {
            if (incoming.value.text !== valueRef.current) {
                onChangeRef.current(incoming.value.text);
            }
            onRemoteModeRef.current?.(incoming.value);
        } else if (valueRef.current.length > 0) {
            onChangeRef.current('');
        }
    }, [available, state?.bootstrap, draft, state?.availability, controller]);

    // Persist after a short pause whenever a local edit changed the text or selected mode.
    React.useEffect(() => {
        if (!available || !controller) return;
        if (lastLocalEditAtRef.current <= lastSavedAtRef.current) return;
        const signature = JSON.stringify({ text: value, ...mode });
        if (signature === saveSignatureRef.current) return;
        const pendingEditAt = lastLocalEditAtRef.current;
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
            timerRef.current = null;
            if (!available || !controller) return;
            if (lastLocalEditAtRef.current !== pendingEditAt) return;
            const stamp = Math.max(lastLocalEditAtRef.current, Date.now(), lastRemoteAtRef.current + 1);
            const currentMode = modeRef.current;
            const nextDraft: AgentWireDraftValue = {
                text: valueRef.current,
                providerId: currentMode.providerId,
                modelId: currentMode.modelId,
                effort: currentMode.effort,
                serviceTier: currentMode.serviceTier,
                permissionMode: currentMode.permissionMode,
            };
            lastSavedAtRef.current = stamp;
            lastRemoteAtRef.current = stamp;
            saveSignatureRef.current = JSON.stringify({ text: nextDraft.text, ...modeRef.current });
            void controller.saveDraft(nextDraft, stamp).catch((error) => {
                log.log(`📝 Happy Harness draft save failed for ${sessionId.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`);
            });
        }, DRAFT_SAVE_DEBOUNCE_MS);
        return () => {
            if (timerRef.current) {
                clearTimeout(timerRef.current);
                timerRef.current = null;
            }
        };
    }, [available, controller, value, mode, sessionId]);

    return { markLocalEdit };
}
