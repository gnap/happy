import { useCallback, useEffect, useRef } from 'react';
import { runOnJS, useFrameCallback, useSharedValue } from 'react-native-reanimated';
import { useLocalSetting } from '@/sync/storage';
import { log } from '@/log';

/**
 * How many frame intervals a report covers.
 *
 * The windows used to grow for the life of the chat and were copied and sorted every 3 s; the
 * Hermes profile of a 57 s run showed `arrayPrototypeSort` under `reportFrameWindow` as the
 * largest app-level self-time (515 ms) — the measurement was competing with the thing it
 * measured. A rolling window of 600 frames (~10 s) is enough to see a scroll, and sorting it is
 * cheap.
 */
const WINDOW_FRAMES = 600;

function createFrameWindow() {
    const values: number[] = [];
    let cursor = 0;
    return {
        push(value: number): void {
            if (values.length < WINDOW_FRAMES) {
                values.push(value);
            } else {
                values[cursor] = value;
                cursor = (cursor + 1) % WINDOW_FRAMES;
            }
        },
        snapshot(): number[] {
            if (values.length < WINDOW_FRAMES) return values.slice();
            return [...values.slice(cursor), ...values.slice(0, cursor)];
        },
        clear(): void {
            values.length = 0;
            cursor = 0;
        },
    };
}

/** One line for the current rolling window: p50/p95, max since start, and dropped frames. */
function reportFrameWindow(
    label: 'frameProbe' | 'uiFrameProbe',
    sessionId: string,
    intervals: number[],
    startedAt: number,
    now: number,
    max: number,
    maxAtMs: number,
): void {
    if (intervals.length === 0) return;
    const sorted = [...intervals].sort((a, b) => a - b);
    const percentile = (p: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
    const dropped = intervals.filter((value) => value > (1000 / 60) * 2).length;
    log.log(
        `📈 ${label} ${sessionId}: elapsed=${Math.round(now - startedAt)}ms ` +
        `frames=${intervals.length} p50=${percentile(50).toFixed(1)} p95=${percentile(95).toFixed(1)} ` +
        `max=${max.toFixed(1)}${maxAtMs > 0 ? ` maxAt=${Math.round(maxAtMs)}` : ''} ` +
        `dropped=${dropped} ratio=${(dropped / intervals.length).toFixed(3)}`
    );
}

/**
 * Dev-only frame pacing for the native performance lane.
 *
 * Two signals, because they answer different questions:
 *
 * - `frameProbe` is a JS `requestAnimationFrame` loop. It shows how the JS thread schedules
 *   frames, which is what scroll handlers and list row rendering compete for.
 * - `uiFrameProbe` is Reanimated's `useFrameCallback`, which runs on the UI thread's frame
 *   registry. It keeps sampling while JS is blocked, so a pure UI-thread hitch is visible here
 *   even when the JS timer is quiet.
 *
 * Off unless the developer turns on Settings → Developer Tools → Frame Probe. The iOS perf flow
 * turns it on before opening the large session, then reads both lines from the Metro log.
 */
export function useChatFrameProbe(sessionId: string): void {
    const enabled = useLocalSetting('perfFrameProbe');

    // --- JS-scheduled frames -----------------------------------------------------------------
    useEffect(() => {
        if (!enabled) return;
        log.log(`📈 frameProbe started ${sessionId}`);
        const startedAt = performance.now();
        const window = createFrameWindow();
        let lastReportAt = startedAt;
        let lastFrameAt = startedAt;
        let max = 0;
        let maxAt = 0;
        let running = true;

        const tick = (now: number) => {
            if (!running) return;
            const interval = now - lastFrameAt;
            lastFrameAt = now;
            if (interval > 0) {
                window.push(interval);
                if (interval > max) {
                    max = interval;
                    maxAt = now - startedAt;
                }
            }
            if (now - lastReportAt >= 3_000) {
                reportFrameWindow('frameProbe', sessionId, window.snapshot(), startedAt, now, max, maxAt);
                lastReportAt = now;
            }
            requestAnimationFrame(tick);
        };

        const handle = requestAnimationFrame(tick);
        return () => {
            running = false;
            cancelAnimationFrame(handle);
            reportFrameWindow('frameProbe', sessionId, window.snapshot(), startedAt, performance.now(), max, maxAt);
        };
    }, [enabled, sessionId]);

    // --- UI-thread frames ---------------------------------------------------------------------
    const uiWindow = useRef(createFrameWindow());
    const uiStartedAt = useRef(0);
    const uiLastReportAt = useRef(0);
    const uiMax = useRef(0);
    const uiMaxAt = useRef(0);
    const batch = useSharedValue<number[]>([]);

    const consumeUiFrames = useCallback((frames: number[]) => {
        if (frames.length === 0) return;
        const now = performance.now();
        for (const frame of frames) {
            uiWindow.current.push(frame);
            if (frame > uiMax.current) {
                uiMax.current = frame;
                // Batched at the JS hop, so this is the report time rather than the exact frame;
                // enough to say roughly when the UI hitch happened.
                uiMaxAt.current = now - uiStartedAt.current;
            }
        }
        if (now - uiLastReportAt.current >= 3_000) {
            reportFrameWindow('uiFrameProbe', sessionId, uiWindow.current.snapshot(), uiStartedAt.current, now, uiMax.current, uiMaxAt.current);
            uiLastReportAt.current = now;
        }
    }, [sessionId]);

    const frameCallback = useFrameCallback((frameInfo) => {
        'worklet';
        const delta = frameInfo.timeSincePreviousFrame;
        if (delta === null) return;
        const next = [...batch.value, delta];
        if (next.length >= 30) {
            batch.value = [];
            runOnJS(consumeUiFrames)(next);
        } else {
            batch.value = next;
        }
    }, false);
    const frameCallbackRef = useRef(frameCallback);
    frameCallbackRef.current = frameCallback;

    useEffect(() => {
        if (!enabled) return;
        log.log(`📈 uiFrameProbe started ${sessionId}`);
        uiStartedAt.current = performance.now();
        uiLastReportAt.current = uiStartedAt.current;
        uiWindow.current = createFrameWindow();
        uiMax.current = 0;
        uiMaxAt.current = 0;
        batch.value = [];
        frameCallbackRef.current.setActive(true);
        return () => {
            frameCallbackRef.current.setActive(false);
            reportFrameWindow('uiFrameProbe', sessionId, uiWindow.current.snapshot(), uiStartedAt.current, performance.now(), uiMax.current, uiMaxAt.current);
        };
    }, [enabled, sessionId, batch]);
}
