import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findLastModelFallbackInTranscript } from './modelFallbackBackfill';

const dirs: string[] = [];

async function transcript(lines: string[]): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'happy-fallback-'));
    dirs.push(dir);
    const file = join(dir, 'session.jsonl');
    await writeFile(file, lines.join('\n'));
    return file;
}

afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('findLastModelFallbackInTranscript', () => {
    it('returns the last safeguard fallback under either field spelling', async () => {
        const file = await transcript([
            JSON.stringify({ type: 'user', message: { content: 'hello' } }),
            JSON.stringify({
                type: 'system',
                subtype: 'model_refusal_fallback',
                original_model: 'claude-opus-5-5',
                fallback_model: 'claude-opus-4-8',
                scope: 'session',
            }),
            'not json but mentions model_refusal_fallback',
            JSON.stringify({
                type: 'system',
                subtype: 'model_refusal_fallback',
                originalModel: 'claude-fable-5-1',
                fallbackModel: 'claude-opus-5',
                scope: 'message',
            }),
            JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5' } }),
        ]);

        expect(await findLastModelFallbackInTranscript(file)).toEqual({
            originalModel: 'claude-fable-5-1',
            fallbackModel: 'claude-opus-5',
            scope: 'message',
        });
    });

    it('ignores fallback-shaped records that are not system events', async () => {
        const file = await transcript([
            JSON.stringify({
                type: 'assistant',
                subtype: 'model_refusal_fallback',
                original_model: 'a',
                fallback_model: 'b',
            }),
        ]);
        expect(await findLastModelFallbackInTranscript(file)).toBeUndefined();
    });

    it('returns undefined when the transcript has no fallback', async () => {
        const file = await transcript([JSON.stringify({ type: 'user' })]);
        expect(await findLastModelFallbackInTranscript(file)).toBeUndefined();
    });
});
