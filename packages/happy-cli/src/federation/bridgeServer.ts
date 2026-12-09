/**
 * The daemon's loopback side of the bridge <-> federation seam.
 *
 * The bridge is a detached process and has no credentials, no relay address and no trust store. It
 * gets exactly two things from here: the remote roster `list_peers` should merge, and an outbound
 * funnel for a message whose target lives on another daemon. The token is in a 0600 file, the
 * listener is on loopback, and the bridge re-reads the file after a daemon restart.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { logger } from '@/ui/logger';
import { writeFileAtomic } from '@/bridge/store';
import { bridgeRpcFile, federationDir } from './paths';

const MAX_BODY_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

export type BridgeFederationRpc = {
    listRemotePeers: () => unknown;
    outbound: (body: unknown) => Promise<{ status: number; body: unknown }>;
};

export type BridgeFederationServer = {
    port: number;
    token: string;
    stop: () => Promise<void>;
};

export async function startBridgeFederationServer(
    rpc: BridgeFederationRpc,
): Promise<BridgeFederationServer> {
    const token = randomBytes(32).toString('base64url');
    const server = createServer((req, res) => {
        void handle(req, res, token, rpc).catch((error) => {
            logger.warn('[federation] bridge RPC failed', { error: String(error) });
            if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (server.address() as AddressInfo).port;

    mkdirSync(federationDir(), { recursive: true });
    writeFileAtomic(bridgeRpcFile(), JSON.stringify({ v: 1, port, token, pid: process.pid }, null, 2));
    try {
        chmodSync(bridgeRpcFile(), 0o600);
    } catch {
        // The atomic writer already used 0600 on most platforms; this is belt and braces.
    }
    logger.debug(`[federation] bridge RPC listening on 127.0.0.1:${port}`);

    return {
        port,
        token,
        stop: async () => {
            server.closeAllConnections?.();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            try {
                if (existsSync(bridgeRpcFile())) unlinkSync(bridgeRpcFile());
            } catch {
                // Best effort; the next daemon start overwrites it.
            }
        },
    };
}

async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    token: string,
    rpc: BridgeFederationRpc,
): Promise<void> {
    const header = req.headers['x-happy-federation-token'];
    if (typeof header !== 'string' || header !== token) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
    }
    const url = new URL(req.url ?? '/', 'http://federation.invalid');
    if (req.method === 'GET' && url.pathname === '/peers') {
        sendJson(res, 200, { peers: rpc.listRemotePeers() });
        return;
    }
    if (req.method === 'POST' && url.pathname === '/outbound') {
        const body = await readBody(req);
        const answer = await rpc.outbound(body);
        sendJson(res, answer.status, answer.body);
        return;
    }
    sendJson(res, 404, { error: 'not found' });
}

function readBody(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error('request body timed out'));
            req.destroy();
        }, REQUEST_TIMEOUT_MS);
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                clearTimeout(timer);
                reject(new Error('request body too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            clearTimeout(timer);
            const raw = Buffer.concat(chunks).toString('utf8');
            if (!raw) return resolve(null);
            try {
                resolve(JSON.parse(raw));
            } catch {
                resolve(null);
            }
        });
        req.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
}
