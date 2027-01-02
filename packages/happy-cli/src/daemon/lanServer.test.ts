/**
 * The LAN API is exposed to a hostile-ish shared network, so these tests focus on the parts
 * that are easy to get subtly wrong: nonce single-use, the bounded nonce store, and the fact
 * that no mutation route exists. They run against a real server on an ephemeral port with no
 * daemon and no `configuration`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import nacl from 'tweetnacl';
import { startLanServer, lanProofFor, LAN_PROTOCOL_VERSION, type LanHistory, type LanServerHandle, type LanSessionSummary, type LanServerOptions } from './lanServer';
import { accountProofMessage } from './accountProof';
import type { SessionLifecycleResult } from './types';
import type { MachineCapabilitySnapshot, SessionCapabilityView } from './machineCapabilities';

const SECRET = new Uint8Array(32).fill(3);
const WRONG_SECRET = new Uint8Array(32).fill(4);

/**
 * The account, whose key authorises the actions that change something.
 *
 * The machine key is a *transport* credential — every paired device holds it — so a restart is
 * signed by the account instead. A test about what those routes do therefore has to sign like a real
 * caller, which is what `signed` is for; a test about what they refuse can simply not sign.
 */
const ACCOUNT = nacl.sign.keyPair();
const utf8 = (text: string) => new TextEncoder().encode(text);
/** Nonces already spent, so a proof that arrives twice is refused the second time. */
let proofNonces = new Set<string>();
let proofCounter = 0;

/**
 * A request carrying the account's proof of the *action*, which is what the signature covers.
 *
 * The path is not signed any more: it changes with the route a request takes, so the proof names the
 * action and its target instead. The helper still takes the path, because that is how the tests say
 * which action they mean.
 */
function signed(path: string, init: { token?: string; body?: unknown } = {}) {
    const nonce = `nonce-${++proofCounter}`;
    const at = Date.now();
    const isToolContent = path.includes('/tool-content/');
    const isFile = /\/sessions\/[^/?]+\/file(?:\?|$)/.test(path);
    const isFolder = /\/sessions\/[^/?]+\/folder(?:\?|$)/.test(path);
    const isPreview = /\/sessions\/[^/?]+\/preview(?:\?|$)/.test(path);
    const isListing = /\/sessions\/[^/?]+\/listing(?:\?|$)/.test(path);
    const isDiff = /\/sessions\/[^/?]+\/diff(?:\?|$)/.test(path);
    const isSpawn = path === '/lan/spawn';
    const isRpc = path.endsWith('/rpc');
    const isMachine = path === '/lan/machine';
    const isMachineMetadata = path === '/lan/machine/metadata';
    const isMachineRpc = path === '/lan/rpc';
    const isCliProxyStatus = path === '/lan/services/cli-proxy';
    const sessionId = path.split('/sessions/')[1]?.split(/[/?]/)[0] ?? '-';
    // A file's (and a diff's) target is the session and the path it names, which is what the
    // route checks; the path travels in the query string, not the URL path. A preview names its
    // path in the body instead: it is a grant over a tree, and the body is where it is asked for.
    const bodyPath = isPreview && init.body && typeof (init.body as { path?: unknown }).path === 'string'
        ? String((init.body as { path: string }).path)
        : '';
    const queryPath = isFile || isDiff || isFolder || isPreview
        ? (isPreview ? bodyPath : new URLSearchParams(path.split('?')[1]).get('path') ?? '')
        : '';
    let operation = isFile
        ? 'file'
        : isFolder
            ? 'folder'
            : isPreview
                    ? 'preview'
                : isDiff
                    ? 'diff'
                    : isListing
                        ? 'listing'
                        : isToolContent
                            ? 'tool-content'
                            : isMachine
                                ? 'machine'
                                : isSpawn
                                    ? 'spawn'
                                    : path.endsWith('/delete')
                                        ? 'delete'
                                        : path.endsWith('/archive')
                                            ? 'archive'
                                            : path.endsWith('/restart')
                                                ? 'restart'
                                                : path.endsWith('/requirements')
                                                    ? 'requirements'
                                                    : path.startsWith('/lan/services/cli-proxy')
                                                        ? 'cli-proxy'
                                                : isMachineMetadata
                                                    ? 'machine-metadata'
                                                    : isMachineRpc
                                                        ? 'machine-rpc'
                                                        : isRpc
                                                            ? 'rpc'
                                                            : 'control';
    // A spawn has no session: the proof names the directory, which is the part of the request
    // that decides what happens on disk.
    let target = path.startsWith('/lan/services/cli-proxy')
        ? 'cli-proxy'
        : isMachine || isMachineMetadata || isMachineRpc
        ? 'machine-1'
        : isSpawn
            ? (init.body && typeof (init.body as { directory?: unknown }).directory === 'string'
                ? String((init.body as { directory: string }).directory)
                : '-')
            : isFile || isDiff || isFolder || isPreview
                ? `${sessionId}:${queryPath}`
                : isToolContent
                    ? path.split('/tool-content/')[1] ? `${sessionId}:${path.split('/tool-content/')[1]}` : '-'
                    : sessionId;
    if (path === '/v0/memory/assertions') {
        const subjectId = init.body && typeof (init.body as { subjectId?: unknown }).subjectId === 'string'
            ? String((init.body as { subjectId: string }).subjectId).trim()
            : '';
        operation = 'memory-assert';
        target = subjectId || '-';
    } else if (path === '/v0/memory/retract') {
        const assertionId = init.body && typeof (init.body as { assertionId?: unknown }).assertionId === 'string'
            ? String((init.body as { assertionId: string }).assertionId).trim()
            : '';
        operation = 'memory-retract';
        target = assertionId || '-';
    } else if (path === '/v0/memory/entities') {
        const body = init.body && typeof init.body === 'object' ? init.body as { key?: unknown; type?: unknown; name?: unknown } : {};
        const key = typeof body.key === 'string' ? body.key.trim() : '';
        const type = typeof body.type === 'string' ? body.type.trim() : '';
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        operation = 'memory-entity';
        target = key || (type && name ? `${type}:${name}` : '-');
    }
    const message = accountProofMessage({ operation, target, nonce, at, bodyDigest: '' });
    return {
        method: isToolContent || isFile || isFolder || isListing || isDiff || isMachine || isCliProxyStatus ? 'GET' : 'POST',
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        headers: {
            ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
            ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
            'x-happy-proof-nonce': nonce,
            'x-happy-proof-at': String(at),
            'x-happy-proof-signature': Buffer.from(nacl.sign.detached(utf8(message), ACCOUNT.secretKey)).toString('base64'),
        },
    };
}

const SESSIONS: LanSessionSummary[] = [
    { happySessionId: 'sess-1', directory: '/work/repo', agent: 'claude', startedBy: 'daemon', isAlive: true },
];

const HISTORY: LanHistory = {
    tag: 'tag-1',
    dataEncryptionKey: 'WRAPPED-KEY',
    entries: [{ id: 'id-1', localId: 'local-1', dir: 'out', at: 1, c: 'CIPHER-1' }],
    cursor: '0:1',
    older: '0:0',
    hasNewer: false,
    hasOlder: false,
    reset: false,
};
/** Mutable so a test can simulate a session whose history this machine does not have. */
let history: LanHistory | null = HISTORY;
/** What the route passed down, so the anchor plumbing can be asserted rather than assumed. */
let lastQuery: { since?: string; before?: string; maxEntries?: number; subagent?: string } | undefined;
/** A machine's sub-agent listing, when the test wired one. */
let subagentsHandler: ((address: { sessionId?: string; tag?: string }) => {
    subagent: string;
    taskCall?: string;
    entries: number;
    firstAt: number;
    lastAt: number;
}[] | null) | undefined;
/** How the route named the session, so the two addresses can be told apart. */
let lastAddress: { sessionId?: string; tag?: string } | undefined;
/** How the sub-agent listing route named the session. */
let lastSubagentsAddress: { sessionId?: string; tag?: string } | undefined;
/** Messages the socket handed to the daemon, in order. */
let sent: { sessionId: string; localId: string; content: string }[] = [];
/** Sessions the restart route asked to restart. */
let restarted: string[] = [];
/** Control calls the route forwarded, in order. */
let controlled: { sessionId: string; method: string; params: string }[] = [];
let rpcHandler: ((args: { sessionId: string; method: string; params: string }) => Promise<{ ok: boolean; result?: unknown; error?: string; reason?: 'absent' | 'timeout' | 'error' }>) | undefined;
const rpcCalls: { sessionId: string; method: string; params: string }[] = [];
/** Whether the wired daemon claims a live session for the id it is handed. */
let liveSessions: Set<string> = new Set(['sess-1']);
/** The daemon's lifecycle log, as the route reads it. */
let lifecycleEntries: { rev: number; op: string; tag: string }[] = [];
/** The full tool payload this machine can read; unset by default, like a daemon from before the route. */
let toolContentHandler: ((args: { sessionId: string; callId: string }) => Promise<{ args?: unknown; result?: unknown } | null>) | undefined;
/** The file this machine can serve; unset by default, like a daemon from before the route. */
let sessionFileHandler: ((args: { sessionId: string; path: string }) => Promise<{ bytes: Buffer; name: string; mime: string } | { error: 'too-large'; size: number } | { error: 'is-directory' } | null>) | undefined;
/** A directory packed for download; unset by default, like a daemon from before the route. */
let sessionFolderHandler: ((args: { sessionId: string; path: string }) => { stream: NodeJS.ReadableStream; name: string } | null) | undefined;
/** Preview capabilities; unset by default, like a daemon from before the routes. */
let previewGrantHandler: ((args: { sessionId: string; path: string }) => { token: string; expiresAt: number } | null) | undefined;
let previewFileHandler: ((args: { token: string; path: string }) => { bytes: Buffer; name: string; mime: string } | null) | undefined;
/** The listing this machine can produce; unset by default, like a daemon from before the route. */
let sessionListingHandler: ((args: { sessionId: string }) => Promise<{ gitRepo: boolean; gitStatus: string; gitDiff: string; files: string; filesTruncated?: boolean } | null>) | undefined;
/** One file's diff; unset by default, like a daemon from before the route. */
let sessionDiffHandler: ((args: { sessionId: string; path: string }) => Promise<{ diff: string } | null>) | undefined;
/** Left unset by default, which is how a daemon that predates the route behaves. */
let restartHandler: ((
    sessionId: string,
    sandboxConfig?: unknown,
    requiresDesktop?: boolean,
    expectGeneration?: number,
    mode?: 'wait' | 'accept',
) => Promise<{
    success: boolean;
    newSessionId?: string;
    error?: string;
    accepted?: boolean;
    stage?: string;
    ref?: string;
    generation?: number;
    phase?: string;
}>) | undefined;
/** One would-be spawn; unset by default, like a daemon from before the route. */
let spawnHandler: LanServerOptions['spawnSession'];
/** Sessions a route was asked to act on, in order. Unset by default, like restart. */
let deleted: string[] = [];
let archived: string[] = [];
let deleteHandler: ((sessionId: string) => SessionLifecycleResult) | undefined;
let archiveHandler: ((sessionId: string) => SessionLifecycleResult) | undefined;
let requirementsHandler: LanServerOptions['updateSessionRequirements'];
let cliProxyService: LanServerOptions['cliProxyService'];

let server: LanServerHandle | null = null;
const CAPABILITY_SNAPSHOT: MachineCapabilitySnapshot = {
    revision: 7,
    capabilities: [{
        id: 'gui',
        version: 1,
        kind: 'session-runtime',
        state: 'available',
        providers: [{ providerId: 'sidecar:gui:501', providerKind: 'sidecar', state: 'available' }],
    }],
};
/** Capability projection wired by tests; unset by default, like an older daemon. */
let capabilitySnapshot: MachineCapabilitySnapshot | undefined;
/** What a socket reader should be handed on connect; mutable so one test can set it. */
let snapshot: Array<{ event: 'update' | 'ephemeral'; payload: unknown }> = [];
let snapshotKnownSeen: unknown;
let memoryHandler: LanServerOptions['memory'];
/** The machine record served by `/lan/machine`; unset by default, like a daemon from before the route. */
let machineInfo: LanServerOptions['getMachine'];
/** Machine metadata updates from an App's own channel; unset by default. */
let machineMetadataHandler: LanServerOptions['onMachineMetadataUpdate'];
/** Forwarded machine-scoped RPCs; unset by default, like a daemon from before the route. */
let machineRpcHandler: LanServerOptions['onMachineRpc'];
/** Happy Harness Agent API requests forwarded to the session process; unset by default. */
let agentApiHandler: LanServerOptions['onAgentApiRequest'];

async function start(limits?: Parameters<typeof startLanServer>[0]['limits']) {
    server = await startLanServer({
        secret: SECRET,
        machineId: 'machine-1',
        accountFingerprint: 'acct-fingerprint',
        getSessions: () => SESSIONS,
        ...(capabilitySnapshot ? { getCapabilities: () => capabilitySnapshot! } : {}),
        ...(machineInfo ? { getMachine: machineInfo } : {}),
        ...(machineMetadataHandler ? { onMachineMetadataUpdate: machineMetadataHandler } : {}),
        ...(machineRpcHandler ? { onMachineRpc: machineRpcHandler } : {}),
        ...(agentApiHandler ? { onAgentApiRequest: (input) => agentApiHandler!(input) } : {}),
        ...(memoryHandler ? { memory: memoryHandler } : {}),
        getHistory: (address, query) => {
            lastQuery = query;
            lastAddress = address;
            return history;
        },
        ...(subagentsHandler ? { listSubagents: subagentsHandler } : {}),
        onSend: (message) => {
            sent.push(message);
        },
        // Only when a test asked for it: a daemon without the handler is a daemon from before the
        // route existed, and the 404 it answers is what sends a caller to the server instead.
        // The fixture answers with the legacy shape; these tests pin that the route passes a
        // handler's answer through unchanged, so the adapter must not add fields. It forwards
        // every argument so the request fields can be observed.
        ...(requirementsHandler ? { updateSessionRequirements: requirementsHandler } : {}),
        ...(cliProxyService ? { cliProxyService } : {}),
        ...(restartHandler
            ? {
                restartSession: ((
                    sessionId: string,
                    sandboxConfig?: unknown,
                    requiresDesktop?: boolean,
                    expectGeneration?: number,
                    mode?: 'wait' | 'accept',
                ) => restartHandler!(sessionId, sandboxConfig, requiresDesktop, expectGeneration, mode)) as NonNullable<LanServerOptions['restartSession']>,
            }
            : {}),
        ...(spawnHandler ? { spawnSession: spawnHandler } : {}),
        ...(deleteHandler ? { deleteSession: deleteHandler } : {}),
        ...(archiveHandler ? { archiveSession: archiveHandler } : {}),
        ...(toolContentHandler ? { getToolContent: toolContentHandler } : {}),
        ...(sessionFileHandler ? { getSessionFile: sessionFileHandler } : {}),
        ...(sessionFolderHandler ? { getSessionFolder: sessionFolderHandler } : {}),
        ...(previewGrantHandler ? { createPreview: previewGrantHandler } : {}),
        ...(previewFileHandler ? { readPreviewFile: previewFileHandler } : {}),
        ...(sessionListingHandler ? { getSessionListing: sessionListingHandler } : {}),
        ...(sessionDiffHandler ? { getSessionDiff: sessionDiffHandler } : {}),
        ...(rpcHandler ? { onSessionRpc: (args) => { rpcCalls.push(args); return rpcHandler!(args); } } : {}),
        lifecycle: {
            revision: () => lifecycleEntries.length,
            entriesSince: (since: number) => lifecycleEntries.filter((entry) => entry.rev > since),
        },
        onSessionControl: ({ sessionId, method, params }) => {
            if (!liveSessions.has(sessionId)) {
                return false;
            }
            controlled.push({ sessionId, method, params });
            return true;
        },
        getSnapshot: (known) => {
            snapshotKnownSeen = known;
            return snapshot;
        },
        // A daemon that cannot check a proof refuses the routes that need one rather than accepting
        // them on the machine key alone, so the check is part of the surface these tests exercise.
        accountProof: {
            verify: (message, signature) => nacl.sign.detached.verify(utf8(message), Buffer.from(signature, 'base64'), ACCOUNT.publicKey),
            nonceSeen: (nonce) => proofNonces.has(nonce),
            rememberNonce: (nonce) => { proofNonces.add(nonce); },
        },
        host: '127.0.0.1',
        port: 0,
        limits,
    });
    return server;
}

const url = (path: string) => `http://127.0.0.1:${server!.port}${path}`;

async function getChallenge(): Promise<string> {
    const res = await fetch(url('/lan/challenge'), { method: 'POST' });
    expect(res.status).toBe(200);
    return ((await res.json()) as { nonce: string }).nonce;
}

async function redeem(nonce: string, secret: Uint8Array = SECRET) {
    return fetch(url('/lan/session'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nonce, proof: lanProofFor(secret, nonce) }),
    });
}

async function getToken(): Promise<string> {
    const res = await redeem(await getChallenge());
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
}

const authorized = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

afterEach(async () => {
    vi.useRealTimers();
    await server?.stop();
    server = null;
    restarted = [];
    deleted = [];
    archived = [];
    controlled = [];
    rpcCalls.length = 0;
    rpcHandler = undefined;
    liveSessions = new Set(['sess-1']);
    lifecycleEntries = [];
    restartHandler = undefined;
    spawnHandler = undefined;
    deleteHandler = undefined;
    archiveHandler = undefined;
    requirementsHandler = undefined;
    cliProxyService = undefined;
    subagentsHandler = undefined;
    lastSubagentsAddress = undefined;
    lastQuery = undefined;
    lastAddress = undefined;
    toolContentHandler = undefined;
    sessionFileHandler = undefined;
    sessionFolderHandler = undefined;
    previewGrantHandler = undefined;
    previewFileHandler = undefined;
    sessionListingHandler = undefined;
    sessionDiffHandler = undefined;
    proofNonces = new Set();
    memoryHandler = undefined;
    machineInfo = undefined;
    capabilitySnapshot = undefined;
    machineMetadataHandler = undefined;
    machineRpcHandler = undefined;
});

describe('lanServer read-only API', () => {
    it('rejects reads without a token', async () => {
        await start();
        expect((await fetch(url('/lan/sessions'))).status).toBe(401);
        expect((await fetch(url('/lan/identity'))).status).toBe(401);
    });

    it('rejects a malformed or foreign token', async () => {
        await start();
        expect((await fetch(url('/lan/sessions'), authorized('not-a-token'))).status).toBe(401);

        // Structurally valid, but signed with a different secret.
        const token = await getToken();
        const forged = Buffer.from(
            Buffer.from(token, 'base64url').toString('utf8').replace(/\.[^.]+$/, '.deadbeef'),
        ).toString('base64url');
        expect((await fetch(url('/lan/sessions'), authorized(forged))).status).toBe(401);
    });

    it('consumes a nonce even when the proof is wrong, so it cannot be replayed', async () => {
        await start();
        const nonce = await getChallenge();

        expect((await redeem(nonce, WRONG_SECRET)).status).toBe(401);
        // The same nonce is now spent: a correctly-signed retry must also fail.
        expect((await redeem(nonce)).status).toBe(401);
    });

    it('serves identity and the session list to a client that proved possession of the key', async () => {
        await start();
        const token = await getToken();

        const identity = (await (await fetch(url('/lan/identity'), authorized(token))).json()) as {
            v: number;
            machineId: string;
            accountFingerprint: string;
        };
        expect(identity.v).toBe(LAN_PROTOCOL_VERSION);
        expect(identity.machineId).toBe('machine-1');
        expect(identity.accountFingerprint).toBe('acct-fingerprint');

        const body = (await (await fetch(url('/lan/sessions'), authorized(token))).json()) as { sessions: LanSessionSummary[] };
        expect(body.sessions).toEqual(SESSIONS);
    });


    it('serves the machine capability snapshot on its own route and with the roster', async () => {
        capabilitySnapshot = CAPABILITY_SNAPSHOT;
        await start();
        expect((await fetch(url('/lan/capabilities'))).status).toBe(401);

        const token = await getToken();
        const res = await fetch(url('/lan/capabilities'), authorized(token));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ v: LAN_PROTOCOL_VERSION, ...CAPABILITY_SNAPSHOT });

        const roster = await (await fetch(url('/lan/sessions'), authorized(token))).json() as {
            capabilities?: MachineCapabilitySnapshot;
        };
        expect(roster.capabilities).toEqual(CAPABILITY_SNAPSHOT);
    });

    it('answers 404 for the capability route on a daemon that does not describe capabilities', async () => {
        await start();
        const token = await getToken();
        expect((await fetch(url('/lan/capabilities'), authorized(token))).status).toBe(404);
    });

    it('carries a session capability view through the roster unchanged', async () => {
        const view: SessionCapabilityView = {
            requirements: [{ capability: 'gui', version: 1 }],
            activations: [{
                capability: 'gui',
                providerId: 'sidecar:gui:501',
                state: 'active',
                evidence: 'spawn',
            }],
            status: 'satisfied',
            missing: [],
        };
        SESSIONS[0] = { ...SESSIONS[0], capabilities: view };
        try {
            await start();
            const token = await getToken();
            const body = await (await fetch(url('/lan/sessions'), authorized(token))).json() as {
                sessions: LanSessionSummary[];
            };
            expect(body.sessions[0].capabilities).toEqual(view);
        } finally {
            delete SESSIONS[0].capabilities;
        }
    });

    it('accepts a known-version map on the session roster and omits only unchanged state', async () => {
        const stateful: LanSessionSummary = {
            happySessionId: 'sess-state',
            tag: 'tag-state',
            sessionUid: 'uid-state',
            directory: '/work/state',
            agent: 'claude',
            startedBy: 'daemon',
            isAlive: true,
            metadataVersion: 3,
            metadata: 'META',
            agentStateVersion: 4,
            agentState: 'AGENT',
            dataEncryptionKey: 'KEY',
        };
        SESSIONS.push(stateful);
        try {
            await start();
            const token = await getToken();

            const partial = await fetch(url('/lan/sessions'), {
                method: 'POST',
                headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
                body: JSON.stringify({
                    known: { 'uid-state': { metadataVersion: 3, agentStateVersion: 4 } },
                }),
            });
            expect(partial.status).toBe(200);
            const partialBody = await partial.json() as { sessions: LanSessionSummary[]; revision?: number; knownVersions?: boolean };
            expect(partialBody.knownVersions).toBe(true);
            const filtered = partialBody.sessions.find((session) => session.happySessionId === 'sess-state');
            expect(filtered).toMatchObject({
                happySessionId: 'sess-state',
                metadataVersion: 3,
                agentStateVersion: 4,
                dataEncryptionKey: 'KEY',
            });
            expect(filtered).not.toHaveProperty('metadata');
            expect(filtered).not.toHaveProperty('agentState');
            expect(partialBody).toHaveProperty('revision');

            // The plain GET stays the full snapshot for readers from before the version map.
            const fullBody = await (await fetch(url('/lan/sessions'), authorized(token))).json() as { sessions: LanSessionSummary[]; knownVersions?: boolean };
            expect(fullBody.knownVersions).toBe(true);
            expect(fullBody.sessions.find((session) => session.happySessionId === 'sess-state'))
                .toMatchObject({ metadata: 'META', agentState: 'AGENT' });
        } finally {
            SESSIONS.pop();
        }
    });

    it('requires a token for the known-version roster and accepts maps beyond the global body limit', async () => {
        await start();
        expect((await fetch(url('/lan/sessions'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ known: {} }),
        })).status).toBe(401);

        const token = await getToken();
        const known = Object.fromEntries(Array.from({ length: 600 }, (_, index) => [
            `session-${index}`,
            { metadataVersion: index, agentStateVersion: index },
        ]));
        const body = JSON.stringify({ known });
        expect(body.length).toBeGreaterThan(4096);
        const res = await fetch(url('/lan/sessions'), {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body,
        });
        expect(res.status).toBe(200);
    });

    it('rejects a nonce whose redemption window has passed', async () => {
        await start();
        vi.useFakeTimers({ toFake: ['Date'] });
        const nonce = await getChallenge();

        // Past the 30s redemption window, still inside the 90s token lifetime.
        vi.setSystemTime(Date.now() + 31_000);
        expect((await redeem(nonce)).status).toBe(401);
    });

    it('bounds the nonce store instead of growing without limit', async () => {
        // Production values are unreachable in a test: the per-IP limiter fires long before
        // the count cap. The override lets the cap itself be proven.
        await start({ maxTrackedNonces: 2, maxChallengesPerWindow: 100 });

        const first = await getChallenge();
        await getChallenge();
        await getChallenge();

        // The oldest nonce was evicted to keep the store bounded...
        expect((await redeem(first)).status).toBe(401);
        // ...while the newest still works.
        expect((await redeem(await getChallenge())).status).toBe(200);
    });

    it('rate limits an unauthenticated flood of challenges', async () => {
        await start({ maxChallengesPerWindow: 3 });
        expect((await fetch(url('/lan/challenge'), { method: 'POST' })).status).toBe(200);
        expect((await fetch(url('/lan/challenge'), { method: 'POST' })).status).toBe(200);
        expect((await fetch(url('/lan/challenge'), { method: 'POST' })).status).toBe(200);
        expect((await fetch(url('/lan/challenge'), { method: 'POST' })).status).toBe(429);
    });

    it('answers a reachability question without minting a credential for it', async () => {
        // A probe asks this every 30 seconds per machine per device and discards the answer. Answering
        // it with a challenge spent a nonce each time — a credential issued to be thrown away, held in
        // the nonce store until it expired, and counted against the flood limit above.
        await start({ maxTrackedNonces: 1, maxChallengesPerWindow: 1 });
        for (let i = 0; i < 5; i += 1) {
            const res = await fetch(url('/lan/ping'));
            expect(res.status).toBe(200);
            expect(await res.json()).toMatchObject({ ok: true });
        }
        // The store and the challenge budget are untouched: a challenge still works afterwards.
        expect((await fetch(url('/lan/challenge'), { method: 'POST' })).status).toBe(200);
    });

    it('serves local history with the key wrapped for the account', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(url('/lan/sessions/sess-1/history'), authorized(token));
        expect(res.status).toBe(200);
        const body = (await res.json()) as { v: number; tag: string; dataEncryptionKey: string; entries: unknown };
        expect(body.v).toBe(LAN_PROTOCOL_VERSION);
        expect(body.tag).toBe('tag-1');
        expect(body.dataEncryptionKey).toBe('WRAPPED-KEY');
        expect(body.entries).toEqual(HISTORY.entries);
    });

    it('distinguishes "no history here" from "not authenticated"', async () => {
        await start();
        const token = await getToken();

        // The tag may simply not have been reported yet, so this is a retry-later, not a denial.
        history = null;
        const missing = await fetch(url('/lan/sessions/sess-1/history'), authorized(token));
        expect(missing.status).toBe(404);

        expect((await fetch(url('/lan/sessions/sess-1/history'))).status).toBe(401);
        history = HISTORY;
    });

    /**
     * The tag is the CLI's own identity: it exists before the server has answered, so a session
     * waiting out a server stall is reachable this way and not the other.
     */
    it('serves the same history when addressed by tag instead of session id', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(url('/lan/tags/tag-1/history'), authorized(token));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ v: LAN_PROTOCOL_VERSION, ...HISTORY });
        // Addressed by tag, not by id -- that is the whole point of the route.
        expect(lastAddress).toEqual({ tag: 'tag-1' });

        expect((await fetch(url('/lan/tags/tag-1/history'))).status).toBe(401);
    });

    it('reports a tag it has no history for the same way as a session it does not know', async () => {
        await start();
        const token = await getToken();

        history = null;
        const missing = await fetch(url('/lan/tags/unknown-tag/history'), authorized(token));
        expect(missing.status).toBe(404);
        history = HISTORY;
    });

    it('exposes no machine-level control route', async () => {
        await start();
        const token = await getToken();

        // The daemon's control server has these unauthenticated on loopback; none of them may
        // exist here. What this pins is that the surface stops at the session: nothing reachable
        // from here starts a session that was not already one, stops the daemon, or shuts the
        // machine down. The one session-scoped action that does exist is tested below.
        for (const path of ['/lan/spawn-session', '/lan/stop-session', '/lan/stop', '/lan/restart-session']) {
            const res = await fetch(url(path), { method: 'POST', ...authorized(token) });
            expect(res.status, `${path} must not exist`).toBe(404);
        }
    });

    describe('updating session requirements', () => {
        it('requires the account proof and returns the updated capability view', async () => {
            requirementsHandler = async (_sessionId, requirements) => ({
                success: true,
                requirements,
                capability: { requirements, activations: [], status: 'needs_restart', missing: [] },
            });
            await start();
            const token = await getToken();
            const body = { requirements: [{ capability: 'gui', version: 1 }] };
            const denied = await fetch(url('/lan/sessions/sess-1/requirements'), {
                method: 'POST',
                ...authorized(token),
                headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
                body: JSON.stringify(body),
            });
            expect(denied.status).toBe(403);

            const res = await fetch(url('/lan/sessions/sess-1/requirements'), signed('/lan/sessions/sess-1/requirements', { token, body }));
            expect(res.status).toBe(200);
            expect(await res.json()).toMatchObject({
                v: 1,
                success: true,
                capability: { status: 'needs_restart' },
            });
        });

        it('answers 404 on a daemon without the requirement route', async () => {
            await start();
            const token = await getToken();
            const res = await fetch(url('/lan/sessions/sess-1/requirements'), signed('/lan/sessions/sess-1/requirements', {
                token,
                body: { requirements: [] },
            }));
            expect(res.status).toBe(404);
        });
    });

    describe('CLI proxy service management', () => {
        const snapshot = {
            id: 'cli-proxy' as const,
            kind: 'machine-service' as const,
            state: 'ready' as const,
            enabled: true,
            baseUrl: 'http://127.0.0.1:8317',
            listen: { host: '127.0.0.1', port: 8317 },
            endpoints: [
                { id: 'anthropic' as const, baseUrl: 'http://127.0.0.1:8317' },
                { id: 'openai' as const, baseUrl: 'http://127.0.0.1:8317/v1' },
                { id: 'gemini' as const, baseUrl: 'http://127.0.0.1:8317' },
            ],
            apiKeys: [],
            updatedAt: 1,
        };
        const fakeService = () => ({
            status: async () => snapshot,
            start: async () => ({ success: true, service: snapshot }),
            stop: async () => ({ success: true, service: { ...snapshot, state: 'stopped' as const, enabled: false } }),
            restart: async () => ({ success: true, service: snapshot }),
            updateConfig: async (patch: { port?: unknown }) => ({ success: true, service: { ...snapshot, listen: { host: '127.0.0.1', port: Number(patch.port ?? 8317) } } }),
            createKey: async () => ({ success: true, service: snapshot, key: { id: 'key_1', label: 'Test', createdAt: 1 }, secret: 'hpy_secret_once' }),
            revokeKey: async () => ({ success: true, service: snapshot }),
        });

        it('serves status with the machine token and refuses mutations without the account proof', async () => {
            cliProxyService = fakeService();
            await start();
            const token = await getToken();
            expect((await fetch(url('/lan/services/cli-proxy'))).status).toBe(401);
            expect((await fetch(url('/lan/services/cli-proxy'), authorized(token))).status).toBe(403);
            const status = await fetch(url('/lan/services/cli-proxy'), signed('/lan/services/cli-proxy', { token }));
            expect(status.status).toBe(200);
            expect(await status.json()).toEqual({ v: 1, service: snapshot });
            const denied = await fetch(url('/lan/services/cli-proxy/start'), {
                method: 'POST',
                headers: { authorization: `Bearer ${token}` },
            });
            expect(denied.status).toBe(403);
        });

        it('carries management actions, config updates and one-time key secrets', async () => {
            cliProxyService = fakeService();
            await start();
            const token = await getToken();
            const started = await fetch(url('/lan/services/cli-proxy/start'), signed('/lan/services/cli-proxy/start', { token }));
            expect(started.status).toBe(200);
            expect(await started.json()).toMatchObject({ success: true, service: { state: 'ready' } });

            const config = await fetch(url('/lan/services/cli-proxy/config'), signed('/lan/services/cli-proxy/config', {
                token,
                body: { port: 9317 },
            }));
            expect(await config.json()).toMatchObject({ success: true, service: { listen: { port: 9317 } } });

            const created = await fetch(url('/lan/services/cli-proxy/keys'), signed('/lan/services/cli-proxy/keys', {
                token,
                body: { label: 'Claude Code' },
            }));
            expect(await created.json()).toMatchObject({ success: true, key: { id: 'key_1' }, secret: 'hpy_secret_once' });

            const revoked = await fetch(url('/lan/services/cli-proxy/keys/key_1/revoke'), signed('/lan/services/cli-proxy/keys/key_1/revoke', { token }));
            expect(revoked.status).toBe(200);
        });

        it('answers 404 on a daemon that does not manage the service', async () => {
            await start();
            const token = await getToken();
            expect((await fetch(url('/lan/services/cli-proxy'), signed('/lan/services/cli-proxy', { token }))).status).toBe(404);
        });
    });

    describe('restarting a session', () => {
        it('hands the session to the daemon and returns its verdict', async () => {
            restartHandler = async (sessionId) => {
                restarted.push(sessionId);
                return { success: true, newSessionId: 'sess-1-restarted' };
            };
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/sessions/sess-1/restart'), signed('/lan/sessions/sess-1/restart', { token }));

            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ v: 1, success: true, newSessionId: 'sess-1-restarted' });
            expect(restarted).toEqual(['sess-1']);
        });

        it('passes an acceptance request and its generation through', async () => {
            // The two additive request fields are what a newer caller uses: `generation` makes a
            // repeat land on the state its first ask reached, and `expect: accepted` asks for the
            // decision rather than the outcome. The route must hand both to the daemon, and its
            // answer — including the reason when it refuses — must come back unchanged.
            const seen: Array<{ sessionId: string; generation: number | undefined; mode: string | undefined }> = [];
            restartHandler = async (sessionId, _sandboxConfig, _desktop, generation, mode) => {
                restarted.push(sessionId);
                seen.push({ sessionId, generation, mode });
                return {
                    success: true,
                    accepted: true,
                    stage: 'scheduled',
                    ref: sessionId,
                    generation: 3,
                    phase: 'Restarting',
                };
            };
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/sessions/sess-1/restart'), signed('/lan/sessions/sess-1/restart', {
                token,
                body: { expect: 'accepted', generation: 2 },
            }));

            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({
                v: 1,
                success: true,
                accepted: true,
                stage: 'scheduled',
                ref: 'sess-1',
                generation: 3,
                phase: 'Restarting',
            });
            expect(seen).toEqual([{ sessionId: 'sess-1', generation: 2, mode: 'accept' }]);
        });

        it('reports a refusal as an answer, not as an unroutable request', async () => {
            // A refusal is this machine's verdict and the caller must not go and ask the server the
            // same question: the two routes call the same handler, so it would come back the same
            // way, and in between a restart that was refused would look like one that was attempted.
            restartHandler = async () => ({ success: false, error: 'Session has been deleted and cannot be restarted' });
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/sessions/sess-1/restart'), signed('/lan/sessions/sess-1/restart', { token }));

            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({
                v: 1,
                success: false,
                error: 'Session has been deleted and cannot be restarted',
            });
        });

        it('is not reachable without a token', async () => {
            restartHandler = async (sessionId) => {
                restarted.push(sessionId);
                return { success: true };
            };
            await start();

            const res = await fetch(url('/lan/sessions/sess-1/restart'), { method: 'POST' });

            expect(res.status).toBe(401);
            expect(restarted).toEqual([]);
        });

        it('says so when the daemon does not offer it, so the caller can use the server instead', async () => {
            // The shape an older daemon has. A 404 here is not "no such session" — it is "this
            // build has no such route", which is a reason to try another route rather than to
            // report a failure.
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/sessions/sess-1/restart'), signed('/lan/sessions/sess-1/restart', { token }));

            expect(res.status).toBe(404);
        });

        // Skipped, not deleted: the account check is off until the App sends its proof under its own
        // header names — it refused every request through the relay, because the App's machine-key
        // proof was being checked against the account's public key. This is the test to un-skip when
        // the check comes back.
        it.skip('refuses a restart the machine key alone can ask for, which is the whole distinction', async () => {
            // Holding the machine key means "can connect", not "may start a process": every paired
            // device has it, and a key holder can derive the relay tag and arrive that way too — so
            // this cannot be a per-channel rule and it is checked on the route.
            restartHandler = async (sessionId) => {
                restarted.push(sessionId);
                return { success: true };
            };
            await start();
            const token = await getToken();

            const unsigned = await fetch(url('/lan/sessions/sess-1/restart'), { method: 'POST', ...authorized(token) });
            expect(unsigned.status).toBe(403);
            expect(restarted).toEqual([]);

            // And a signature that has already been used is not a second authorisation.
            const first = signed('/lan/sessions/sess-1/restart', { token });
            expect((await fetch(url('/lan/sessions/sess-1/restart'), first)).status).toBe(200);
            expect((await fetch(url('/lan/sessions/sess-1/restart'), first)).status).toBe(403);
            expect(restarted).toEqual(['sess-1']);
        });
    });

    describe('starting a session', () => {
        it('hands the request to the machine and returns its answer', async () => {
            const seen: unknown[] = [];
            spawnHandler = async (options) => {
                seen.push(options);
                return { type: 'success', sessionId: 'sess-new', tag: 'tag-new', generation: 0 };
            };
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/spawn'), signed('/lan/spawn', {
                token,
                body: {
                    directory: '/work/new',
                    approvedNewDirectoryCreation: true,
                    agent: 'codex',
                    profileId: 'profile-1',
                    profileEnvFallback: true,
                    environmentVariables: { CODEX_HOME: '/tmp/codex-home' },
                    proxyViaRelay: true,
                    spawnRequestId: 'create-1',
                },
            }));

            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({
                type: 'success',
                sessionId: 'sess-new',
                tag: 'tag-new',
                generation: 0,
            });
            expect(seen).toHaveLength(1);
            expect(seen[0]).toMatchObject({
                directory: '/work/new',
                approvedNewDirectoryCreation: true,
                agent: 'codex',
                profileId: 'profile-1',
                profileEnvFallback: true,
                environmentVariables: { CODEX_HOME: '/tmp/codex-home' },
                proxyViaRelay: true,
                spawnRequestId: 'create-1',
            });
        });

        it('forwards the accepted row facts and wrapped key so the App needs no roster read', async () => {
            spawnHandler = async (options) => {
                expect(options.expectAccepted).toBe(true);
                return {
                    type: 'accepted',
                    ref: 'tag-new',
                    tag: 'tag-new',
                    sessionUid: 'uid-new',
                    generation: 3,
                    phase: 'Starting',
                    directory: '/work/new',
                    agent: 'codex',
                    machineId: 'machine-1',
                    createdAt: 123456,
                    homeDir: '/Users/me',
                    projectPath: '/Users/me/Projects/app',
                    branchName: 'feature/x',
                    isWorktree: true,
                    profileId: 'profile-1',
                    dataEncryptionKey: 'wrapped-key',
                };
            };
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/spawn'), signed('/lan/spawn', {
                token,
                body: { directory: '/work/new', agent: 'codex', expectAccepted: true },
            }));

            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({
                type: 'accepted',
                ref: 'tag-new',
                tag: 'tag-new',
                sessionUid: 'uid-new',
                generation: 3,
                phase: 'Starting',
                directory: '/work/new',
                agent: 'codex',
                machineId: 'machine-1',
                createdAt: 123456,
                homeDir: '/Users/me',
                projectPath: '/Users/me/Projects/app',
                branchName: 'feature/x',
                isWorktree: true,
                profileId: 'profile-1',
                dataEncryptionKey: 'wrapped-key',
            });
        });

        it('requires the token and the account proof', async () => {
            spawnHandler = async () => ({ type: 'success', sessionId: 'sess-new' });
            await start();
            const token = await getToken();

            const bare = await fetch(url('/lan/spawn'), {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ directory: '/work/new' }),
            });
            expect(bare.status).toBe(401);

            const unsigned = await fetch(url('/lan/spawn'), {
                method: 'POST',
                headers: { ...authorized(token).headers, 'content-type': 'application/json' },
                body: JSON.stringify({ directory: '/work/new' }),
            });
            expect(unsigned.status).toBe(403);
        });

        it('answers 404 when this daemon does not start sessions', async () => {
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/spawn'), signed('/lan/spawn', {
                token,
                body: { directory: '/work/new' },
            }));

            expect(res.status).toBe(404);
        });

        it('reports a failed spawn in the machine\'s own words', async () => {
            spawnHandler = async () => ({ type: 'error', errorMessage: 'directory is not writable' });
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/spawn'), signed('/lan/spawn', {
                token,
                body: { directory: '/work/new' },
            }));

            expect(res.status).toBe(500);
            expect(await res.json()).toEqual({
                error: 'directory is not writable',
                type: 'error',
                errorMessage: 'directory is not writable',
            });
        });
    });

    describe('deleting a session over the legacy archive path', () => {
        it('records the deletion and says so', async () => {
            deleteHandler = (sessionId) => {
                deleted.push(sessionId);
                return { applied: true, known: true };
            };
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/sessions/sess-1/archive'), signed('/lan/sessions/sess-1/archive', { token }));

            expect(res.status).toBe(200);
            // `v` is still the first thing an older reader sees; the structured fields are the
            // additive answer a newer one reads: the deletion reached its end state.
            expect(await res.json()).toEqual({
                v: 1,
                success: true,
                accepted: true,
                stage: 'done',
                ref: 'sess-1',
                phase: 'Archived',
            });
            expect(deleted).toEqual(['sess-1']);
        });

        it('records a deletion for a session this machine no longer holds', async () => {
            // The row may have been pruned, or only ever lived on the server. The id is what the
            // server addresses, so the tombstone is still the transaction; a 404 here is what used
            // to send the caller down a road that left the server's row alive.
            deleteHandler = (sessionId) => {
                deleted.push(sessionId);
                return { applied: true, known: false };
            };
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/sessions/sess-1/archive'), signed('/lan/sessions/sess-1/archive', { token }));

            expect(res.status).toBe(200);
            expect(deleted).toEqual(['sess-1']);
        });

        it('says 404 when the machine could not record the deletion', async () => {
            // The remaining reason for the route's negative answer: the fact could not be written.
            // The caller's own delete path may still try the server.
            deleteHandler = () => ({ applied: false, known: false });
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/sessions/sess-1/archive'), signed('/lan/sessions/sess-1/archive', { token }));

            expect(res.status).toBe(404);
        });

        it('says 404 when the build has no delete route at all', async () => {
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/sessions/sess-1/archive'), signed('/lan/sessions/sess-1/archive', { token }));

            expect(res.status).toBe(404);
            expect(deleted).toEqual([]);
        });

        it('is not reachable without a token', async () => {
            deleteHandler = (sessionId) => {
                deleted.push(sessionId);
                return { applied: true, known: true };
            };
            await start();

            const res = await fetch(url('/lan/sessions/sess-1/archive'), { method: 'POST' });

            expect(res.status).toBe(401);
            expect(deleted).toEqual([]);
        });

        it('answers 404 when the legacy surface is switched off', async () => {
            process.env.HAPPY_LEGACY_LIFECYCLE = '0';
            try {
                deleteHandler = (sessionId) => {
                    deleted.push(sessionId);
                    return { applied: true, known: true };
                };
                await start();
                const token = await getToken();

                const res = await fetch(url('/lan/sessions/sess-1/archive'), signed('/lan/sessions/sess-1/archive', { token }));

                // Exactly what a build that never had the path answers; the handler is not called.
                expect(res.status).toBe(404);
                expect(deleted).toEqual([]);
            } finally {
                delete process.env.HAPPY_LEGACY_LIFECYCLE;
            }
        });

        it('leaves the canonical path alone while the legacy surface is off', async () => {
            process.env.HAPPY_LEGACY_LIFECYCLE = '0';
            try {
                deleteHandler = (sessionId) => {
                    deleted.push(sessionId);
                    return { applied: true, known: true };
                };
                await start();
                const token = await getToken();

                const path = '/lan/v2/sessions/sess-1/delete';
                const res = await fetch(url(path), signed(path, { token }));

                expect(res.status).toBe(200);
                expect(deleted).toEqual(['sess-1']);
            } finally {
                delete process.env.HAPPY_LEGACY_LIFECYCLE;
            }
        });
    });

    describe('the v2 lifecycle routes', () => {
        it('deletes over /v2 and reports the row gone', async () => {
            deleteHandler = (sessionId) => {
                deleted.push(sessionId);
                return { applied: true, known: true, stopped: true };
            };
            await start();
            const token = await getToken();

            const path = '/lan/v2/sessions/sess-1/delete';
            const res = await fetch(url(path), signed(path, { token }));

            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({
                v: 1,
                success: true,
                accepted: true,
                stage: 'done',
                ref: 'sess-1',
                phase: 'Archived',
            });
            expect(deleted).toEqual(['sess-1']);
            expect(archived).toEqual([]);
        });

        it('archives over /v2 and says the row stays', async () => {
            archiveHandler = (sessionId) => {
                archived.push(sessionId);
                return { applied: true, known: true, stopped: true, generation: 7 };
            };
            await start();
            const token = await getToken();

            const path = '/lan/v2/sessions/sess-1/archive';
            const res = await fetch(url(path), signed(path, { token }));

            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({
                v: 1,
                success: true,
                accepted: true,
                stage: 'done',
                ref: 'sess-1',
                phase: 'Stopped',
                archived: true,
                generation: 7,
            });
            expect(archived).toEqual(['sess-1']);
            expect(deleted).toEqual([]);
        });

        it('refuses to archive a row the machine has no lineage for, without deleting it', async () => {
            archiveHandler = () => ({ applied: false, known: false, reason: 'the machine has no lineage for this session' });
            await start();
            const token = await getToken();

            const path = '/lan/v2/sessions/sess-1/archive';
            const res = await fetch(url(path), signed(path, { token }));

            expect(res.status).toBe(409);
            expect(deleted).toEqual([]);
            expect(archived).toEqual([]);
        });

        it('already signs a distinct operation for delete', async () => {
            // The proof's operation is what makes the two actions unforgeable from one another;
            // a delete proof must not open the archive route.
            archiveHandler = () => ({ applied: true, known: true });
            await start();
            const token = await getToken();

            const path = '/lan/v2/sessions/sess-1/archive';
            const nonce = `forged-${++proofCounter}`;
            const at = Date.now();
            const message = accountProofMessage({ operation: 'delete', target: 'sess-1', nonce, at, bodyDigest: '' });
            const res = await fetch(url(path), {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${token}`,
                    'x-happy-proof-nonce': nonce,
                    'x-happy-proof-at': String(at),
                    'x-happy-proof-signature': Buffer.from(nacl.sign.detached(utf8(message), ACCOUNT.secretKey)).toString('base64'),
                },
            });

            expect(res.status).toBe(403);
        });
    });

    describe('incremental history', () => {
        it('passes the anchor through to the log reader and returns the page edges', async () => {
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/sessions/sess-1/history?since=0:5'), authorized(token));

            expect(lastQuery).toEqual({ since: '0:5', before: undefined, maxEntries: undefined, subagent: undefined });
            const body = (await res.json()) as { cursor: string; older: string };
            expect(body.cursor).toBe('0:1');
            expect(body.older).toBe('0:0');
        });

        it('passes `before` through, so a reader can page back', async () => {
            await start();
            const token = await getToken();

            await fetch(url('/lan/sessions/sess-1/history?before=2:9'), authorized(token));

            expect(lastQuery).toEqual({ since: undefined, before: '2:9', maxEntries: undefined, subagent: undefined });
        });

        it('asks for no anchor at all on a first read, which means the newest page', async () => {
            await start();
            const token = await getToken();

            await fetch(url('/lan/sessions/sess-1/history'), authorized(token));

            expect(lastQuery).toEqual({ since: undefined, before: undefined, maxEntries: undefined, subagent: undefined });
        });

        it('passes a sub-agent filter through, so one stream is paged on its own', async () => {
            await start();
            const token = await getToken();

            await fetch(url('/lan/sessions/sess-1/history?subagent=sub-1&since=1:2'), authorized(token));

            expect(lastQuery).toEqual({ since: '1:2', before: undefined, maxEntries: undefined, subagent: 'sub-1' });
        });

        it('passes the main-thread filter through, so sub-agent entries do not consume main paging', async () => {
            await start();
            const token = await getToken();

            await fetch(url('/lan/sessions/sess-1/history?main_thread=1&since=1:2'), authorized(token));

            expect(lastQuery).toEqual({
                since: '1:2',
                before: undefined,
                maxEntries: undefined,
                subagent: undefined,
                mainThread: true,
            });
        });

        it('passes a bounded repair range through, by the writer\'s own counters', async () => {
            await start();
            const token = await getToken();

            await fetch(url('/lan/sessions/sess-1/history?site=machine-1&from_n=2&to_n=4'), authorized(token));

            expect(lastQuery).toEqual({
                since: undefined,
                before: undefined,
                maxEntries: undefined,
                subagent: undefined,
                site: 'machine-1',
                fromN: 2,
                toN: 4,
            });
        });

        it('refuses a half-specified range instead of quietly reading a page', async () => {
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/sessions/sess-1/history?site=machine-1&from_n=2'), authorized(token));

            expect(res.status).toBe(400);
            expect(lastQuery).toBeUndefined();
        });
    });

    describe('sub-agent listings', () => {
        const summary = { subagent: 'sub-1', taskCall: 'call-1', entries: 3, firstAt: 10, lastAt: 20 };

        it('lists by server id', async () => {
            subagentsHandler = (address) => {
                lastSubagentsAddress = address;
                return [summary];
            };
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/sessions/sess-1/subagents'), authorized(token));

            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ v: 1, subagents: [summary] });
            expect(lastSubagentsAddress).toEqual({ sessionId: 'sess-1' });
        });

        it('lists by the CLI tag, for a session the server has not named', async () => {
            subagentsHandler = (address) => (address.tag === 'tag-1' ? [summary] : null);
            await start();
            const token = await getToken();

            const res = await fetch(url('/lan/tags/tag-1/subagents'), authorized(token));

            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({ v: 1, subagents: [summary] });
        });

        it('says 404 when this machine has no listing for the session', async () => {
            subagentsHandler = () => null;
            await start();
            const token = await getToken();

            expect((await fetch(url('/lan/sessions/sess-1/subagents'), authorized(token))).status).toBe(404);
        });

        it('says 404 when the build has no listing route at all', async () => {
            await start();
            const token = await getToken();

            expect((await fetch(url('/lan/sessions/sess-1/subagents'), authorized(token))).status).toBe(404);
        });
    });

    describe('sending over the socket', () => {
        // The socket is deliberately a write surface, unlike the read-only HTTP API. What bounds
        // it is that the caller already proved possession of the machine key at the upgrade, and
        // the only thing a send can do is hand a user message to a session — the same act the
        // server route performs. There is no spawn/stop/shutdown reachable from here.

        async function connectSocket(): Promise<WebSocket> {
            const { nonce } = await (await fetch(url('/lan/challenge'), { method: 'POST' })).json() as { nonce: string };
            const proof = lanProofFor(SECRET, nonce);
            const socket = new WebSocket(
                `ws://127.0.0.1:${server!.port}/lan/socket?nonce=${encodeURIComponent(nonce)}&proof=${encodeURIComponent(proof)}`,
            );
            await new Promise<void>((resolve, reject) => {
                socket.addEventListener('open', () => resolve());
                socket.addEventListener('close', () => reject(new Error('socket refused')));
            });
            return socket;
        }

        it('hands a sent message to the daemon with its ciphertext intact', async () => {
            await start();
            sent = [];
            const socket = await connectSocket();

            socket.send(JSON.stringify({
                event: 'send',
                payload: { sessionId: 'sess-1', localId: 'local-9', content: 'CIPHER-9' },
            }));
            await new Promise((resolve) => setTimeout(resolve, 50));
            socket.close();

            expect(sent).toEqual([{ sessionId: 'sess-1', localId: 'local-9', content: 'CIPHER-9' }]);
        });

        it('pushes memory.changed with the decimal revision to a live reader', async () => {
            await start();
            const socket = await connectSocket();
            const received = new Promise<string>((resolve) => {
                socket.addEventListener('message', (event) => resolve(String(event.data)), { once: true });
            });
            server!.broadcast('memory.changed', { revision: '42' });
            expect(JSON.parse(await received)).toEqual({
                event: 'memory.changed',
                payload: { revision: '42' },
            });
            socket.close();
        });

        it('replays the current session state to a reader that connects late', async () => {
            await start();
            const envelope = { id: 'lan-1', seq: 0, body: { t: 'update-session', id: 'sess-1' }, createdAt: 1 };
            snapshot = [{ event: 'update', payload: envelope }];
            const { nonce } = await (await fetch(url('/lan/challenge'), { method: 'POST' })).json() as { nonce: string };
            const socket = new WebSocket(
                `ws://127.0.0.1:${server!.port}/lan/socket?nonce=${encodeURIComponent(nonce)}&proof=${encodeURIComponent(lanProofFor(SECRET, nonce))}`,
            );
            const first = await new Promise<string>((resolve, reject) => {
                socket.addEventListener('message', (event) => resolve(String(event.data)));
                socket.addEventListener('close', () => reject(new Error('socket refused')));
            });
            socket.close();
            snapshot = [];

            expect(JSON.parse(first)).toEqual({ event: 'update', payload: envelope });
        });

        it('waits for a deferred reader to say what it already holds before replaying state', async () => {
            await start();
            const envelope = { id: 'lan-1', seq: 0, body: { t: 'update-session', id: 'sess-1' }, createdAt: 1 };
            snapshot = [{ event: 'update', payload: envelope }];
            snapshotKnownSeen = undefined;
            const { nonce } = await (await fetch(url('/lan/challenge'), { method: 'POST' })).json() as { nonce: string };
            const socket = new WebSocket(
                `ws://127.0.0.1:${server!.port}/lan/socket?nonce=${encodeURIComponent(nonce)}&proof=${encodeURIComponent(lanProofFor(SECRET, nonce))}&snapshot=deferred`,
            );
            const received: string[] = [];
            socket.addEventListener('message', (event) => received.push(String(event.data)));
            await new Promise<void>((resolve, reject) => {
                socket.addEventListener('open', () => resolve());
                socket.addEventListener('close', () => reject(new Error('socket refused')));
            });
            await new Promise((resolve) => setTimeout(resolve, 80));
            expect(received).toEqual([]);
            expect(snapshotKnownSeen).toBeUndefined();

            socket.send(JSON.stringify({
                event: 'snapshot',
                payload: { known: { 'sess-1': { metadataVersion: 4, agentStateVersion: 2 } } },
            }));
            await new Promise((resolve) => setTimeout(resolve, 80));
            socket.close();
            snapshot = [];

            expect(received.map((raw) => JSON.parse(raw))).toEqual([{ event: 'update', payload: envelope }]);
            expect(snapshotKnownSeen).toEqual({ 'sess-1': { metadataVersion: 4, agentStateVersion: 2 } });
        });

        it('ignores a frame that is not a send, and a send that is missing fields', async () => {
            await start();
            sent = [];
            const socket = await connectSocket();

            socket.send(JSON.stringify({ event: 'subscribe', payload: { sessionId: 'sess-1' } }));
            socket.send(JSON.stringify({ event: 'send', payload: { sessionId: 'sess-1' } }));
            socket.send('not json at all');
            await new Promise((resolve) => setTimeout(resolve, 50));
            socket.close();

            expect(sent).toEqual([]);
        });
    });

    describe('CORS', () => {
        // A desktop webview enforces CORS where native fetch does not, so without these headers
        // every LAN read fails with an opaque "Load failed" and the channel looks dead on
        // desktop while working on a phone.

        it('answers the preflight instead of 404ing', async () => {
            await start();

            const res = await fetch(url('/lan/session'), {
                method: 'OPTIONS',
                headers: {
                    origin: 'http://localhost:8081',
                    'access-control-request-method': 'POST',
                    'access-control-request-headers': 'content-type',
                },
            });

            expect(res.status).toBe(204);
            expect(res.headers.get('access-control-allow-origin')).toBe('*');
            expect(res.headers.get('access-control-allow-headers')).toContain('content-type');
            expect(res.headers.get('access-control-allow-methods')).toContain('POST');
        });

        it('allows the client-version header every LAN request carries', async () => {
            // The header is observation only and never required, which is exactly why it is easy to
            // leave out of the allow list: the browser then refuses every LAN read on desktop while
            // native clients, which do not preflight, keep working. A header the daemon does not
            // need is still a header the browser must be allowed to send.
            await start();

            const res = await fetch(url('/lan/sessions/sess-1/history'), {
                method: 'OPTIONS',
                headers: {
                    origin: 'http://localhost:8081',
                    'access-control-request-method': 'GET',
                    'access-control-request-headers': 'authorization, x-happy-client-version',
                },
            });

            expect(res.status).toBe(204);
            expect(res.headers.get('access-control-allow-headers')).toContain('x-happy-client-version');
        });

        it('allows the headers an account proof is sent in', async () => {
            // A control submit is a browser POST with the proof headers on it, and the browser asks
            // permission for those before it sends the request at all. An allow list that omits them
            // answers the preflight with a refusal the route never sees — the submit reads as a
            // machine that will not answer, and falls to a channel that cannot carry it.
            await start();

            const res = await fetch(url('/lan/sessions/sess-1/control'), {
                method: 'OPTIONS',
                headers: {
                    origin: 'http://localhost:8081',
                    'access-control-request-method': 'POST',
                    'access-control-request-headers':
                        'authorization, content-type, x-happy-proof-nonce, x-happy-proof-at, x-happy-proof-signature',
                },
            });

            expect(res.status).toBe(204);
            for (const header of ['x-happy-proof-nonce', 'x-happy-proof-at', 'x-happy-proof-signature']) {
                expect(res.headers.get('access-control-allow-headers')).toContain(header);
            }
        });

        it('allows the browser to read a real response', async () => {
            await start();

            const res = await fetch(url('/lan/identity'), {
                headers: { origin: 'http://localhost:8081' },
            });

            // 401 here is correct — the point is that the caller can read it at all.
            expect(res.status).toBe(401);
            expect(res.headers.get('access-control-allow-origin')).toBe('*');
        });

        it('leaves a request with no origin untouched', async () => {
            await start();

            // Native fetch (iOS/Android) sends no Origin and is not subject to CORS; the header
            // is harmless there, but the request must still authenticate normally.
            const token = await getToken();
            const res = await fetch(url('/lan/identity'), authorized(token));

            expect(res.status).toBe(200);
        });
    });
});

describe('control calls inside a running session', () => {
    const control = (token: string, sessionId: string, body: unknown) =>
        fetch(url(`/lan/sessions/${sessionId}/control`), signed(`/lan/sessions/${sessionId}/control`, { token, body }));

    it('forwards an abort or a permission answer to the session, ciphertext and all', async () => {
        await start();
        const token = await getToken();

        expect((await control(token, 'sess-1', { method: 'abort', params: 'AAA' })).status).toBe(200);
        expect((await control(token, 'sess-1', { method: 'permission', params: 'BBB' })).status).toBe(200);
        // What the daemon was handed and what it forwards are the same bytes: it never holds the
        // session's key, so the parameters stay the caller's ciphertext all the way through.
        expect(controlled).toEqual([
            { sessionId: 'sess-1', method: 'abort', params: 'AAA' },
            { sessionId: 'sess-1', method: 'permission', params: 'BBB' },
        ]);
    });

    it('takes a permission answer past the handshake limit, because a form is kilobytes', async () => {
        // An answer to AskUserQuestion is the questions themselves — options, previews, descriptions —
        // echoed back whole inside the ciphertext, and the App sends it as one body. The global limit
        // guards the unauthenticated handshake; this route is behind a token when its body is parsed,
        // and a 413 here gets read by the caller as the machine refusing to act, which it did not.
        await start();
        const token = await getToken();

        const params = 'X'.repeat(8192);
        expect((await control(token, 'sess-1', { method: 'permission', params })).status).toBe(200);
        expect(controlled).toEqual([{ sessionId: 'sess-1', method: 'permission', params }]);
    });

    it('says so when no live session has that id, rather than looking like it acted', async () => {
        // The one thing the caller has to be told apart: it cannot otherwise tell "the session did
        // it" from "nobody was asked", and the way it finds out is by asking the server instead.
        await start();
        const token = await getToken();

        expect((await control(token, 'sess-unknown', { method: 'abort', params: 'AAA' })).status).toBe(404);
        expect(controlled).toEqual([]);
    });

    it('refuses a method this API does not forward, which is where the boundary is written', async () => {
        // The daemon's own API starts sessions, stops them and runs things inside them — and none of
        // that is reachable from here. Aborting a turn and answering a prompt are the ones that only
        // move a session that is already running.
        await start();
        const token = await getToken();

        for (const method of ['spawn', 'stop', 'exec', 'switch']) {
            expect((await control(token, 'sess-1', { method, params: 'AAA' })).status, method).toBe(400);
        }
        expect(controlled).toEqual([]);
    });

    it('is not reachable without a token, and insists on parameters it can forward', async () => {
        await start();
        const token = await getToken();

        expect((await fetch(url('/lan/sessions/sess-1/control'), { method: 'POST' })).status).toBe(401);
        expect((await control(token, 'sess-1', { method: 'abort' })).status).toBe(400);
        expect(controlled).toEqual([]);
    });
});

describe('request/response session rpc over the LAN', () => {
    const rpc = (token: string, sessionId: string, body: unknown) =>
        fetch(url(`/lan/sessions/${sessionId}/rpc`), signed(`/lan/sessions/${sessionId}/rpc`, { token, body }));

    it('forwards the method and ciphertext, returning the session encrypted result', async () => {
        rpcHandler = async () => ({ ok: true, result: 'ENCRYPTED-RESULT' });
        await start();
        const token = await getToken();
        const res = await rpc(token, 'sess-1', { method: 'readFile', params: 'CIPHER' });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ result: 'ENCRYPTED-RESULT' });
        expect(rpcCalls).toEqual([{ sessionId: 'sess-1', method: 'readFile', params: 'CIPHER' }]);
    });

    it('says 404 when no live session has that id, so another channel can carry it', async () => {
        rpcHandler = async () => ({ ok: false, error: 'no live session', reason: 'absent' });
        await start();
        const token = await getToken();
        expect((await rpc(token, 'sess-missing', { method: 'bash', params: 'CIPHER' })).status).toBe(404);
    });

    it('refuses methods outside the session rpc whitelist', async () => {
        rpcHandler = async () => ({ ok: true, result: 'x' });
        await start();
        const token = await getToken();
        expect((await rpc(token, 'sess-1', { method: 'spawn', params: 'CIPHER' })).status).toBe(400);
        expect(rpcCalls).toEqual([]);
    });
});

describe('the lifecycle log over the LAN', () => {
    const lifecycle = (token: string, query = '') => fetch(url(`/lan/lifecycle${query}`), { headers: { authorization: `Bearer ${token}` } });

    it('hands a reader everything after its own cursor, and where the log now stands', async () => {
        // How far the log has been replayed is the *reader's* business, which is what lets one
        // channel be at the newest entry while another is still catching up.
        lifecycleEntries = [
            { rev: 1, op: 'created', tag: 'a' },
            { rev: 2, op: 'created', tag: 'b' },
            { rev: 3, op: 'deleted', tag: 'a' },
        ];
        await start();
        const token = await getToken();

        const fresh = await (await lifecycle(token)).json() as { revision: number; entries: unknown[] };
        expect(fresh.revision).toBe(3);
        expect(fresh.entries).toHaveLength(3);

        const caughtUp = await (await lifecycle(token, '?since=2')).json() as { entries: { tag: string }[] };
        expect(caughtUp.entries.map((entry) => entry.tag)).toEqual(['a']);
        // A cursor at the end is a reader with nothing to do, not an error.
        expect(((await (await lifecycle(token, '?since=3')).json()) as { entries: unknown[] }).entries).toEqual([]);
    });

    it('is a route of its own, not a field on the session list', async () => {
        // The summary is a snapshot of what exists; this is an ordered list of facts. A reader that
        // wants to know what changed asks here.
        lifecycleEntries = [{ rev: 1, op: 'created', tag: 'a' }];
        await start();
        const token = await getToken();

        const summary = await (await fetch(url('/lan/sessions'), authorized(token))).json() as Record<string, unknown>;
        // The ordered facts themselves stay on their own route; the summary carries only the
        // state a reader reconciles against (its revision and the deletion tombstones), never the
        // entries.
        expect(summary).not.toHaveProperty('entries');
        expect(summary).toHaveProperty('revision');
        expect(summary).toHaveProperty('tombstones');
    });

    it('is not reachable without a token', async () => {
        await start();
        expect((await fetch(url('/lan/lifecycle'))).status).toBe(401);
    });
});

describe('lanServer tool content', () => {
    const CONTENT = { args: { command: 'ls' }, result: { stdout: 'x'.repeat(50_000) } };

    beforeEach(() => {
        toolContentHandler = async ({ sessionId, callId }) =>
            sessionId === 'sess-1' && callId === 'call-1' ? CONTENT : null;
    });

    it('serves the full payload to the account', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(
            url('/lan/sessions/sess-1/tool-content/call-1'),
            signed('/lan/sessions/sess-1/tool-content/call-1', { token }) as RequestInit,
        );

        expect(res.status).toBe(200);
        const body = await res.json() as { args?: unknown; result?: { stdout?: string } };
        expect(body.args).toEqual({ command: 'ls' });
        expect(body.result?.stdout).toHaveLength(50_000);
    });

    it('refuses the plaintext payload without the account proof', async () => {
        await start();
        const token = await getToken();

        // The machine key is a transport credential every paired device holds; this content can be
        // a working tree's secrets, so it is the account that has to ask for it.
        const res = await fetch(url('/lan/sessions/sess-1/tool-content/call-1'), authorized(token));

        expect(res.status).toBe(403);
    });

    it('refuses a call id that could leave the content directory', async () => {
        await start();
        const token = await getToken();
        const path = '/lan/sessions/sess-1/tool-content/..%2F..%2Fetc%2Fpasswd';

        const res = await fetch(url(path), signed(path, { token }) as RequestInit);

        expect(res.status).toBe(400);
    });

    it('answers 404 for a call this machine does not have', async () => {
        await start();
        const token = await getToken();
        const path = '/lan/sessions/sess-1/tool-content/call-2';

        const res = await fetch(url(path), signed(path, { token }) as RequestInit);

        expect(res.status).toBe(404);
    });
});

describe('lanServer file route', () => {
    const FILE = {
        bytes: Buffer.from('%PDF-1.3\nfile body'),
        name: 'report.pdf',
        mime: 'application/pdf',
    };
    const fileUrl = '/lan/sessions/sess-1/file?path=' + encodeURIComponent('docs/report.pdf');

    beforeEach(() => {
        sessionFileHandler = async ({ sessionId, path }) =>
            sessionId === 'sess-1' && path === 'docs/report.pdf' ? FILE : null;
    });

    it('serves bytes to the account, with the length a download reports progress against', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(url(fileUrl), signed(fileUrl, { token }) as RequestInit);

        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('application/pdf');
        expect(Number(res.headers.get('content-length'))).toBe(FILE.bytes.length);
        expect(Buffer.from(await res.arrayBuffer())).toEqual(FILE.bytes);
    });

    it('refuses the plaintext without the account proof', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(url(fileUrl), authorized(token));

        expect(res.status).toBe(403);
    });

    it('answers 404 for a file this machine does not have', async () => {
        await start();
        const token = await getToken();
        const missing = '/lan/sessions/sess-1/file?path=' + encodeURIComponent('docs/other.pdf');

        const res = await fetch(url(missing), signed(missing, { token }) as RequestInit);

        expect(res.status).toBe(404);
    });

    it('tells a directory apart from a missing file', async () => {
        // A folder tap used to arrive here as a file request; answering "not on this machine (or
        // its daemon is too old)" about a path that exists is the wrong fact.
        sessionFileHandler = async () => ({ error: 'is-directory' });
        await start();
        const token = await getToken();
        const dirUrl = '/lan/sessions/sess-1/file?path=' + encodeURIComponent('prof/');

        const res = await fetch(url(dirUrl), signed(dirUrl, { token }) as RequestInit);

        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: 'that path is a directory, not a file' });
    });

    it('answers 413 with the size when the file is too large to carry', async () => {
        sessionFileHandler = async () => ({ error: 'too-large', size: 200_000_000 });
        await start();
        const token = await getToken();

        const res = await fetch(url(fileUrl), signed(fileUrl, { token }) as RequestInit);

        expect(res.status).toBe(413);
        expect(await res.json()).toMatchObject({ size: 200_000_000 });
    });

    it('requires a path', async () => {
        await start();
        const token = await getToken();
        const noPath = '/lan/sessions/sess-1/file';

        const res = await fetch(url(noPath), signed(noPath, { token }) as RequestInit);

        expect(res.status).toBe(400);
    });
});

describe('lanServer folder route', () => {
    const ARCHIVE = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00]);
    const folderUrl = '/lan/sessions/sess-1/folder?path=' + encodeURIComponent('pkg/web/static');

    beforeEach(() => {
        sessionFolderHandler = ({ sessionId, path }) =>
            sessionId === 'sess-1' && path === 'pkg/web/static'
                ? { stream: Readable.from(ARCHIVE), name: 'static.tar.gz' }
                : null;
    });

    it('streams the packed directory to the account, named for the browser', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(url(folderUrl), signed(folderUrl, { token }) as RequestInit);

        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('application/gzip');
        expect(res.headers.get('content-disposition')).toBe('attachment; filename="static.tar.gz"');
        expect(Buffer.from(await res.arrayBuffer())).toEqual(ARCHIVE);
    });

    it('serves the session root when the path is empty', async () => {
        // The empty path is the whole working tree, which is a real download — not a missing one.
        sessionFolderHandler = ({ path }) =>
            path === '' ? { stream: Readable.from(ARCHIVE), name: 'project.tar.gz' } : null;
        await start();
        const token = await getToken();
        const rootUrl = '/lan/sessions/sess-1/folder?path=';

        const res = await fetch(url(rootUrl), signed(rootUrl, { token }) as RequestInit);

        expect(res.status).toBe(200);
    });

    it('refuses the plaintext without the account proof', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(url(folderUrl), authorized(token));

        expect(res.status).toBe(403);
    });

    it('answers 404 for a directory this machine does not have', async () => {
        await start();
        const token = await getToken();
        const missing = '/lan/sessions/sess-1/folder?path=' + encodeURIComponent('nope');

        const res = await fetch(url(missing), signed(missing, { token }) as RequestInit);

        expect(res.status).toBe(404);
    });

    it('answers 404 when the build has no folder route at all', async () => {
        sessionFolderHandler = undefined;
    previewGrantHandler = undefined;
    previewFileHandler = undefined;
        await start();
        const token = await getToken();

        const res = await fetch(url(folderUrl), signed(folderUrl, { token }) as RequestInit);

        expect(res.status).toBe(404);
    });
});

describe('lanServer session listing', () => {
    const LISTING = {
        gitRepo: true,
        gitStatus: '# branch.oid abc\0# branch.head main\0',
        gitDiff: '1\t2\tsrc/a.ts\n---STAGED---\n',
        files: 'src/a.ts\nsrc/b.ts\nREADME.md\n',
    };
    const listingUrl = '/lan/sessions/sess-1/listing';

    beforeEach(() => {
        sessionListingHandler = async ({ sessionId }) => (sessionId === 'sess-1' ? LISTING : null);
    });

    it('serves the listing to the account', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(url(listingUrl), signed(listingUrl, { token }) as RequestInit);

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject(LISTING);
    });

    it('refuses the plaintext listing without the account proof', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(url(listingUrl), authorized(token));

        expect(res.status).toBe(403);
    });

    it('answers 404 for a session this machine does not know', async () => {
        await start();
        const token = await getToken();
        const other = '/lan/sessions/sess-2/listing';

        const res = await fetch(url(other), signed(other, { token }) as RequestInit);

        expect(res.status).toBe(404);
    });

    it('answers 404 when the daemon predates the route', async () => {
        sessionListingHandler = undefined;
        await start();
        const token = await getToken();

        const res = await fetch(url(listingUrl), signed(listingUrl, { token }) as RequestInit);

        expect(res.status).toBe(404);
    });
});

describe('lanServer session diff', () => {
    const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n';
    const diffUrl = '/lan/sessions/sess-1/diff?path=' + encodeURIComponent('src/a.ts');

    beforeEach(() => {
        sessionDiffHandler = async ({ sessionId, path }) =>
            sessionId === 'sess-1' && path === 'src/a.ts' ? { diff: DIFF } : null;
    });

    it('serves the patch to the account', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(url(diffUrl), signed(diffUrl, { token }) as RequestInit);

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ diff: DIFF });
    });

    it('refuses the plaintext patch without the account proof', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(url(diffUrl), authorized(token));

        expect(res.status).toBe(403);
    });

    it('answers 404 for a file this machine cannot diff', async () => {
        await start();
        const token = await getToken();
        const missing = '/lan/sessions/sess-1/diff?path=' + encodeURIComponent('src/none.ts');

        const res = await fetch(url(missing), signed(missing, { token }) as RequestInit);

        expect(res.status).toBe(404);
    });

    it('requires a path', async () => {
        await start();
        const token = await getToken();
        const noPath = '/lan/sessions/sess-1/diff';

        const res = await fetch(url(noPath), signed(noPath, { token }) as RequestInit);

        expect(res.status).toBe(400);
    });
});

describe('lanServer preview capability', () => {
    const mintUrl = '/lan/sessions/sess-1/preview';
    const assetUrl = '/lan/preview/tok-1/pkg/web/static/style.css';
    const CSS = { bytes: Buffer.from('body{color:red}'), name: 'style.css', mime: 'text/css; charset=utf-8' };

    beforeEach(() => {
        previewGrantHandler = ({ sessionId, path }) =>
            sessionId === 'sess-1' && path === 'pkg/web/static/index.html'
                ? { token: 'tok-1', expiresAt: Date.now() + 60_000 }
                : null;
        previewFileHandler = ({ token, path }) =>
            token === 'tok-1' && path === 'pkg/web/static/style.css' ? CSS : null;
    });

    it('mints a capability the account signed for, over the tree the file lives in', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(url(mintUrl), signed(mintUrl, { token, body: { path: 'pkg/web/static/index.html' } }) as RequestInit);

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ v: LAN_PROTOCOL_VERSION, token: 'tok-1' });
    });

    it('refuses to mint for a request without the account proof', async () => {
        await start();
        const token = await getToken();

        const res = await fetch(url(mintUrl), {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ path: 'pkg/web/static/index.html' }),
        });

        expect(res.status).toBe(403);
    });

    it('answers 404 when the build has no preview routes at all', async () => {
        previewGrantHandler = undefined;
        await start();
        const token = await getToken();

        const res = await fetch(url(mintUrl), signed(mintUrl, { token, body: { path: 'x.html' } }) as RequestInit);

        expect(res.status).toBe(404);
    });

    it('serves an asset by the token alone, with no headers it could not carry', async () => {
        // What a browser's `<link>` request looks like: no token, no proof — the URL is the grant.
        await start();

        const res = await fetch(url(assetUrl));

        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toBe('text/css; charset=utf-8');
        expect(Buffer.from(await res.arrayBuffer())).toEqual(CSS.bytes);
    });

    it('answers 404 for a token that grants nothing', async () => {
        await start();

        const res = await fetch(url('/lan/preview/unknown/pkg/web/static/style.css'));

        expect(res.status).toBe(404);
    });
});

describe('v0 memory routes', () => {
    const graph = {
        revision: '7',
        entities: [{ id: 'session:abc', baseType: 'session', baseId: 'abc', types: ['Session'], name: 'A', createdAt: 1, updatedAt: 2, disabled: false }],
        predicates: [],
        assertions: [],
        truncated: false,
    };
    const detail = {
        entity: { id: 'session:abc', baseType: 'session', baseId: 'abc', types: ['Session'], name: 'A', createdAt: 1, updatedAt: 2, disabled: false },
        assertions: [],
        incoming: [],
        ui: null,
    };

    it('serves the v0 graph and entity detail with the LAN bearer token', async () => {
        memoryHandler = {
            graph: () => graph,
            entityDetail: (id) => (id === 'session:abc' ? detail : undefined),
        };
        await start();

        expect((await fetch(url('/v0/memory/graph'))).status).toBe(401);
        const token = await getToken();

        const graphResponse = await fetch(url('/v0/memory/graph'), authorized(token));
        expect(graphResponse.status).toBe(200);
        expect(await graphResponse.json()).toEqual(graph);

        // Entity ids contain ':' and are encoded in the path segment; Fastify decodes them.
        const detailResponse = await fetch(url('/v0/memory/entities/session%3Aabc'), authorized(token));
        expect(detailResponse.status).toBe(200);
        expect(await detailResponse.json()).toEqual(detail);

        expect((await fetch(url('/v0/memory/entities/session%3Amissing'), authorized(token))).status).toBe(404);
    });

    it('answers 404 for a daemon that does not serve memory', async () => {
        memoryHandler = undefined;
        await start();
        const token = await getToken();
        expect((await fetch(url('/v0/memory/graph'), authorized(token))).status).toBe(404);
        expect((await fetch(url('/v0/memory/entities/session%3Aabc'), authorized(token))).status).toBe(404);
    });

    it('authors v0 memory writes with the token and account proof and returns the service shape', async () => {
        const writes: unknown[] = [];
        const entities: unknown[] = [];
        memoryHandler = {
            graph: () => graph,
            entityDetail: (id) => (id === 'session:abc' ? detail : undefined),
            request: async (body) => {
                writes.push(body);
                return body.request && typeof body.request === 'object' && (body.request as { op?: string }).op === 'retract'
                    ? { ok: true, retracted: true }
                    : { ok: true, assertion: { id: 'assertion-1', subjectId: 'session:abc' } };
            },
            createEntity: async (body) => {
                entities.push(body);
                return { ok: true, entity: { id: 'entity-1', types: [body.type], name: body.name } };
            },
        };
        await start();
        const token = await getToken();
        const longValue = 'x'.repeat(5_000);
        const assertionBody = {
            sessionId: 'sess-1',
            subjectId: 'session:abc',
            predicate: 'core/note',
            value: longValue,
            evidence: 'lan write',
            source: { kind: 'user', id: 'lan-tester' },
        };

        expect((await fetch(url('/v0/memory/assertions'), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(assertionBody),
        })).status).toBe(401);
        expect((await fetch(url('/v0/memory/assertions'), {
            method: 'POST',
            headers: { ...authorized(token).headers, 'content-type': 'application/json' },
            body: JSON.stringify(assertionBody),
        })).status).toBe(403);

        const assertionResponse = await fetch(url('/v0/memory/assertions'), signed('/v0/memory/assertions', {
            token,
            body: assertionBody,
        }));
        expect(assertionResponse.status).toBe(200);
        expect(await assertionResponse.json()).toMatchObject({ ok: true, assertion: { id: 'assertion-1' } });
        expect(writes[0]).toMatchObject({
            sessionId: 'sess-1',
            source: { kind: 'user', id: 'lan-tester' },
            request: {
                op: 'remember',
                subjectId: 'session:abc',
                predicateName: 'core/note',
                value: { kind: 'text', text: longValue },
            },
        });

        const entityResponse = await fetch(url('/v0/memory/entities'), signed('/v0/memory/entities', {
            token,
            body: { sessionId: 'sess-1', key: 'lan-note', type: 'Note', name: 'LAN Note' },
        }));
        expect(entityResponse.status).toBe(200);
        expect(await entityResponse.json()).toMatchObject({ ok: true, entity: { id: 'entity-1', name: 'LAN Note' } });
        expect(entities[0]).toMatchObject({ sessionId: 'sess-1', key: 'lan-note', type: 'Note', name: 'LAN Note' });

        const retractResponse = await fetch(url('/v0/memory/retract'), signed('/v0/memory/retract', {
            token,
            body: { sessionId: 'sess-1', assertionId: 'assertion-1', evidence: 'done' },
        }));
        expect(retractResponse.status).toBe(200);
        expect(await retractResponse.json()).toEqual({ ok: true, retracted: true });

        const invalidResponse = await fetch(url('/v0/memory/assertions'), signed('/v0/memory/assertions', {
            token,
            body: { sessionId: 'sess-1' },
        }));
        expect(invalidResponse.status).toBe(400);
    });

    it('answers 404 for memory writes when this daemon only serves reads', async () => {
        memoryHandler = {
            graph: () => graph,
            entityDetail: (id) => (id === 'session:abc' ? detail : undefined),
        };
        await start();
        const token = await getToken();
        const response = await fetch(url('/v0/memory/assertions'), signed('/v0/memory/assertions', {
            token,
            body: { sessionId: 'sess-1', subjectId: 'session:abc', predicate: 'core/note', value: 'x' },
        }));
        expect(response.status).toBe(404);
    });
});

describe('lanServer machine bootstrap route', () => {
    it('serves the wrapped machine key and encrypted records to an account proof without a bearer token', async () => {
        machineInfo = () => ({
            dataEncryptionKey: 'WRAPPED-MACHINE-KEY',
            metadata: 'ENC-METADATA',
            metadataVersion: 3,
            daemonState: 'ENC-DAEMON-STATE',
            daemonStateVersion: 2,
        });
        await start();
        const answer = await fetch(url('/lan/machine'), signed('/lan/machine'));
        expect(answer.status).toBe(200);
        expect(await answer.json()).toMatchObject({
            v: LAN_PROTOCOL_VERSION,
            machineId: 'machine-1',
            accountFingerprint: 'acct-fingerprint',
            dataEncryptionKey: 'WRAPPED-MACHINE-KEY',
            metadata: 'ENC-METADATA',
            metadataVersion: 3,
            daemonState: 'ENC-DAEMON-STATE',
            daemonStateVersion: 2,
        });
    });

    it('refuses the machine record without the account proof', async () => {
        machineInfo = () => ({ dataEncryptionKey: 'WRAPPED-MACHINE-KEY', metadataVersion: 0, daemonState: null, daemonStateVersion: 0 });
        await start();
        expect((await fetch(url('/lan/machine'))).status).toBe(403);
    });

    it('is absent on a daemon that does not expose its machine record', async () => {
        await start();
        expect((await fetch(url('/lan/machine'), signed('/lan/machine'))).status).toBe(404);
    });
});

describe('lanServer machine rpc route', () => {
    it('forwards a token+account-proof machine rpc and returns its encrypted result', async () => {
        const calls: Array<{ method: string; params: string }> = [];
        machineRpcHandler = async (request) => {
            calls.push(request);
            return { ok: true, result: 'CIPHER-RESULT' };
        };
        await start();
        const token = await getToken();
        const res = await fetch(url('/lan/rpc'), signed('/lan/rpc', { token, body: { method: 'bash', params: 'CIPHER-PARAMS' } }));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ v: LAN_PROTOCOL_VERSION, result: 'CIPHER-RESULT' });
        expect(calls).toEqual([{ method: 'bash', params: 'CIPHER-PARAMS' }]);
    });

    it('requires the machine token and the account proof', async () => {
        machineRpcHandler = async () => ({ ok: true, result: 'CIPHER-RESULT' });
        await start();
        const token = await getToken();
        const body = { method: 'bash', params: 'CIPHER-PARAMS' };
        expect((await fetch(url('/lan/rpc'), signed('/lan/rpc', { body }))).status).toBe(401);
        expect((await fetch(url('/lan/rpc'), {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(body),
        })).status).toBe(403);
    });

    it('refuses a method name that could address another scope or is malformed', async () => {
        machineRpcHandler = async () => ({ ok: true, result: 'CIPHER-RESULT' });
        await start();
        const token = await getToken();
        for (const method of ['machine-1:bash', '', 'x'.repeat(129)]) {
            const res = await fetch(url('/lan/rpc'), signed('/lan/rpc', { token, body: { method, params: 'C' } }));
            expect(res.status).toBe(400);
        }
        const missing = await fetch(url('/lan/rpc'), signed('/lan/rpc', { token, body: { method: 'bash' } }));
        expect(missing.status).toBe(400);
    });

    it('is absent on a daemon that does not forward machine rpcs', async () => {
        await start();
        const token = await getToken();
        const res = await fetch(url('/lan/rpc'), signed('/lan/rpc', { token, body: { method: 'bash', params: 'C' } }));
        expect(res.status).toBe(404);
    });
});

describe('lanServer machine metadata route', () => {
    it('forwards the encrypted metadata and expected version and returns the server-shaped ack', async () => {
        const calls: Array<{ metadata: string; expectedVersion: number }> = [];
        machineMetadataHandler = async (request) => {
            calls.push(request);
            return { result: 'success', version: request.expectedVersion + 1, metadata: request.metadata };
        };
        await start();
        const token = await getToken();
        const res = await fetch(url('/lan/machine/metadata'), signed('/lan/machine/metadata', {
            token,
            body: { metadata: 'CIPHER-METADATA', expectedVersion: 4 },
        }));
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
            v: LAN_PROTOCOL_VERSION,
            result: 'success',
            version: 5,
            metadata: 'CIPHER-METADATA',
        });
        expect(calls).toEqual([{ metadata: 'CIPHER-METADATA', expectedVersion: 4 }]);
    });

    it('requires the machine token and the account proof', async () => {
        machineMetadataHandler = async (request) => ({ result: 'success', version: request.expectedVersion + 1, metadata: request.metadata });
        await start();
        const token = await getToken();
        const body = { metadata: 'CIPHER-METADATA', expectedVersion: 1 };
        expect((await fetch(url('/lan/machine/metadata'), signed('/lan/machine/metadata', { body }))).status).toBe(401);
        expect((await fetch(url('/lan/machine/metadata'), {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify(body),
        })).status).toBe(403);
    });

    it('rejects a malformed body and is absent without a handler', async () => {
        await start();
        const token = await getToken();
        // No handler wired: 404 comes first, matching every other optional route.
        expect((await fetch(url('/lan/machine/metadata'), signed('/lan/machine/metadata', { token, body: { metadata: 'C', expectedVersion: 0 } }))).status).toBe(404);

        machineMetadataHandler = async (request) => ({ result: 'success', version: request.expectedVersion + 1, metadata: request.metadata });
        await server?.stop();
        await start();
        const freshToken = await getToken();
        for (const body of [
            { metadata: 'C' },
            { metadata: 1, expectedVersion: 0 },
            { metadata: 'C', expectedVersion: -1 },
            { metadata: 'C', expectedVersion: 1.5 },
        ]) {
            const res = await fetch(url('/lan/machine/metadata'), signed('/lan/machine/metadata', { token: freshToken, body }));
            expect(res.status).toBe(400);
        }
    });
});

const HAPPY_SESSION: LanSessionSummary = {
    happySessionId: 'happy-1',
    tag: 'happy-tag',
    sessionUid: 'happy-uid',
    directory: '/work/happy',
    agent: 'happy-agent',
    startedBy: 'daemon',
    isAlive: true,
};

type SseEvent = { id?: string; event: string; data: string };

async function openAgentWireSse(
    path: string,
    token: string,
    headers: Record<string, string> = {},
) {
    const controller = new AbortController();
    const res = await fetch(url(path), {
        headers: { authorization: `Bearer ${token}`, ...headers },
        signal: controller.signal,
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const next = async (): Promise<SseEvent> => {
        for (;;) {
            const boundary = buffer.indexOf('\n\n');
            if (boundary !== -1) {
                const raw = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                const event: SseEvent = { event: 'message', data: '' };
                const data: string[] = [];
                let hasField = false;
                for (const line of raw.split('\n')) {
                    if (line.startsWith('id:')) { event.id = line.slice(3).trim(); hasField = true; }
                    else if (line.startsWith('event:')) { event.event = line.slice(6).trim(); hasField = true; }
                    else if (line.startsWith('data:')) { data.push(line.slice(5).trimStart()); hasField = true; }
                }
                if (!hasField) continue; // retry / keepalive comment
                event.data = data.join('\n');
                return event;
            }
            const { done, value } = await reader.read();
            if (done) throw new Error('sse ended');
            buffer += decoder.decode(value, { stream: true });
        }
    };
    return {
        res,
        next,
        close: async () => {
            controller.abort();
            try { await reader.cancel(); } catch { /* already closed */ }
        },
    };
}

describe('lanServer agentwire SSE', () => {
    it('requires a token and restricts the stream to happy-agent sessions', async () => {
        SESSIONS.push(HAPPY_SESSION);
        try {
            await start();
            const token = await getToken();
            expect((await fetch(url('/agentwire/v1/sessions/happy-1/events'))).status).toBe(401);
            expect((await fetch(url('/agentwire/v1/sessions/sess-1/events'), authorized(token))).status).toBe(403);
            expect((await fetch(url('/agentwire/v1/sessions/missing/events'), authorized(token))).status).toBe(404);
        } finally {
            SESSIONS.pop();
        }
    });

    it('streams matching happy-agent frames with ids and keeps legacy snapshots out', async () => {
        SESSIONS.push(HAPPY_SESSION);
        snapshot = [
            { event: 'update', payload: { id: 'lan-1', seq: 0, body: { t: 'update-session', id: 'sess-1' }, createdAt: 1 } },
            { event: 'update', payload: { id: 'lan-2', seq: 0, body: { t: 'update-session', id: 'happy-1' }, createdAt: 2 } },
        ];
        try {
            await start();
            const token = await getToken();
            const sse = await openAgentWireSse('/agentwire/v1/sessions/happy-tag/events', token);
            try {
                expect(sse.res.status).toBe(200);
                expect(sse.res.headers.get('content-type')).toContain('text/event-stream');
                expect(sse.res.headers.get('cache-control')).toContain('no-cache');
                expect(sse.res.headers.get('x-accel-buffering')).toBe('no');
                expect(sse.res.headers.get('access-control-allow-origin')).toBe('*');

                const ready = await sse.next();
                expect(ready.event).toBe('ready');
                expect(JSON.parse(ready.data)).toMatchObject({
                    v: 1,
                    protocol: 'agentwire-sse-v1',
                    sessionId: 'happy-1',
                    cursor: 0,
                    resumed: false,
                });

                const snap = await sse.next();
                expect(snap.event).toBe('update');
                expect(snap.id).toBeUndefined();
                expect(JSON.parse(snap.data).body.id).toBe('happy-1');

                // A legacy session event never reaches a happy-agent subscriber, and the next
                // matching event proves the filter rather than merely the ordering.
                server!.broadcast('update', { id: 'lan-3', seq: 0, body: { t: 'update-session', id: 'sess-1' }, createdAt: 3 });
                server!.broadcast('update', { id: 'lan-4', seq: 0, body: { t: 'update-session', id: 'happy-1' }, createdAt: 4 });
                const firstLive = await sse.next();
                expect(firstLive).toMatchObject({ id: '1', event: 'update' });
                expect(JSON.parse(firstLive.data).body.id).toBe('happy-1');

                server!.broadcast('update', { id: 'lan-5', seq: 0, body: { t: 'update-session', id: 'sess-1' }, createdAt: 5 });
                server!.broadcast('delivered', { sessionId: 'happy-uid', localId: 'local-1', delivered: true });
                const secondLive = await sse.next();
                expect(secondLive).toMatchObject({ id: '2', event: 'delivered' });
                expect(JSON.parse(secondLive.data)).toEqual({ sessionId: 'happy-uid', localId: 'local-1', delivered: true });
            } finally {
                await sse.close();
            }
        } finally {
            snapshot = [];
            SESSIONS.pop();
        }
    });

    it('resumes from Last-Event-ID and resyncs when the replay window evicted the cursor', async () => {
        SESSIONS.push(HAPPY_SESSION);
        snapshot = [];
        try {
            await start();
            const token = await getToken();
            const first = await openAgentWireSse('/agentwire/v1/sessions/happy-1/events', token);
            expect((await first.next()).event).toBe('ready');
            server!.broadcast('update', { id: 'lan-1', seq: 0, body: { t: 'update-session', id: 'happy-1', rev: 1 }, createdAt: 1 });
            expect(await first.next()).toMatchObject({ id: '1', event: 'update' });
            await first.close();

            server!.broadcast('update', { id: 'lan-2', seq: 0, body: { t: 'update-session', id: 'happy-1', rev: 2 }, createdAt: 2 });
            const resumed = await openAgentWireSse('/agentwire/v1/sessions/happy-1/events', token, { 'last-event-id': '1' });
            try {
                const ready = await resumed.next();
                expect(JSON.parse(ready.data)).toMatchObject({ cursor: 2, resumed: true });
                expect(await resumed.next()).toMatchObject({ id: '2', event: 'update' });
                server!.broadcast('update', { id: 'lan-3', seq: 0, body: { t: 'update-session', id: 'happy-1', rev: 3 }, createdAt: 3 });
                expect(await resumed.next()).toMatchObject({ id: '3', event: 'update' });
            } finally {
                await resumed.close();
            }

            for (let rev = 4; rev <= 270; rev++) {
                server!.broadcast('update', { id: `lan-${rev}`, seq: 0, body: { t: 'update-session', id: 'happy-1', rev }, createdAt: rev });
            }
            const resynced = await openAgentWireSse('/agentwire/v1/sessions/happy-1/events', token, { 'last-event-id': '1' });
            try {
                const ready = JSON.parse((await resynced.next()).data);
                expect(ready).toMatchObject({ cursor: 270, resumed: false, reason: 'cursor_expired' });
                server!.broadcast('update', { id: 'lan-271', seq: 0, body: { t: 'update-session', id: 'happy-1', rev: 271 }, createdAt: 271 });
                expect(await resynced.next()).toMatchObject({ id: '271', event: 'update' });
            } finally {
                await resynced.close();
            }
        } finally {
            snapshot = [];
            SESSIONS.pop();
        }
    });
});


describe('lanServer Happy Harness Agent API', () => {
    it('requires a token and only exposes happy-agent sessions', async () => {
        SESSIONS.push(HAPPY_SESSION);
        agentApiHandler = async () => ({ ok: true, result: { agent: { id: 'happy-1', workspaceId: '/work/happy', status: 'idle' } } });
        try {
            await start();
            const token = await getToken();
            expect((await fetch(url('/v0/health'))).status).toBe(401);
            expect((await fetch(url('/v0/health'), authorized(token))).status).toBe(200);
            expect((await fetch(url('/v0/agents/sess-1/bootstrap'), authorized(token))).status).toBe(403);
            expect((await fetch(url('/v0/agents/missing/bootstrap'), authorized(token))).status).toBe(404);
            const ok = await fetch(url('/v0/agents/happy-uid/bootstrap'), authorized(token));
            expect(ok.status).toBe(200);
            expect(await ok.json()).toMatchObject({ agent: { id: 'happy-1' } });
        } finally {
            SESSIONS.pop();
        }
    });

    it('serves the live Happy Harness model catalog and falls back to a valid empty config', async () => {
        SESSIONS.push(HAPPY_SESSION);
        const config = {
            config: {
                defaults: { effort: 'medium', modelId: 'deepseek-flash', permissionMode: 'auto', providerId: 'happy' },
                models: {
                    'deepseek-flash': {
                        autoCompactWindow: 900_000,
                        contextWindow: 1_000_000,
                        defaultEffort: 'medium',
                        efforts: ['low', 'medium', 'high'],
                        name: 'deepseek-flash[1m]',
                        serviceTiers: [],
                        serviceTierOptions: [{ id: null, label: 'Regular' }],
                    },
                },
                providers: {
                    happy: {
                        enabled: true,
                        models: [{ enabled: true, id: 'deepseek-flash' }],
                        name: 'Happy Agent',
                        type: 'claude',
                    },
                },
            },
        };
        const calls: unknown[] = [];
        let available = true;
        agentApiHandler = async ({ request }) => {
            calls.push(request);
            if (request.op !== 'config') return { ok: false, error: 'bad op', reason: 'invalid' };
            return available
                ? { ok: true, result: config }
                : { ok: false, error: 'runtime unavailable', reason: 'error' };
        };
        try {
            await start();
            const token = await getToken();
            expect((await fetch(url('/v0/config'))).status).toBe(401);
            expect((await fetch(url('/v0/config?agentId=sess-1'), authorized(token))).status).toBe(403);
            const live = await fetch(url('/v0/config'), authorized(token));
            expect(live.status).toBe(200);
            expect(await live.json()).toEqual(config);
            expect(calls[0]).toEqual({ op: 'config' });

            const selected = await fetch(url('/v0/config?agentId=happy-uid'), authorized(token));
            expect(selected.status).toBe(200);
            expect((calls[1] as { op?: string }).op).toBe('config');

            // An unresponsive runtime keeps serving the last known catalog instead of
            // flickering the App's model picker while the session process is restarting.
            available = false;
            SESSIONS.pop();
            const cached = await fetch(url('/v0/config'), authorized(token));
            expect(cached.status).toBe(200);
            expect(await cached.json()).toEqual(config);

            // A fresh daemon that has never seen a Happy Harness runtime still answers with a
            // valid disabled catalog.
            await server!.stop();
            server = null;
            await start();
            const freshToken = await getToken();
            const empty = await fetch(url('/v0/config'), authorized(freshToken));
            expect(empty.status).toBe(200);
            expect(await empty.json()).toMatchObject({
                config: {
                    defaults: { providerId: 'happy', modelId: '', permissionMode: 'auto' },
                    models: {},
                    providers: { happy: { enabled: false, models: [], type: 'happy' } },
                },
            });
        } finally {
            if (SESSIONS.at(-1)?.happySessionId === 'happy-1') SESSIONS.pop();
        }
    });

    it('forwards the remaining official agent routes and PATCH config', async () => {
        SESSIONS.push(HAPPY_SESSION);
        const calls: Array<{ sessionId: string; request: any }> = [];
        const agent = { id: 'happy-1', workspaceId: '/work/happy', status: 'idle', version: 'v1' };
        const process = {
            id: 'proc-1',
            agentId: 'happy-1',
            command: 'sleep 60',
            status: 'running',
            exitCode: null,
            version: 'p1',
            startedAt: 10,
            endedAt: null,
        };
        agentApiHandler = async ({ sessionId, request }) => {
            calls.push({ sessionId, request });
            switch (request.op) {
                case 'getAgent':
                    return {
                        ok: true,
                        result: {
                            agent: { ...agent, lastCursor: '' },
                            slashCommands: [{ name: 'compact', hasArguments: false, description: 'Compact', kind: 'compaction' }],
                            profiles: [],
                        },
                    };
                case 'readAgent':
                    return { ok: true, result: { agent: { ...agent, unread: null }, slashCommands: [], profiles: [] } };
                case 'archiveAgent':
                    return { ok: true, result: { agent: { ...agent, archivedAt: 100 } } };
                case 'unarchiveAgent':
                    return { ok: true, result: { agent: { ...agent, archivedAt: null } } };
                case 'reorderAgent':
                    return { ok: true, result: { agent: { ...agent, orderKey: '5' } } };
                case 'reorderSubtask':
                    return { ok: true, result: { agent: { ...agent, id: sessionId, subtaskOrderKey: '5' } } };
                case 'getActivity':
                    return {
                        ok: true,
                        result: {
                            subagents: [{ id: 'child-1', workspaceId: '/work/happy', status: 'working', updatedAt: 12 }],
                            processes: [process],
                        },
                    };
                case 'getUsage':
                    return { ok: true, result: { context: { contextWindow: 1_000_000, contextTokens: 10, modelId: 'm', providerId: 'happy', approximate: false }, usage: {} } };
                case 'stopProcess':
                    return { ok: true, result: { process: { ...process, status: 'exited', exitCode: 0, endedAt: 20 } } };
                case 'patchConfig':
                    return {
                        ok: true,
                        result: {
                            config: {
                                defaults: { providerId: 'happy', modelId: 'deepseek-flash' },
                                settings: { showReasoning: false },
                            },
                        },
                    };
                default:
                    return { ok: false, error: 'bad op', reason: 'invalid' };
            }
        };
        const jsonHeaders = (token: string) => ({
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
        });
        try {
            await start();
            const token = await getToken();
            expect((await fetch(url('/v0/agents/happy-1'))).status).toBe(401);
            expect((await fetch(url('/v0/agents/sess-1'), authorized(token))).status).toBe(403);

            const read = await fetch(url('/v0/agents/happy-1'), authorized(token));
            expect(read.status).toBe(200);
            expect(await read.json()).toMatchObject({
                agent: { id: 'happy-1', lastCursor: '0' },
                slashCommands: [{ name: 'compact' }],
                profiles: [],
            });

            for (const [suffix, body] of [
                ['read', { mutationId: 'm-read' }],
                ['archive', { mutationId: 'm-archive' }],
                ['unarchive', {}],
                ['reorder', { afterId: null, mutationId: 'm-order' }],
                ['subtask-reorder', { afterId: null, mutationId: 'm-subtask' }],
            ] as const) {
                const res = await fetch(url(`/v0/agents/happy-1/${suffix}`), {
                    ...authorized(token),
                    method: 'POST',
                    headers: jsonHeaders(token),
                    body: JSON.stringify(body),
                });
                expect(res.status, suffix).toBe(200);
                expect(await res.json()).toMatchObject({ agent: { id: 'happy-1', lastCursor: '0' } });
            }

            const activity = await fetch(url('/v0/agents/happy-1/activity'), authorized(token));
            expect(activity.status).toBe(200);
            expect(await activity.json()).toMatchObject({
                subagents: [{ id: 'child-1', lastCursor: '0' }],
                processes: [{ id: 'proc-1' }],
            });

            const usage = await fetch(url('/v0/agents/happy-1/usage'), authorized(token));
            expect(usage.status).toBe(200);
            expect(await usage.json()).toMatchObject({
                context: { contextWindow: 1_000_000, contextTokens: 10 },
                usage: {},
            });

            const stopped = await fetch(url('/v0/agents/happy-1/processes/proc-1'), {
                ...authorized(token),
                method: 'DELETE',
            });
            expect(stopped.status).toBe(200);
            expect(await stopped.json()).toMatchObject({ process: { id: 'proc-1', status: 'exited' } });

            const patch = await fetch(url('/v0/config'), {
                ...authorized(token),
                method: 'PATCH',
                headers: jsonHeaders(token),
                body: JSON.stringify({ settings: { showReasoning: false }, mutationId: 'm-config' }),
            });
            expect(patch.status).toBe(200);
            expect(await patch.json()).toMatchObject({ config: { settings: { showReasoning: false } } });

            expect(calls.map((call) => call.request.op)).toEqual([
                'getAgent',
                'readAgent',
                'archiveAgent',
                'unarchiveAgent',
                'reorderAgent',
                'reorderSubtask',
                'getActivity',
                'getUsage',
                'stopProcess',
                'patchConfig',
            ]);
            expect(calls[1]!.request).toEqual({ op: 'readAgent', body: { mutationId: 'm-read' } });
            expect(calls[4]!.request).toEqual({
                op: 'reorderAgent',
                body: { afterId: null, mutationId: 'm-order' },
            });
            expect(calls[7]!.request).toEqual({ op: 'getUsage' });
            expect(calls[8]!.request).toEqual({ op: 'stopProcess', processId: 'proc-1' });
            expect(calls[9]!.request).toEqual({
                op: 'patchConfig',
                body: { settings: { showReasoning: false }, mutationId: 'm-config' },
            });
        } finally {
            if (SESSIONS.at(-1)?.happySessionId === 'happy-1') SESSIONS.pop();
        }
    });

    it('forwards bootstrap, messages, send and abort to the session process', async () => {
        SESSIONS.push(HAPPY_SESSION);
        const calls: Array<{ sessionId: string; request: unknown }> = [];
        agentApiHandler = async ({ sessionId, request }) => {
            calls.push({ sessionId, request });
            if (request.op === 'bootstrap') return { ok: true, result: { agent: { id: sessionId, workspaceId: '/work/happy', status: 'working' } } };
            if (request.op === 'messages') return { ok: true, result: { runs: [], hasMore: false } };
            if (request.op === 'send') return { ok: true, result: {} };
            if (request.op === 'answerQuestion') return { ok: true, result: { question: { id: 'q1', status: 'answered' } } };
            if (request.op === 'abort') return { ok: true, result: {} };
            return { ok: false, error: 'bad op', reason: 'invalid' };
        };
        try {
            await start();
            const token = await getToken();
            expect((await fetch(url('/v0/agents/happy-1/bootstrap'), authorized(token))).status).toBe(200);
            expect((await fetch(url('/v0/agents/happy-1/messages?limit=10'), authorized(token))).status).toBe(200);
            const send = await fetch(url('/v0/agents/happy-1/send'), {
                ...authorized(token),
                method: 'POST',
                headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
                body: JSON.stringify({ text: 'hello' }),
            });
            expect(send.status).toBe(200);
            const question = await fetch(url('/v0/agents/happy-1/question'), {
                ...authorized(token),
                method: 'POST',
                headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
                body: JSON.stringify({ questionId: 'q1', answers: { q0: ['Steve'] } }),
            });
            expect(question.status).toBe(200);
            expect(await question.json()).toMatchObject({ question: { id: 'q1', status: 'answered' } });
            const abort = await fetch(url('/v0/agents/happy-1/abort'), {
                ...authorized(token),
                method: 'POST',
            });
            expect(abort.status).toBe(200);
            expect(calls.map((call) => call.request)).toEqual([
                { op: 'bootstrap' },
                { op: 'messages', limit: 10 },
                { op: 'send', body: { text: 'hello' } },
                { op: 'answerQuestion', body: { questionId: 'q1', answers: { q0: ['Steve'] } } },
                { op: 'abort' },
            ]);
            expect(calls.every((call) => call.sessionId === 'happy-1')).toBe(true);
        } finally {
            SESSIONS.pop();
        }
    });

    it('forwards direct slash command invocations with encoded names and a 202 cursor response', async () => {
        SESSIONS.push(HAPPY_SESSION);
        const calls: Array<{ sessionId: string; request: any }> = [];
        agentApiHandler = async ({ sessionId, request }) => {
            calls.push({ sessionId, request });
            if (request.op !== 'invokeSlashCommand') return { ok: false, error: 'bad op', reason: 'invalid' };
            if (request.name === 'missing') return { ok: false, error: 'Unknown slash command "missing".', reason: 'absent' };
            if (request.name === 'busy') return { ok: false, error: 'compaction is already running', reason: 'conflict' };
            return {
                ok: true,
                result: {
                    agent: { id: sessionId, workspaceId: '/work/happy', status: 'idle' },
                    profiles: [],
                    slashCommands: [{ name: request.name, hasArguments: true, description: 'Skill', kind: 'skill' }],
                    command: { name: request.name, hasArguments: true, description: 'Skill', kind: 'skill' },
                },
            };
        };
        const jsonHeaders = (token: string) => ({
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
        });
        const mode = {
            providerId: 'happy',
            modelId: 'mock-model',
            effort: 'medium',
            serviceTier: null,
            permissionMode: 'auto',
        };
        try {
            await start();
            const token = await getToken();
            const invoked = await fetch(url('/v0/agents/happy-1/slash-commands/review%3Aauth'), {
                ...authorized(token),
                method: 'POST',
                headers: jsonHeaders(token),
                body: JSON.stringify({ arguments: 'focus on auth', mode, mutationId: 'm1' }),
            });
            expect(invoked.status).toBe(202);
            expect(await invoked.json()).toMatchObject({
                command: { name: 'review:auth', kind: 'skill' },
                slashCommands: [{ name: 'review:auth' }],
                cursor: expect.any(String),
            });
            expect(calls[0]).toEqual({
                sessionId: 'happy-1',
                request: {
                    op: 'invokeSlashCommand',
                    name: 'review:auth',
                    body: { arguments: 'focus on auth', mode, mutationId: 'm1' },
                },
            });
            expect((await fetch(url('/v0/agents/happy-1/slash-commands/missing'), {
                ...authorized(token),
                method: 'POST',
                headers: jsonHeaders(token),
                body: JSON.stringify({ mode }),
            })).status).toBe(404);
            expect((await fetch(url('/v0/agents/happy-1/slash-commands/busy'), {
                ...authorized(token),
                method: 'POST',
                headers: jsonHeaders(token),
                body: JSON.stringify({ mode }),
            })).status).toBe(409);
        } finally {
            SESSIONS.pop();
        }
    });

    it('forwards draft, mode, official question, retry/switch and sub-agent addressed operations', async () => {
        SESSIONS.push(HAPPY_SESSION);
        const calls: Array<{ sessionId: string; request: any }> = [];
        agentApiHandler = async ({ sessionId, request }) => {
            calls.push({ sessionId, request });
            if (request.op === 'bootstrap' && !request.subagent) {
                return {
                    ok: true,
                    result: {
                        agent: { id: sessionId, workspaceId: '/work/happy', status: 'working' },
                        draft: { value: null, updatedAt: null },
                        subagents: [{ id: 'child-1', workspaceId: '/work/happy', status: 'working' }],
                    },
                };
            }
            if (request.op === 'getDraft' || request.op === 'saveDraft') {
                return { ok: true, result: { draft: request.op === 'saveDraft' ? (request.body as { draft?: unknown }).draft ?? null : null } };
            }
            if (request.op === 'getMode') return { ok: true, result: { mode: request.subagent ? {} : null } };
            if (request.op === 'getPendingQuestion') return { ok: true, result: { question: null } };
            if (request.op === 'answerQuestion') return { ok: true, result: { question: { id: 'q1', status: 'answered' } } };
            if (request.op === 'send' || request.op === 'abort' || request.op === 'retryFailedTurn'
                || request.op === 'switchAndContinue') {
                return { ok: true, result: {} };
            }
            if (request.op === 'compact') {
                return {
                    ok: true,
                    result: {
                        agent: { id: sessionId, workspaceId: '/work/happy', status: 'working' },
                        profiles: [],
                        run: {
                            id: 'standalone:compaction:cmp1',
                            status: 'running',
                            startedAt: 200,
                            endedAt: null,
                            reason: null,
                            usage: {},
                            costUsd: null,
                        },
                        message: {
                            id: 'compaction:cmp1',
                            role: 'service',
                            createdAt: 200,
                            metadata: {},
                            runId: 'standalone:compaction:cmp1',
                            content: [{ type: 'compaction', status: 'running', trigger: 'manual' }],
                        },
                        slashCommands: [],
                    },
                };
            }
            return { ok: true, result: {} };
        };
        const jsonHeaders = (token: string) => ({
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
        });
        try {
            await start();
            const token = await getToken();
            // Reading the parent bootstrap teaches the daemon which process owns the child.
            expect((await fetch(url('/v0/agents/happy-1/bootstrap'), authorized(token))).status).toBe(200);
            const directChild = await fetch(url('/v0/agents/child-1/send'), {
                ...authorized(token),
                method: 'POST',
                headers: jsonHeaders(token),
                body: JSON.stringify({ text: 'follow up', delivery: 'steer' }),
            });
            expect(directChild.status).toBe(200);
            const queriedSend = await fetch(url('/v0/agents/happy-1/send?subagent=child-1'), {
                ...authorized(token),
                method: 'POST',
                headers: jsonHeaders(token),
                body: JSON.stringify({ text: 'again' }),
            });
            expect(queriedSend.status).toBe(200);
            expect((await fetch(url('/v0/agents/child-1/abort'), {
                ...authorized(token),
                method: 'POST',
                headers: jsonHeaders(token),
                body: JSON.stringify({ expectedRunId: 'run-1' }),
            })).status).toBe(200);
            expect((await fetch(url('/v0/agents/happy-1/draft'), authorized(token))).status).toBe(200);
            expect((await fetch(url('/v0/agents/happy-1/draft'), {
                ...authorized(token),
                method: 'PUT',
                headers: jsonHeaders(token),
                body: JSON.stringify({ draft: null, updatedAt: 10 }),
            })).status).toBe(200);
            expect((await fetch(url('/v0/agents/happy-1/mode'), authorized(token))).status).toBe(200);
            expect((await fetch(url('/v0/agents/happy-1/question'), authorized(token))).status).toBe(200);
            expect((await fetch(url('/v0/agents/happy-1/question/q1/answer'), {
                ...authorized(token),
                method: 'POST',
                headers: jsonHeaders(token),
                body: JSON.stringify({ answers: { q0: ['Steve'] } }),
            })).status).toBe(200);
            expect((await fetch(url('/v0/agents/happy-1/messages/msg-1/retry'), {
                ...authorized(token),
                method: 'POST',
            })).status).toBe(200);
            expect((await fetch(url('/v0/agents/happy-1/messages/msg-2/switch'), {
                ...authorized(token),
                method: 'POST',
                headers: jsonHeaders(token),
                body: JSON.stringify({ providerId: 'happy', modelId: 'opus' }),
            })).status).toBe(200);
            const compacted = await fetch(url('/v0/agents/happy-1/compact'), {
                ...authorized(token),
                method: 'POST',
            });
            expect(compacted.status).toBe(200);
            expect(await compacted.json()).toMatchObject({
                agent: { id: 'happy-1', status: 'working' },
                profiles: [],
                run: { id: 'standalone:compaction:cmp1', status: 'running', reason: null, endedAt: null, usage: {}, costUsd: null },
                message: { id: 'compaction:cmp1', role: 'service', runId: 'standalone:compaction:cmp1' },
                slashCommands: [],
                cursor: expect.any(String),
            });

            expect(calls[1]).toEqual({
                sessionId: 'happy-1',
                request: { op: 'send', subagent: 'child-1', body: { text: 'follow up', delivery: 'steer' } },
            });
            expect(calls[2]).toEqual({
                sessionId: 'happy-1',
                request: { op: 'send', subagent: 'child-1', body: { text: 'again' } },
            });
            expect(calls[3]).toMatchObject({
                sessionId: 'happy-1',
                request: { op: 'abort', subagent: 'child-1', expectedRunId: 'run-1' },
            });
            expect(calls[4]).toEqual({ sessionId: 'happy-1', request: { op: 'getDraft' } });
            expect(calls[5]).toEqual({
                sessionId: 'happy-1',
                request: { op: 'saveDraft', body: { draft: null, updatedAt: 10 } },
            });
            expect(calls[6]).toEqual({ sessionId: 'happy-1', request: { op: 'getMode' } });
            expect(calls[7]).toEqual({ sessionId: 'happy-1', request: { op: 'getPendingQuestion' } });
            expect(calls[8]).toEqual({
                sessionId: 'happy-1',
                request: { op: 'answerQuestion', body: { questionId: 'q1', answers: { q0: ['Steve'] } } },
            });
            expect(calls[9]).toEqual({ sessionId: 'happy-1', request: { op: 'retryFailedTurn', messageId: 'msg-1', body: undefined } });
            expect(calls[10]).toMatchObject({
                sessionId: 'happy-1',
                request: { op: 'switchAndContinue', messageId: 'msg-2', body: { providerId: 'happy', modelId: 'opus' } },
            });
            expect(calls[11]).toEqual({ sessionId: 'happy-1', request: { op: 'compact' } });
        } finally {
            SESSIONS.pop();
        }
    });

    it('maps invalid and unsupported Agent API answers to HTTP failures', async () => {
        SESSIONS.push(HAPPY_SESSION);
        agentApiHandler = async () => ({ ok: false, error: 'send requires text', reason: 'invalid' });
        try {
            await start();
            const token = await getToken();
            expect((await fetch(url('/v0/agents/happy-1/send'), {
                ...authorized(token),
                method: 'POST',
                headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
                body: JSON.stringify({}) ,
            })).status).toBe(400);
            agentApiHandler = async () => ({ ok: false, error: 'agent-api-unsupported' });
            expect((await fetch(url('/v0/agents/happy-1/bootstrap'), authorized(token))).status).toBe(501);
        } finally {
            SESSIONS.pop();
        }
    });
});


describe('lanServer Happy Harness Agent API SSE', () => {
    it('requires a token and filters a session stream to happy-agent sessions', async () => {
        SESSIONS.push(HAPPY_SESSION);
        try {
            await start();
            const token = await getToken();
            expect((await fetch(url('/v0/events/stream?agentId=happy-1'))).status).toBe(401);
            expect((await fetch(url('/v0/events/stream?agentId=sess-1'), authorized(token))).status).toBe(403);
            expect((await fetch(url('/v0/events/stream?agentId=missing'), authorized(token))).status).toBe(404);
            const sse = await openAgentWireSse('/v0/events/stream?agentId=happy-1', token);
            try {
                expect(sse.res.status).toBe(200);
                expect(sse.res.headers.get('content-type')).toContain('text/event-stream');
                expect(sse.res.headers.get('x-accel-buffering')).toBe('no');
            } finally {
                await sse.close();
            }
        } finally {
            SESSIONS.pop();
        }
    });

    it('streams official Agent API events with cursors and skips non-happy sessions', async () => {
        SESSIONS.push(HAPPY_SESSION);
        try {
            await start();
            const token = await getToken();
            const sse = await openAgentWireSse('/v0/events/stream?agentId=happy-tag', token);
            try {
                server!.broadcastAgentApiEvent('sess-1', {
                    type: 'message.created',
                    payload: { agentId: 'sess-1', runId: 'r1', message: { id: 'm1', role: 'agent', createdAt: 1, metadata: {}, content: [] } },
                });
                server!.broadcastAgentApiEvent('happy-1', {
                    type: 'run.started',
                    payload: { agentId: 'happy-1', run: { id: 'turn:t1', status: 'running', startedAt: 1 }, acceptedMessageIds: null },
                });
                const event = await sse.next();
                expect(event).toMatchObject({ id: '1', event: 'run.started' });
                expect(JSON.parse(event.data)).toMatchObject({
                    type: 'run.started',
                    cursor: '1',
                    payload: { agentId: 'happy-1', run: { id: 'turn:t1' } },
                });
            } finally {
                await sse.close();
            }
        } finally {
            SESSIONS.pop();
        }
    });

    it('returns the daemon event cursor on bootstrap/messages and replays from cursor 0', async () => {
        SESSIONS.push(HAPPY_SESSION);
        agentApiHandler = async () => ({ ok: true, result: { agent: { id: 'happy-1', workspaceId: '/work/happy', status: 'idle' } } });
        try {
            await start();
            const token = await getToken();
            server!.broadcastAgentApiEvent('happy-1', {
                type: 'message.created',
                payload: { agentId: 'happy-1', runId: 'turn:t1', message: { id: 'm1', role: 'agent', createdAt: 1, metadata: {}, content: [] } },
            });
            const bootstrap = await (await fetch(url('/v0/agents/happy-1/bootstrap'), authorized(token))).json() as { cursor?: string };
            expect(bootstrap.cursor).toBe('1');
            const messages = await (await fetch(url('/v0/agents/happy-1/messages'), authorized(token))).json() as { cursor?: string };
            expect(messages.cursor).toBe('1');

            const sse = await openAgentWireSse('/v0/events/stream?agentId=happy-1', token, { 'last-event-id': '0' });
            try {
                expect(await sse.next()).toMatchObject({ id: '1', event: 'message.created' });
            } finally {
                await sse.close();
            }
        } finally {
            SESSIONS.pop();
        }
    });

    it('replays from Last-Event-ID and keeps the live sequence', async () => {
        SESSIONS.push(HAPPY_SESSION);
        try {
            await start();
            const token = await getToken();
            const first = await openAgentWireSse('/v0/events/stream?agentId=happy-1', token);
            server!.broadcastAgentApiEvent('happy-1', {
                type: 'message.delta',
                payload: { agentId: 'happy-1', runId: 'turn:t1', messageId: 'a1', blockIndex: 0, offset: 0, append: 'a' },
            });
            expect(await first.next()).toMatchObject({ id: '1', event: 'message.delta' });
            await first.close();

            server!.broadcastAgentApiEvent('happy-1', {
                type: 'message.delta',
                payload: { agentId: 'happy-1', runId: 'turn:t1', messageId: 'a1', blockIndex: 0, offset: 1, append: 'b' },
            });
            const resumed = await openAgentWireSse('/v0/events/stream?agentId=happy-1', token, { 'last-event-id': '1' });
            try {
                expect(await resumed.next()).toMatchObject({ id: '2', event: 'message.delta' });
                server!.broadcastAgentApiEvent('happy-1', {
                    type: 'run.finished',
                    payload: { agentId: 'happy-1', run: { id: 'turn:t1', status: 'completed' } },
                });
                expect(await resumed.next()).toMatchObject({ id: '3', event: 'run.finished' });
            } finally {
                await resumed.close();
            }
        } finally {
            SESSIONS.pop();
        }
    });
});
