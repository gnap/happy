import type {
    SessionEnvelope,
    SessionEvent,
    SessionInferenceUsage,
} from '@slopus/happy-wire';

/**
 * The subset of the session protocol a strict reader (the native iOS client) accepts.
 *
 * The wire schema allows structured tool results and optional usage counts. The native
 * reader predates those extensions: it requires `input_tokens`/`output_tokens` on any
 * top-level usage and decodes `tool-call-end.result` as `String?`. This normalizer keeps
 * our richer producer model while emitting a shape every current reader can decode:
 *
 * - missing token counts become 0;
 * - a non-string tool result is JSON-encoded and marked with `resultEncoding: 'json'`;
 * - our App parses the marker back into the structured value.
 *
 * Set `HAPPY_SESSION_WIRE_COMPAT=off` to restore the pre-compat output for one release.
 */
export function isSessionWireCompatEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    const raw = (env.HAPPY_SESSION_WIRE_COMPAT ?? 'native').trim().toLowerCase();
    return !(raw === '0' || raw === 'off' || raw === 'false' || raw === 'no');
}

function withUsageCounts(usage: SessionInferenceUsage): SessionInferenceUsage {
    return {
        ...usage,
        input_tokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
        output_tokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
    };
}

export function sessionEnvelopeForWire(
    envelope: SessionEnvelope,
    enabled: boolean = isSessionWireCompatEnabled(),
): SessionEnvelope {
    if (!enabled) {
        return envelope;
    }

    let next = envelope;
    if (envelope.usage) {
        next = { ...next, usage: withUsageCounts(envelope.usage) };
    }

    if (envelope.ev.t === 'tool-call-end') {
        const ev = envelope.ev as { result?: unknown };
        if (ev.result !== undefined && typeof ev.result !== 'string') {
            next = {
                ...next,
                ev: {
                    ...envelope.ev,
                    result: JSON.stringify(ev.result),
                    resultEncoding: 'json',
                } as SessionEvent,
            };
        }
    }

    return next;
}
