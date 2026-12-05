/**
 * The user message's own metadata, wherever the queue wrapped it.
 *
 * A prompt pushed from the App travels as `{ meta: message.meta, files }` so the launcher can
 * hand files to the SDK; cron/bridge pushes carry their metadata directly. Reading `appMessageId`
 * or `origin` off the wrapper is why those values read `none` and why queued prompts never got
 * their state events.
 */
export function queueMetaOf(meta: unknown): Record<string, unknown> | undefined {
    if (!meta || typeof meta !== 'object') return undefined;
    const wrapper = meta as { meta?: unknown };
    if (wrapper.meta && typeof wrapper.meta === 'object') {
        return wrapper.meta as Record<string, unknown>;
    }
    return meta as Record<string, unknown>;
}

