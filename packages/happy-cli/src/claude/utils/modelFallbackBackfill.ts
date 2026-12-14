import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { readModelRefusalFallback } from './sessionProtocolMapper';

export type TranscriptModelFallback = {
    originalModel: string;
    fallbackModel: string;
    scope?: 'session' | 'message';
};

/**
 * The last safeguard fallback recorded in a Claude transcript.
 *
 * A running session learns a fallback from the SDK event, but a session that already hit one
 * (or was resumed after it) has no event left to observe. The transcript is the durable record:
 * scan it once after the session file is found and treat its last fallback as the session's.
 * Reading is streamed and only lines that mention the subtype are parsed, so a long transcript
 * costs I/O, not JSON work for every line.
 */
export async function findLastModelFallbackInTranscript(
    transcriptPath: string,
): Promise<TranscriptModelFallback | undefined> {
    let last: TranscriptModelFallback | undefined;
    const lines = createInterface({
        input: createReadStream(transcriptPath, { encoding: 'utf8' }),
        crlfDelay: Infinity,
    });
    for await (const line of lines) {
        if (!line.includes('model_refusal_fallback')) {
            continue;
        }
        try {
            const record = JSON.parse(line) as Record<string, unknown>;
            if (record.type !== 'system' || record.subtype !== 'model_refusal_fallback') {
                continue;
            }
            const fallback = readModelRefusalFallback(record);
            if (fallback?.originalModel && fallback.fallbackModel) {
                last = {
                    originalModel: fallback.originalModel,
                    fallbackModel: fallback.fallbackModel,
                    ...(fallback.scope ? { scope: fallback.scope } : {}),
                };
            }
        } catch {
            // A partial/truncated line is not a reason to lose an earlier fallback.
        }
    }
    return last;
}
