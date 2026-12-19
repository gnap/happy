import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeSidecarFrame, encodeSidecarFrame, type SidecarFrame } from './sidecar';

const cliPath = fileURLToPath(new URL('../../dist/index.mjs', import.meta.url));

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

describe('sidecar restart safety', () => {
    it('leaves detached spawned sessions running when the sidecar exits', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-sidecar-restart-'));
        const socketPath = join(home, 'sidecar.sock');
        const frames: SidecarFrame[] = [];
        const state: { connection: Socket | null } = { connection: null };
        const server = createServer((socket) => {
            state.connection = socket;
            socket.setEncoding('utf8');
            let buffer = '';
            socket.on('data', (chunk: string) => {
                buffer += chunk;
                for (;;) {
                    const at = buffer.indexOf('\n');
                    if (at === -1) break;
                    const frame = decodeSidecarFrame(buffer.slice(0, at));
                    buffer = buffer.slice(at + 1);
                    if (frame) frames.push(frame);
                }
            });
        });
        await new Promise<void>((resolve) => server.listen(socketPath, resolve));
        const { DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING: _remote, ...env } = process.env;
        const sidecar = spawn(process.execPath, [cliPath, 'daemon', 'sidecar'], {
            env: { ...env, HAPPY_HOME_DIR: home },
            stdio: 'ignore',
        });
        let childPid: number | undefined;
        try {
            const deadline = Date.now() + 8_000;
            while (frames.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
            expect(frames.some((frame) => frame.t === 'hello')).toBe(true);
            expect(state.connection).not.toBeNull();
            state.connection!.write(encodeSidecarFrame({
                t: 'spawn',
                requestId: 'spawn-1',
                sessionId: 'session-1',
                cwd: home,
                argv: ['/bin/sleep', '30'],
            }));
            const spawnDeadline = Date.now() + 8_000;
            while (!frames.some((frame) => frame.t === 'spawned') && Date.now() < spawnDeadline) {
                await new Promise((r) => setTimeout(r, 50));
            }
            const spawned = frames.find((frame) => frame.t === 'spawned') as { pid?: number } | undefined;
            childPid = spawned?.pid;
            expect(childPid).toEqual(expect.any(Number));
            expect(isAlive(childPid!)).toBe(true);

            sidecar.kill('SIGTERM');
            await new Promise<void>((resolve) => sidecar.once('exit', () => resolve()));
            await new Promise((r) => setTimeout(r, 100));
            expect(isAlive(childPid!)).toBe(true);
        } finally {
            if (childPid && isAlive(childPid)) {
                try { process.kill(childPid, 'SIGKILL'); } catch { /* gone */ }
            }
            if (sidecar.exitCode === null) sidecar.kill('SIGKILL');
            state.connection?.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            rmSync(home, { recursive: true, force: true });
        }
    }, 20_000);
});
