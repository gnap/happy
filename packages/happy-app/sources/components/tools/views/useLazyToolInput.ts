import { useEffect, useRef, useState, useCallback } from 'react';
import { useLocalSetting } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { ToolCall } from '@/sync/typesMessage';
import { hasLazyResultMarker } from './toolResult';

export type LazyToolInputState = {
    /** Full args once loaded, the compact copy while loading / on error. */
    resolvedInput: Record<string, unknown>;
    /** Full result once loaded; undefined means the tool's compact result is all there is. */
    resolvedResult: unknown;
    loading: boolean;
    error: string | null;
    retry: () => void;
};

function hasLazyResult(tool: ToolCall): boolean {
    return hasLazyResultMarker(tool.result);
}

/**
 * Hook for lazy-loading full tool content (input args and/or result) via RPC.
 *
 * The CLI keeps large tool inputs and results out of the message stream: it persists them beside
 * the session's working tree, leaves a compact preview in the envelope and marks it. Opening the
 * detail view is the one moment the rest is fetched, and it stays here — in the view that asked
 * for it. Writing it back into the message store (and from there into the message cache) would put
 * the payload back into every page, cold load and render the truncation just removed it from; the
 * next open fetches again, which is cheap next to carrying it forever.
 */
export function useLazyToolInput(
    tool: ToolCall,
    sessionId?: string,
    _messageId?: string,
): LazyToolInputState {
    const lazyEnabled = useLocalSetting('lazyLoadToolContent');
    const isLazyInput = tool.lazyContent === true;
    const isLazyResult = hasLazyResult(tool);
    const callId = tool.callId;
    const shouldFetch = (isLazyInput || isLazyResult) && lazyEnabled && !!sessionId && !!callId;

    const [loading, setLoading] = useState(shouldFetch);
    const [error, setError] = useState<string | null>(null);
    const [loaded, setLoaded] = useState<{ input?: Record<string, unknown>; result?: unknown } | null>(null);
    const fetchedRef = useRef(false);

    const fetch = useCallback(async () => {
        if (!shouldFetch) return;
        setLoading(true);
        setError(null);
        try {
            // The machine's own copy first (LAN or relay), then the server: the detail view must open
            // when the server is the channel that is missing.
            const rpcResult = await sync.getToolCallFullContent(sessionId!, callId!);
            if (rpcResult.success && (rpcResult.args || rpcResult.result !== undefined)) {
                setLoaded({
                    ...(rpcResult.args ? { input: rpcResult.args } : {}),
                    ...(rpcResult.result !== undefined ? { result: rpcResult.result } : {}),
                });
            } else {
                setError(rpcResult.error ?? 'Failed to load full content');
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setLoading(false);
        }
    }, [shouldFetch, sessionId, callId]);

    useEffect(() => {
        if (shouldFetch && !fetchedRef.current) {
            fetchedRef.current = true;
            fetch();
        }
    }, [shouldFetch, fetch]);

    return {
        resolvedInput: loaded?.input ?? (tool.input as Record<string, unknown>),
        resolvedResult: loaded && Object.prototype.hasOwnProperty.call(loaded, 'result')
            ? loaded.result
            : undefined,
        loading,
        error,
        retry: fetch,
    };
}
