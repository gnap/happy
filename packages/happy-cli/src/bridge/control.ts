/**
 * The CLI's side of the bridge: where it is, what it knows, and how to stop it.
 *
 * The control socket is the only channel here. It is 0600 and owned by the bridge, so the CLI
 * needs no token; the state file only supplies the path and a pid to sanity-check.
 */

import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { bridgeStateFile } from './paths';
import { isPidAlive } from './registry';
import { BRIDGE_PROTOCOL_VERSION, type BridgeMessage, type BridgePeerView, type BridgeState, type BridgeStatus } from './types';

/** The running bridge, or null when there is none (missing, stale or dead). */
export function readBridgeState(): BridgeState | null {
    if (!existsSync(bridgeStateFile())) return null;
    try {
        const parsed = JSON.parse(readFileSync(bridgeStateFile(), 'utf8')) as Partial<BridgeState>;
        if (typeof parsed.pid !== 'number' || typeof parsed.port !== 'number' || typeof parsed.socketPath !== 'string') {
            return null;
        }
        if (!isPidAlive(parsed.pid)) return null;
        return {
            pid: parsed.pid,
            port: parsed.port,
            socketPath: parsed.socketPath,
            startedAt: typeof parsed.startedAt === 'number' ? parsed.startedAt : 0,
            version: typeof parsed.version === 'string' ? parsed.version : 'unknown',
            protocol: typeof parsed.protocol === 'number' ? parsed.protocol : 1,
        };
    } catch {
        return null;
    }
}

/** Polls for a bridge that is starting up. */
export async function waitForBridgeState(timeoutMs = 5_000): Promise<BridgeState | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const state = readBridgeState();
        if (state) return state;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return readBridgeState();
}

export async function bridgeControl<T>(
    state: BridgeState,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const request = http.request({
            socketPath: state.socketPath,
            path,
            method,
            headers: payload
                ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
                : {},
        }, (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
            response.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let parsed: unknown = null;
                try {
                    parsed = raw ? JSON.parse(raw) : null;
                } catch {
                    // A non-JSON body is only reachable from a bug; report the status below.
                }
                const status = response.statusCode ?? 0;
                if (status < 200 || status >= 300) {
                    const message = parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
                        ? (parsed as { error: string }).error
                        : `control request failed: HTTP ${status}`;
                    reject(new Error(message));
                    return;
                }
                resolve(parsed as T);
            });
        });
        request.on('error', reject);
        request.setTimeout(5_000, () => request.destroy(new Error('control request timed out')));
        if (payload) request.write(payload);
        request.end();
    });
}

export type BridgeControlAnswer = { status: number; body: unknown };

/**
 * A control call where the status is part of the answer.
 *
 * Federation needs to distinguish "no such peer" from "the bridge is not running" and from a
 * malformed request; the throwing helper above deliberately collapses those into one string, which
 * is right for the CLI but loses what the daemon has to tell the other machine.
 */
export function bridgeControlRaw(
    state: BridgeState,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
): Promise<BridgeControlAnswer> {
    return new Promise<BridgeControlAnswer>((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const request = http.request({
            socketPath: state.socketPath,
            path,
            method,
            headers: payload
                ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
                : {},
        }, (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
            response.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let parsed: unknown = null;
                try {
                    parsed = raw ? JSON.parse(raw) : null;
                } catch {
                    // The status still tells the caller what happened.
                }
                resolve({ status: response.statusCode ?? 0, body: parsed });
            });
        });
        request.on('error', reject);
        request.setTimeout(10_000, () => request.destroy(new Error('control request timed out')));
        if (payload) request.write(payload);
        request.end();
    });
}

export function bridgeStatus(state: BridgeState): Promise<BridgeStatus> {
    return bridgeControl<BridgeStatus>(state, 'GET', '/status');
}

export function bridgePeers(state: BridgeState): Promise<{ peers: BridgePeerView[] }> {
    return bridgeControl<{ peers: BridgePeerView[] }>(state, 'GET', '/peers');
}

export function bridgeMessages(state: BridgeState, limit = 50): Promise<{ messages: BridgeMessage[] }> {
    return bridgeControl<{ messages: BridgeMessage[] }>(state, 'GET', `/messages?limit=${limit}`);
}

/** Sends SIGTERM and waits for the process to go; the bridge removes its own state file. */
export async function stopBridge(): Promise<{ stopped: boolean; error?: string }> {
    const state = readBridgeState();
    if (!state) return { stopped: false, error: 'Bridge is not running' };

    try {
        process.kill(state.pid, 'SIGTERM');
    } catch (error) {
        return { stopped: false, error: error instanceof Error ? error.message : String(error) };
    }

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
        if (!isPidAlive(state.pid)) return { stopped: true };
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { stopped: false, error: 'Bridge did not stop within 5s' };
}
