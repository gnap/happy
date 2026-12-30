import { describe, expect, it } from 'vitest';
import { rosterAnswersFromRelayDirectory, selectRelayRosterEndpoints } from './relayRoster';

const endpoint = (machineId: string, baseUrl: string) => ({ machineId, baseUrl });

describe('selectRelayRosterEndpoints', () => {
    it('asks only machines the relay is holding when the directory knows any', () => {
        const endpoints = [
            endpoint('live-a', 'https://relay/r/a'),
            endpoint('stale-a', 'https://relay/r/stale-a'),
            endpoint('live-b', 'https://relay/r/b'),
        ];
        expect(selectRelayRosterEndpoints(endpoints, new Set(['live-a', 'live-b'])).map((item) => item.machineId))
            .toEqual(['live-a', 'live-b']);
    });

    it('falls back to every stored route when the directory is empty', () => {
        const endpoints = [
            endpoint('a', 'https://relay/r/a'),
            endpoint('b', 'https://relay/r/b'),
        ];
        expect(selectRelayRosterEndpoints(endpoints, new Set()).map((item) => item.machineId))
            .toEqual(['a', 'b']);
    });

    it('asks a shared relay tag only once', () => {
        const endpoints = [
            endpoint('old-machine-id', 'https://relay/r/shared'),
            endpoint('other', 'https://relay/r/other'),
            endpoint('new-machine-id', 'https://relay/r/shared'),
        ];
        expect(selectRelayRosterEndpoints(endpoints, new Set()).map((item) => item.machineId))
            .toEqual(['old-machine-id', 'other']);
    });
});


describe('rosterAnswersFromRelayDirectory', () => {
    const summary = (id: string, extra: Record<string, unknown> = {}) => ({
        happySessionId: id,
        directory: '/tmp',
        agent: 'claude',
        startedBy: 'g',
        isAlive: true,
        ...extra,
    });

    it('turns published directory summaries into immediate relay roster answers', () => {
        const answers = rosterAnswersFromRelayDirectory(
            {
                m1: {
                    machineId: 'm1',
                    tag: 'tag-a',
                    sessions: [summary('s1'), summary('s2', { sessionUid: 'uid-2' })] as any,
                    at: 1,
                },
                old: {
                    machineId: 'old',
                    tag: 'tag-old',
                    sessions: [],
                    at: 1,
                },
            },
            { m1: { baseUrl: 'https://relay/r/a' } },
            {},
            {},
        );

        expect(answers).toEqual([{
            machineId: 'm1',
            via: 'relay',
            baseUrl: 'https://relay/r/a',
            sessions: [summary('s1'), summary('s2', { sessionUid: 'uid-2' })],
        }]);
    });

    it('drops sessions already deleted and leaves a machine with no remaining rows to the direct read', () => {
        const answers = rosterAnswersFromRelayDirectory(
            {
                m1: {
                    machineId: 'm1',
                    tag: 'tag-a',
                    sessions: [
                        summary('deleted'),
                        summary('gone-by-uid', { sessionUid: 'uid-gone' }),
                        summary('kept'),
                    ] as any,
                    at: 1,
                },
                m2: {
                    machineId: 'm2',
                    tag: 'tag-b',
                    sessions: [summary('deleted')] as any,
                    at: 1,
                },
            },
            {},
            { deleted: 1 },
            { 'uid-gone': 1 },
        );

        expect(answers.map((answer) => [answer.machineId, answer.sessions.map((session) => session.happySessionId)]))
            .toEqual([['m1', ['kept']]]);
    });
});
