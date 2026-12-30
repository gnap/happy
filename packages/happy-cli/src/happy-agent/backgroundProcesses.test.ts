import { describe, expect, it, vi } from 'vitest';
import { HappyHarnessProcessRegistry } from './backgroundProcesses';

describe('HappyHarnessProcessRegistry', () => {
    it('tracks lifecycle, maps agent ids, filters by agent, and emits update details', async () => {
        let now = 100;
        const started: any[] = [];
        const exited: any[] = [];
        const stop = vi.fn(async () => ({ exitCode: 0, endedAt: 250 }));
        const registry = new HappyHarnessProcessRegistry({
            now: () => now,
            resolveAgentId: (raw) => raw === 'internal-main' ? 'session-1' : (raw ?? 'session-1'),
            onStarted: (process) => started.push(process),
            onExited: (process, previousVersion, changes, output) => exited.push({ process, previousVersion, changes, output }),
        });

        registry.started({
            id: 'p1',
            agentIdRaw: 'internal-main',
            command: 'sleep 10',
            startedAt: 100,
            stop,
            readOutput: () => ({ stdout: 'finished-output', stderr: '' }),
        });
        registry.started({ id: 'p2', agentIdRaw: 'child-1', command: 'tail -f', startedAt: 110 });

        expect(started).toHaveLength(2);
        expect(started[0]).toMatchObject({
            id: 'p1',
            agentId: 'session-1',
            command: 'sleep 10',
            status: 'running',
            exitCode: null,
            startedAt: 100,
            endedAt: null,
            version: expect.any(String),
        });
        expect(registry.list('session-1').map((process) => process.id)).toEqual(['p1']);
        expect(registry.list('child-1').map((process) => process.id)).toEqual(['p2']);
        expect(registry.list().map((process) => process.id)).toEqual(['p2', 'p1']);
        expect(registry.runningCount()).toBe(2);
        expect(registry.runningCount('session-1')).toBe(1);

        now = 200;
        const stopped = await registry.stop('p1', 'session-1');
        expect(stop).toHaveBeenCalledTimes(1);
        expect(stopped).toMatchObject({
            id: 'p1',
            status: 'exited',
            exitCode: 0,
            endedAt: 250,
        });
        expect(stopped.version).not.toBe(started[0].version);
        expect(exited).toHaveLength(1);
        expect(exited[0]).toMatchObject({
            previousVersion: started[0].version,
            changes: { status: 'exited', exitCode: 0, endedAt: 250 },
            output: { stdout: 'finished-output', stderr: '' },
        });

        await expect(registry.stop('p1', 'session-1')).resolves.toMatchObject({ status: 'exited' });
        expect(stop).toHaveBeenCalledTimes(1);
        registry.exited({ id: 'p1', exitCode: 1, endedAt: 300 });
        expect(exited).toHaveLength(1);

        registry.exited({ id: 'p2', exitCode: null, endedAt: 220 });
        expect(registry.list('child-1')[0]).toMatchObject({
            status: 'exited',
            exitCode: null,
            endedAt: 220,
        });
        await expect(registry.stop('missing')).rejects.toThrow('Unknown process missing.');
        await expect(registry.stop('p2', 'session-1')).rejects.toThrow('Unknown process p2.');
    });

    it('drops the oldest exited rows when bounded history is exceeded', () => {
        const registry = new HappyHarnessProcessRegistry({ maxProcesses: 2 });
        registry.started({ id: 'p1', agentIdRaw: 'main', command: 'one', startedAt: 1 });
        registry.exited({ id: 'p1', exitCode: 0, endedAt: 2 });
        registry.started({ id: 'p2', agentIdRaw: 'main', command: 'two', startedAt: 3 });
        registry.started({ id: 'p3', agentIdRaw: 'main', command: 'three', startedAt: 4 });
        expect(registry.list('main').map((process) => process.id)).toEqual(['p3', 'p2']);
    });
});
