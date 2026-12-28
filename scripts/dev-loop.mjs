#!/usr/bin/env node
/**
 * One isolated Happy loop for UI work.
 *
 * Starts a local happy-server on PGlite, creates (or reuses) a test account, starts the web App
 * against that server, and runs the dev-loop Playwright suite. Every piece lives under
 * `.dev-loop/`; the stable daemon, `~/.happy`, the production server and the production relay are
 * not touched.
 *
 * Usage:
 *   node scripts/dev-loop.mjs            # start, test, tear down
 *   node scripts/dev-loop.mjs --keep     # leave server + web running for manual inspection
 *   node scripts/dev-loop.mjs --perf     # seed the 2,000-message fixture and run the perf lane
 *
 * Environment:
 *   HAPPY_DEV_LOOP_SERVER_PORT  default 3305 (deliberately not the documented dev 3005)
 *   HAPPY_DEV_LOOP_WEB_PORT     default 8082
 */

import { spawn, spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDataKeyCliHome } from './dev-loop-data-key.mjs';

// The same secretbox the legacy account encryption uses; the dev-loop account is a legacy one.
const nacl = createRequire(import.meta.url)('tweetnacl');

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(repoRoot, 'packages/happy-app');
const serverDir = path.join(repoRoot, 'packages/happy-server');
const loopDir = path.join(repoRoot, '.dev-loop');
const logsDir = path.join(loopDir, 'logs');
const serverDataDir = path.join(loopDir, 'server');
const accountFile = path.join(loopDir, 'account.json');
/** Isolated CLI home with dataKey credentials derived from the dev-loop account seed. */
const dataKeyCliHome = path.join(loopDir, 'cli-data');
const masterSecretFile = path.join(loopDir, 'master-secret');
const serverPidFile = path.join(loopDir, 'server.pid');
const webPidFile = path.join(loopDir, 'web.pid');
const webDistDir = path.join(loopDir, 'web-dist');
const artifactsDir = path.join(loopDir, 'artifacts');
/** The layout fixture's id changes with a fresh database, so the iOS flow reads it here. */
const fixtureSessionIdFile = path.join(loopDir, 'happy-dev-session-id');
/** The archived fixture's id, for the iOS archive-toggle flow. */
const archivedSessionIdFile = path.join(loopDir, 'happy-dev-archived-id');
/** The project fixture's id, for the iOS grouping flow. */
const projectSessionIdFile = path.join(loopDir, 'happy-dev-project-id');
/** The sub-agent fixture's session and child ids, for the iOS read-only chat flow. */
const subagentSessionIdFile = path.join(loopDir, 'happy-dev-subagent-id');
const subagentAgentIdFile = path.join(loopDir, 'happy-dev-subagent-agent-id');
/** The second chat in the project's own checkout, and the worktree chat. */
const projectChat2IdFile = path.join(loopDir, 'happy-dev-project-chat-2-id');
const projectChat3IdFile = path.join(loopDir, 'happy-dev-project-chat-3-id');
const projectWorktreeIdFile = path.join(loopDir, 'happy-dev-project-worktree-id');

const serverPort = Number(process.env.HAPPY_DEV_LOOP_SERVER_PORT ?? 3305);
const webPort = Number(process.env.HAPPY_DEV_LOOP_WEB_PORT ?? 8082);
const keep = process.argv.includes('--keep');
const serverOnly = process.argv.includes('--server-only');
/** The performance lane against the exported, minified web bundle instead of the dev server. */
const perfProduction = process.argv.includes('--perf-production');
/** The performance lane: seed the 2,000-message fixture and run only the perf spec. */
const perf = process.argv.includes('--perf') || perfProduction;
const webProduction = perfProduction || process.env.HAPPY_DEV_LOOP_WEB_PRODUCTION === '1';
if (perf) {
    // Set before main() seeds the fixtures; `--perf` always needs the large session.
    process.env.HAPPY_DEV_LOOP_LARGE = '1';
}
const serverUrl = `http://127.0.0.1:${serverPort}`;
const webUrl = `http://127.0.0.1:${webPort}`;

const log = (message) => console.log(`[dev-loop] ${message}`);
const children = [];

function fail(message) {
    console.error(`[dev-loop] ${message}`);
    process.exitCode = 1;
    throw new Error(message);
}

async function fetchStatus(url) {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
        return response.status;
    } catch {
        return 0;
    }
}

async function waitForHttp(url, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const status = await fetchStatus(url);
        if (status > 0 && status < 500) return;
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    fail(`timed out waiting for ${url}`);
}

async function ensureDirs() {
    for (const dir of [loopDir, logsDir, serverDataDir, artifactsDir]) {
        await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    }
}

async function masterSecret() {
    try {
        return (await fsp.readFile(masterSecretFile, 'utf8')).trim();
    } catch {
        const secret = randomBytes(32).toString('hex');
        await fsp.writeFile(masterSecretFile, secret + '\n', { mode: 0o600 });
        return secret;
    }
}

function startLogged(name, command, args, options) {
    const logPath = path.join(logsDir, `${name}.log`);
    const fd = fs.openSync(logPath, 'a');
    const child = spawn(command, args, {
        ...options,
        detached: true,
        stdio: ['ignore', fd, fd],
    });
    child.unref();
    children.push({ name, child, logPath });
    return child;
}

async function stopChild(entry) {
    if (!entry) return;
    try {
        process.kill(-entry.child.pid, 'SIGTERM');
    } catch {
        // already gone
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
        process.kill(-entry.child.pid, 'SIGKILL');
    } catch {
        // already gone
    }
}

async function ensureServer(secret) {
    const health = await fetchStatus(`${serverUrl}/health`);
    if (health === 200) {
        log(`reusing the server already listening on ${serverUrl}`);
        return null;
    }
    if (health !== 0) {
        fail(`${serverUrl} answered ${health}; refusing to reuse it`);
    }

    log('applying migrations to the isolated PGlite database');
    const env = {
        ...process.env,
        DATA_DIR: serverDataDir,
        PGLITE_DIR: path.join(serverDataDir, 'pglite'),
        PORT: String(serverPort),
        PUBLIC_URL: serverUrl,
        METRICS_ENABLED: 'false',
        NODE_ENV: 'development',
        HANDY_MASTER_SECRET: secret,
    };
    const migrate = spawnSync('bun', ['sources/standalone.ts', 'migrate'], {
        cwd: serverDir,
        env,
        stdio: 'inherit',
    });
    if (migrate.status !== 0) {
        fail('server migrations failed');
    }

    const child = startLogged('server', 'bun', ['sources/standalone.ts', 'serve'], {
        cwd: serverDir,
        env,
    });
    await fsp.writeFile(serverPidFile, String(child.pid));
    await waitForHttp(`${serverUrl}/health`, 60_000);
    log(`server ready at ${serverUrl}`);
    return children.find((entry) => entry.child === child);
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** The same user-readable form the App's restore screen accepts (base32, groups of five). */
function backupKeyForSecret(secret) {
    const bytes = Buffer.from(secret, 'base64url');
    let buffer = 0;
    let bufferLength = 0;
    let encoded = '';
    for (const byte of bytes) {
        buffer = (buffer << 8) | byte;
        bufferLength += 8;
        while (bufferLength >= 5) {
            bufferLength -= 5;
            encoded += BASE32[(buffer >> bufferLength) & 0x1f];
        }
    }
    if (bufferLength > 0) {
        encoded += BASE32[(buffer << (5 - bufferLength)) & 0x1f];
    }
    return encoded.match(/.{1,5}/g).join('-');
}

function keyPairFromSeed(seed) {
    // PKCS#8 wrapper for an Ed25519 private key: fixed prefix + the 32-byte seed.
    const pkcs8 = Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'),
        seed,
    ]);
    const privateKey = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
    const publicKey = createPublicKey(privateKey)
        .export({ format: 'der', type: 'spki' })
        .subarray(-32);
    return { privateKey, publicKey };
}

async function createAccount() {
    const seed = randomBytes(32);
    const { privateKey, publicKey } = keyPairFromSeed(seed);
    const challenge = randomBytes(32);
    const signature = sign(null, challenge, privateKey);
    const response = await fetch(`${serverUrl}/v1/auth`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            publicKey: publicKey.toString('base64'),
            challenge: challenge.toString('base64'),
            signature: signature.toString('base64'),
        }),
    });
    const answer = await response.json();
    if (!response.ok || typeof answer.token !== 'string') {
        fail(`account creation failed: ${response.status} ${JSON.stringify(answer)}`);
    }
    const account = {
        serverUrl,
        token: answer.token,
        // The App decodes this as a base64url 32-byte Ed25519 seed.
        secret: seed.toString('base64url'),
        // The iOS restore screen accepts this human-readable form without auto-capitalization.
        backupKey: backupKeyForSecret(seed.toString('base64url')),
    };
    await fsp.writeFile(accountFile, JSON.stringify(account, null, 2) + '\n', { mode: 0o600 });
    return account;
}

async function profileStatus(token) {
    try {
        const response = await fetch(`${serverUrl}/v1/account/profile`, {
            headers: { authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(3000),
        });
        return response.status;
    } catch {
        return 0;
    }
}

async function ensureAccount() {
    try {
        const stored = JSON.parse(await fsp.readFile(accountFile, 'utf8'));
        if (stored.serverUrl === serverUrl && typeof stored.token === 'string' && (await profileStatus(stored.token)) === 200) {
            if (typeof stored.backupKey !== 'string') {
                stored.backupKey = backupKeyForSecret(stored.secret);
                await fsp.writeFile(accountFile, JSON.stringify(stored, null, 2) + '\n', { mode: 0o600 });
            }
            log('reusing the isolated test account');
            return stored;
        }
    } catch {
        // missing or stale; create a new one
    }
    log('creating an isolated test account');
    return createAccount();
}

/**
 * One session row for the layout tests.
 *
 * The web suite asserts the sidebar's row rhythm against a session named `happy-dev-session`.
 * A daemon lane can create a real one, but the suite must not depend on the daemon being paired;
 * this writes the same encrypted row through the server API. The tag is stable, so re-running the
 * loop loads the existing session instead of stacking another one.
 */
async function seedDevSession(account) {
    const secret = Buffer.from(account.secret, 'base64url');
    const metadata = {
        path: '/tmp/happy-dev-session',
        host: 'dev-loop',
        version: 'dev-loop',
        os: 'darwin',
        machineId: '00000000-0000-4000-8000-000000000000',
        flavor: 'claude',
        startedFromDaemon: false,
        sandbox: null,
        dangerouslySkipPermissions: false,
    };
    const nonce = randomBytes(nacl.secretbox.nonceLength);
    const ciphertext = nacl.secretbox(Buffer.from(JSON.stringify(metadata)), nonce, secret);
    const payload = Buffer.concat([nonce, Buffer.from(ciphertext)]).toString('base64');
    const response = await fetch(`${serverUrl}/v1/sessions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${account.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            tag: 'happy-dev-session',
            metadata: payload,
            agentState: null,
        }),
    });
    if (!response.ok) {
        fail(`session fixture creation failed: ${response.status} ${await response.text()}`);
    }
    const sessionId = (await response.json())?.session?.id;
    if (typeof sessionId !== 'string') {
        fail('session fixture creation returned no session id');
    }

    // One prompt and a settled Edit turn under it. The session-protocol shape is the one the web
    // loop enables; the server dedupes on localId, so re-running the loop is a no-op. The tool
    // row is what the web suite and the iOS flow open to reach the diff detail without a paired
    // daemon; its timestamp is far enough in the past that the turn settles on first render.
    const encryptRecord = (record) => {
        const nonce = randomBytes(nacl.secretbox.nonceLength);
        const ciphertext = nacl.secretbox(Buffer.from(JSON.stringify(record)), nonce, secret);
        return Buffer.concat([nonce, Buffer.from(ciphertext)]).toString('base64');
    };
    const promptLocalId = 'dev-loop-user-1';
    const promptRecord = {
        role: 'session',
        content: {
            id: promptLocalId,
            time: Date.now() - 60_000,
            role: 'user',
            ev: { t: 'text', text: 'Hello from the dev loop' },
        },
        meta: { sentFrom: 'cli' },
    };
    const promptResponse = await fetch(`${serverUrl}/v3/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${account.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            messages: [{ content: encryptRecord(promptRecord), localId: promptLocalId }],
        }),
    });
    if (!promptResponse.ok) {
        fail(`session fixture message failed: ${promptResponse.status} ${await promptResponse.text()}`);
    }

    // The prompt may already exist from an earlier run; its stored time is what the turn is
    // measured from, so the Edit events sit right after it instead of inventing a newer turn.
    let promptTime = promptRecord.content.time;
    const storedResponse = await fetch(`${serverUrl}/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
        headers: { authorization: `Bearer ${account.token}` },
    });
    if (storedResponse.ok) {
        const stored = await storedResponse.json();
        const prompt = stored.messages?.find((message) => message.localId === promptLocalId);
        if (typeof prompt?.createdAt === 'number') {
            promptTime = prompt.createdAt;
        }
    }

    const editBefore = Array.from({ length: 30 }, (_, index) => `row ${index + 1}: keep this line`);
    const editAfter = editBefore.map((line, index) =>
        index === 4 || index === 14 || index === 24 ? `${line} (edited)` : line);
    const turn = 'dev-loop-edit-turn';
    const toolRecords = [
        {
            role: 'session',
            content: { id: 'dev-loop-edit-start', time: promptTime + 1000, role: 'agent', turn, ev: { t: 'turn-start' } },
            meta: { sentFrom: 'cli' },
        },
        {
            role: 'session',
            content: {
                id: 'dev-loop-edit-call',
                time: promptTime + 2000,
                role: 'agent',
                turn,
                ev: {
                    t: 'tool-call-start',
                    call: 'dev-loop-edit-1',
                    name: 'Edit',
                    title: 'demo.ts',
                    description: 'Edit /tmp/happy-dev-session/demo.ts',
                    args: {
                        file_path: '/tmp/happy-dev-session/demo.ts',
                        old_string: editBefore.join('\n'),
                        new_string: editAfter.join('\n'),
                    },
                },
            },
            meta: { sentFrom: 'cli' },
        },
        {
            role: 'session',
            content: {
                id: 'dev-loop-edit-result',
                time: promptTime + 3000,
                role: 'agent',
                turn,
                ev: { t: 'tool-call-end', call: 'dev-loop-edit-1', result: 'File updated' },
            },
            meta: { sentFrom: 'cli' },
        },
        {
            role: 'session',
            content: {
                id: 'dev-loop-edit-end',
                time: promptTime + 4000,
                role: 'agent',
                turn,
                ev: { t: 'turn-end', status: 'completed', reason: 'completed' },
            },
            meta: { sentFrom: 'cli' },
        },
    ];
    const toolResponse = await fetch(`${serverUrl}/v3/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${account.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            messages: toolRecords.map((record) => ({
                content: encryptRecord(record),
                localId: record.content.id,
            })),
        }),
    });
    if (!toolResponse.ok) {
        fail(`session fixture tool turn failed: ${toolResponse.status} ${await toolResponse.text()}`);
    }

    await fsp.writeFile(fixtureSessionIdFile, `${sessionId}\n`, { mode: 0o600 });
    log('seeded the happy-dev-session fixture');
}

/**
 * One session with a finished sub-agent and its own transcript, so the read-only sub-agent chat
 * has real data with no paired daemon.
 *
 * The envelopes are the session protocol's shape: a main Task tool call, then the child's own
 * `subagent`/`taskCall` envelopes (start, text, tool call/result, stop), then the Task result and
 * turn end. Message ids are stable, so re-running the loop is a no-op; the canonical record in
 * `agentState.subagents` is written over the session's own socket because the HTTP create route
 * has no agentState write. The App's reader has no daemon for this session, which is exactly the
 * server-channel fallback path the sub-agent page is meant to use.
 */
async function seedSubagentSession(account) {
    const secret = Buffer.from(account.secret, 'base64url');
    const now = Date.now();
    const subagentId = 'e13niel3tbs7hwpvlpbjojb2';
    const taskCall = 'dev-loop-task-call';
    const turn = 'dev-loop-subagent-turn';
    const metadata = {
        path: '/tmp/happy-dev-subagent',
        host: 'dev-loop',
        version: 'dev-loop',
        os: 'darwin',
        machineId: '00000000-0000-4000-8000-000000000000',
        flavor: 'claude',
        startedFromDaemon: false,
        sandbox: null,
        dangerouslySkipPermissions: false,
    };
    const seal = (record) => {
        const nonce = randomBytes(nacl.secretbox.nonceLength);
        const ciphertext = nacl.secretbox(Buffer.from(JSON.stringify(record)), nonce, secret);
        return Buffer.concat([nonce, Buffer.from(ciphertext)]).toString('base64');
    };
    const sessionResponse = await fetch(`${serverUrl}/v1/sessions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${account.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({ tag: 'happy-dev-subagent', metadata: seal(metadata), agentState: null }),
    });
    if (!sessionResponse.ok) {
        fail(`subagent fixture creation failed: ${sessionResponse.status} ${await sessionResponse.text()}`);
    }
    const created = await sessionResponse.json();
    const sessionId = created?.session?.id;
    const agentStateVersion = created?.session?.agentStateVersion ?? 0;
    if (typeof sessionId !== 'string') {
        fail('subagent fixture creation returned no session id');
    }

    const envelope = (id, time, role, extra, ev) => ({
        role: 'session',
        content: {
            id,
            time,
            role,
            ...(role === 'agent' ? { turn } : {}),
            ...extra,
            ev,
        },
        meta: { sentFrom: 'cli' },
    });
    const records = [
        envelope('dev-loop-subagent-prompt', now - 60_000, 'user', {}, {
            t: 'text',
            text: 'Audit the parser for edge cases',
        }),
        envelope('dev-loop-subagent-turn-start', now - 59_000, 'agent', {}, { t: 'turn-start' }),
        envelope('dev-loop-subagent-task-call', now - 58_000, 'agent', {}, {
            t: 'tool-call-start',
            call: taskCall,
            name: 'Task',
            title: 'Audit the parser',
            description: 'Audit the parser',
            args: {
                description: 'Audit the parser',
                prompt: 'Audit the parser for edge cases',
                subagent_type: 'Explore',
            },
        }),
        envelope('dev-loop-subagent-start', now - 57_000, 'agent', { subagent: subagentId, taskCall }, {
            t: 'start',
            title: 'Audit the parser',
        }),
        envelope('dev-loop-subagent-text', now - 56_000, 'agent', { subagent: subagentId, taskCall }, {
            t: 'text',
            text: 'I am checking the parser edge cases.',
        }),
        envelope('dev-loop-subagent-tool-call', now - 55_000, 'agent', { subagent: subagentId, taskCall }, {
            t: 'tool-call-start',
            call: 'dev-loop-subagent-read',
            name: 'Read',
            title: 'parser.ts',
            description: 'Read parser.ts',
            args: { file_path: '/tmp/happy-dev-subagent/parser.ts' },
        }),
        envelope('dev-loop-subagent-tool-result', now - 54_000, 'agent', { subagent: subagentId, taskCall }, {
            t: 'tool-call-end',
            call: 'dev-loop-subagent-read',
            result: 'export function parse(input: string) { return input.trim(); }',
        }),
        envelope('dev-loop-subagent-stop', now - 53_000, 'agent', { subagent: subagentId, taskCall }, { t: 'stop' }),
        envelope('dev-loop-subagent-task-result', now - 52_000, 'agent', {}, {
            t: 'tool-call-end',
            call: taskCall,
            result: 'Audit complete: no issues found.',
        }),
        envelope('dev-loop-subagent-reply', now - 51_000, 'agent', {}, {
            t: 'text',
            text: 'The parser audit found no issues.',
        }),
        envelope('dev-loop-subagent-turn-end', now - 50_000, 'agent', {}, {
            t: 'turn-end',
            status: 'completed',
            reason: 'completed',
        }),
    ];
    const messageResponse = await fetch(`${serverUrl}/v3/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${account.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            messages: records.map((record) => ({
                content: seal(record),
                localId: record.content.id,
            })),
        }),
    });
    if (!messageResponse.ok) {
        fail(`subagent fixture messages failed: ${messageResponse.status} ${await messageResponse.text()}`);
    }

    // Publish the canonical sub-agent record over the session's own socket: the HTTP create route
    // accepts no agentState write, and the rail/agents page read this record.
    const { io } = createRequire(import.meta.url)('socket.io-client');
    const agentState = {
        subagents: [{
            id: subagentId,
            taskCall,
            agentType: 'Explore',
            description: 'Audit the parser',
            status: 'completed',
            startedAt: now - 57_000,
            updatedAt: now - 53_000,
            // No prompt field: like records written by older CLIs, the App must recover it from
            // the parent Task tool call in the main transcript.
            startModel: 'claude-opus-5-5',
            model: 'claude-sonnet-4-5',
        }],
    };
    const socket = io(serverUrl, {
        auth: { token: account.token, clientType: 'session-scoped', sessionId },
        path: '/v1/updates',
        transports: ['websocket'],
        reconnection: false,
        timeout: 10_000,
    });
    try {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('subagent fixture socket connect timed out')), 15_000);
            socket.once('connect', () => { clearTimeout(timer); resolve(); });
            socket.once('connect_error', (error) => { clearTimeout(timer); reject(error); });
        });
        let expectedVersion = agentStateVersion;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const answer = await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('subagent fixture update-state timed out')), 10_000);
                socket.emit('update-state', {
                    sid: sessionId,
                    expectedVersion,
                    agentState: seal(agentState),
                }, (response) => {
                    clearTimeout(timer);
                    resolve(response);
                });
            });
            if (answer?.result === 'success') {
                break;
            }
            if (answer?.result === 'version-mismatch' && typeof answer.version === 'number' && attempt < 2) {
                expectedVersion = answer.version;
                continue;
            }
            fail(`subagent fixture agentState update failed: ${JSON.stringify(answer)}`);
        }
    } finally {
        socket.disconnect();
    }

    await fsp.writeFile(subagentSessionIdFile, `${sessionId}\n`, { mode: 0o600 });
    await fsp.writeFile(subagentAgentIdFile, `${subagentId}\n`, { mode: 0o600 });
    log('seeded the happy-dev-subagent fixture');
}

/**
 * One archived session, so the home can prove the archive divider without waiting for a person
 * to archive something on a machine. It carries the CLI's own lifecycle stamp and a turn-end
 * three days back, which is the date group the archived row draws under.
 */
async function seedArchivedSession(account) {
    const secret = Buffer.from(account.secret, 'base64url');
    const archivedAt = Date.now() - 3 * 24 * 60 * 60 * 1000;
    const metadata = {
        path: '/tmp/happy-dev-archived',
        host: 'dev-loop',
        version: 'dev-loop',
        os: 'darwin',
        machineId: '00000000-0000-4000-8000-000000000000',
        flavor: 'claude',
        lifecycleState: 'archived',
        lifecycleStateSince: archivedAt,
        archivedBy: 'cli',
        lastTurnEndAt: archivedAt,
        lastMeaningfulMessageAt: archivedAt,
    };
    const seal = (record) => {
        const nonce = randomBytes(nacl.secretbox.nonceLength);
        const ciphertext = nacl.secretbox(Buffer.from(JSON.stringify(record)), nonce, secret);
        return Buffer.concat([nonce, Buffer.from(ciphertext)]).toString('base64');
    };
    const sessionResponse = await fetch(`${serverUrl}/v1/sessions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${account.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({ tag: 'happy-dev-archived', metadata: seal(metadata), agentState: null }),
    });
    if (!sessionResponse.ok) {
        fail(`archived fixture creation failed: ${sessionResponse.status} ${await sessionResponse.text()}`);
    }
    const sessionId = (await sessionResponse.json())?.session?.id;
    if (typeof sessionId !== 'string') {
        fail('archived fixture creation returned no session id');
    }

    const localId = 'happy-dev-archived-1';
    const message = {
        role: 'session',
        content: {
            id: localId,
            time: archivedAt,
            role: 'user',
            ev: { t: 'text', text: 'Archived conversation' },
        },
        meta: { sentFrom: 'cli' },
    };
    const messageResponse = await fetch(`${serverUrl}/v3/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${account.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({ messages: [{ content: seal(message), localId }] }),
    });
    if (!messageResponse.ok) {
        fail(`archived fixture message failed: ${messageResponse.status} ${await messageResponse.text()}`);
    }

    await fsp.writeFile(archivedSessionIdFile, `${sessionId}\n`, { mode: 0o600 });
    log('seeded the happy-dev-archived fixture');
}

/**
 * Project fixtures: two chats in one checkout plus one worktree session. The grouping filter has
 * a real project header to show, the folded checkout row carries more than one chat so the tab
 * strip can switch between them, and the worktree row proves a repo's worktrees nest under it.
 * Paths and home dir are the shape the list normalizes (`~/happy-dev-project`).
 */
async function seedProjectSession(account) {
    const secret = Buffer.from(account.secret, 'base64url');
    const now = Date.now();
    const seal = (record) => {
        const nonce = randomBytes(nacl.secretbox.nonceLength);
        const ciphertext = nacl.secretbox(Buffer.from(JSON.stringify(record)), nonce, secret);
        return Buffer.concat([nonce, Buffer.from(ciphertext)]).toString('base64');
    };
    // Re-seeded as one set: the old runs' project fixtures age differently and
    // would split one checkout across the active list and several date groups.
    const listed = await fetch(`${serverUrl}/v1/sessions`, {
        headers: { authorization: `Bearer ${account.token}` },
    });
    if (listed.ok) {
        const body = await listed.json();
        for (const session of body.sessions ?? []) {
            if (typeof session?.tag === 'string' && session.tag.startsWith('happy-dev-project')) {
                await fetch(`${serverUrl}/v1/sessions/${encodeURIComponent(session.id)}`, {
                    method: 'DELETE',
                    headers: { authorization: `Bearer ${account.token}` },
                });
            }
        }
    }
    const baseMetadata = {
        path: '/tmp/happy-dev-project',
        projectPath: '/tmp/happy-dev-project',
        homeDir: '/tmp',
        host: 'dev-loop',
        version: 'dev-loop',
        os: 'darwin',
        machineId: '00000000-0000-4000-8000-000000000000',
        flavor: 'claude',
        isWorktree: false,
        // The project checkout's branch: the grouped chat header names it instead of the chat.
        branchName: 'main',
        // Observable composer configuration for the tab strip `+` prefill test.
        profileId: 'deepseek',
        currentModelCode: 'sonnet',
        currentOperatingModeCode: 'acceptEdits',
        currentSandboxIsolation: 'strict',
        sandbox: { enabled: true, sessionIsolation: 'strict' },
    };
    const createFixture = async ({ tag, metadata, localId, text, idFile }) => {
        const sessionResponse = await fetch(`${serverUrl}/v1/sessions`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${account.token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ tag, metadata: seal(metadata), agentState: null }),
        });
        if (!sessionResponse.ok) {
            fail(`project fixture ${tag} creation failed: ${sessionResponse.status} ${await sessionResponse.text()}`);
        }
        const sessionId = (await sessionResponse.json())?.session?.id;
        if (typeof sessionId !== 'string') {
            fail(`project fixture ${tag} creation returned no session id`);
        }
        const message = {
            role: 'session',
            content: {
                id: localId,
                time: metadata.lastMeaningfulMessageAt ?? now,
                role: 'user',
                ev: { t: 'text', text },
            },
            meta: { sentFrom: 'cli' },
        };
        const messageResponse = await fetch(`${serverUrl}/v3/sessions/${encodeURIComponent(sessionId)}/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${account.token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ messages: [{ content: seal(message), localId }] }),
        });
        if (!messageResponse.ok) {
            fail(`project fixture ${tag} message failed: ${messageResponse.status} ${await messageResponse.text()}`);
        }
        if (idFile) {
            await fsp.writeFile(idFile, `${sessionId}\n`, { mode: 0o600 });
        }
        return sessionId;
    };

    await createFixture({
        tag: 'happy-dev-project',
        metadata: {
            ...baseMetadata,
            summary: { text: 'Project chat one', updatedAt: now },
            lastTurnEndAt: now,
            lastMeaningfulMessageAt: now,
        },
        localId: 'happy-dev-project-1',
        text: 'A session inside a project',
        idFile: projectSessionIdFile,
    });
    await createFixture({
        tag: 'happy-dev-project-chat-2',
        metadata: {
            ...baseMetadata,
            summary: { text: 'Project chat two', updatedAt: now - 1000 },
            lastTurnEndAt: now - 2000,
            lastMeaningfulMessageAt: now - 2000,
        },
        localId: 'happy-dev-project-2',
        text: 'A second chat in the same checkout',
        idFile: projectChat2IdFile,
    });
    await createFixture({
        tag: 'happy-dev-project-chat-3',
        metadata: {
            ...baseMetadata,
            summary: { text: 'Project chat three', updatedAt: now - 1000 },
            lastTurnEndAt: now - 2000,
            lastMeaningfulMessageAt: now - 2000,
        },
        localId: 'happy-dev-project-3',
        text: 'A third chat in the same checkout',
        idFile: projectChat3IdFile,
    });
    await createFixture({
        tag: 'happy-dev-project-worktree',
        metadata: {
            ...baseMetadata,
            path: '/tmp/happy-dev-project/.dev/worktree/feature',
            branchName: 'feature',
            isWorktree: true,
            summary: { text: 'Worktree chat', updatedAt: now - 2000 },
            lastTurnEndAt: now - 3000,
            lastMeaningfulMessageAt: now - 3000,
        },
        localId: 'happy-dev-project-worktree-1',
        text: 'A chat in a worktree of the project',
        idFile: projectWorktreeIdFile,
    });
    log('seeded the happy-dev-project fixtures');
}

/**
 * One Antigravity session, so the App's agy model/effort surfaces can be checked without the
 * `agy` binary. Its metadata has the shape `runAcp` publishes from ACP config options.
 */
async function seedAgySession(account) {
    const secret = Buffer.from(account.secret, 'base64url');
    const now = Date.now();
    const metadata = {
        path: '/tmp/happy-dev-agy',
        host: 'dev-loop',
        version: 'dev-loop',
        os: 'darwin',
        machineId: '00000000-0000-4000-8000-000000000000',
        flavor: 'agy',
        models: [
            { code: 'gemini-4-neon', value: 'Gemini 4 Neon' },
            { code: 'gemini-4-carbon', value: 'Gemini 4 Carbon' },
        ],
        currentModelCode: 'gemini-4-neon',
        thoughtLevels: [
            { code: 'low', value: 'Low' },
            { code: 'high', value: 'High' },
        ],
        currentThoughtLevelCode: 'high',
        operatingModes: [
            { code: 'default', value: 'Default' },
            { code: 'accept-edits', value: 'Accept edits' },
            { code: 'plan', value: 'Plan' },
        ],
        currentOperatingModeCode: 'default',
        lastTurnEndAt: now,
        lastMeaningfulMessageAt: now,
    };
    const seal = (record) => {
        const nonce = randomBytes(nacl.secretbox.nonceLength);
        const ciphertext = nacl.secretbox(Buffer.from(JSON.stringify(record)), nonce, secret);
        return Buffer.concat([nonce, Buffer.from(ciphertext)]).toString('base64');
    };
    const sessionResponse = await fetch(`${serverUrl}/v1/sessions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${account.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({ tag: 'happy-dev-agy', metadata: seal(metadata), agentState: null }),
    });
    if (!sessionResponse.ok) {
        fail(`agy fixture creation failed: ${sessionResponse.status} ${await sessionResponse.text()}`);
    }
    const sessionId = (await sessionResponse.json())?.session?.id;
    if (typeof sessionId !== 'string') {
        fail('agy fixture creation returned no session id');
    }

    const localId = 'happy-dev-agy-1';
    const message = {
        role: 'session',
        content: {
            id: localId,
            time: now,
            role: 'user',
            ev: { t: 'text', text: 'An Antigravity session' },
        },
        meta: { sentFrom: 'cli' },
    };
    const messageResponse = await fetch(`${serverUrl}/v3/sessions/${encodeURIComponent(sessionId)}/messages`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${account.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({ messages: [{ content: seal(message), localId }] }),
    });
    if (!messageResponse.ok) {
        fail(`agy fixture message failed: ${messageResponse.status} ${await messageResponse.text()}`);
    }
    log('seeded the happy-dev-agy fixture');
}

/**
 * A session with enough history to exercise cache hydration and scrollback.
 *
 * The single-message layout fixture proves the row and the bubble rhythm; it cannot prove that
 * reopening a conversation reaches the rows on disk, or that paging back has somewhere to go.
 * These sessions are deliberately long and stable: the localId of every message is derived from
 * its position, so a re-run is a no-op rather than a second copy.
 */
/**
 * Many project-grouped sessions for the home-list performance lane.
 *
 * They are deliberately older than the cache fixtures (January 2025 vs January 2026), so the
 * 2,000-message session stays near the top of the list while these fill the scrolled region.
 * Every eighth session is archived, so the archive divider and its revealed rows are exercised
 * at the same scale.
 */
/** Delete every `happy-home-*` fixture this account has. The v1 list caps at 150. */
async function clearHomeSessions(account) {
    let removed = 0;
    for (let pass = 0; pass < 8; pass += 1) {
        const listed = await fetch(`${serverUrl}/v1/sessions`, {
            headers: { authorization: `Bearer ${account.token}` },
        });
        if (!listed.ok) break;
        const sessions = (await listed.json()).sessions ?? [];
        const home = sessions.filter((session) => typeof session.tag === 'string' && session.tag.startsWith('happy-home-'));
        if (home.length === 0) break;
        for (const session of home) {
            const deleted = await fetch(`${serverUrl}/v1/sessions/${encodeURIComponent(session.id)}`, {
                method: 'DELETE',
                headers: { authorization: `Bearer ${account.token}` },
            });
            if (deleted.ok) removed += 1;
        }
    }
    if (removed > 0) {
        log(`removed ${removed} old home-list sessions`);
    }
}

async function seedHomeSessions(account, count = 240) {
    const secret = Buffer.from(account.secret, 'base64url');
    const baseTime = Date.UTC(2025, 0, 1);
    await clearHomeSessions(account);
    const seal = (record) => {
        const nonce = randomBytes(nacl.secretbox.nonceLength);
        const ciphertext = nacl.secretbox(Buffer.from(JSON.stringify(record)), nonce, secret);
        return Buffer.concat([nonce, Buffer.from(ciphertext)]).toString('base64');
    };
    const create = async (index) => {
        const tag = `happy-home-${String(index).padStart(4, '0')}`;
        const project = `project-${String(index % 12).padStart(2, '0')}`;
        const archived = index % 8 === 0;
        const metadata = {
            name: tag,
            path: `/tmp/happy-home/${project}/session-${index}`,
            projectPath: `/tmp/happy-home/${project}`,
            homeDir: '/tmp',
            host: 'dev-loop',
            version: 'dev-loop',
            os: 'darwin',
            machineId: '00000000-0000-4000-8000-000000000000',
            flavor: 'claude',
            isWorktree: index % 3 === 0,
            ...(archived
                ? {
                    lifecycleState: 'archived',
                    lifecycleStateSince: baseTime + index * 1000,
                    archivedBy: 'cli',
                }
                : {}),
            lastTurnEndAt: baseTime + index * 1000,
            lastMeaningfulMessageAt: baseTime + index * 1000,
        };
        const response = await fetch(`${serverUrl}/v1/sessions`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${account.token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ tag, metadata: seal(metadata), agentState: null }),
        });
        if (!response.ok) {
            fail(`home fixture ${tag} creation failed: ${response.status} ${await response.text()}`);
        }
    };

    // A small concurrency window keeps the old PGlite server responsive.
    for (let start = 0; start < count; start += 12) {
        await Promise.all(Array.from({ length: Math.min(12, count - start) }, (_, offset) => create(start + offset)));
    }
    log(`seeded ${count} home-list sessions`);
}

async function seedCacheSession(account, { tag, flavor, count }) {
    const secret = Buffer.from(account.secret, 'base64url');
    const metadata = {
        path: `/tmp/${tag}`,
        host: 'dev-loop',
        version: 'dev-loop',
        os: 'darwin',
        machineId: '00000000-0000-4000-8000-000000000000',
        flavor,
        startedFromDaemon: false,
        sandbox: null,
        dangerouslySkipPermissions: false,
    };
    const nonce = randomBytes(nacl.secretbox.nonceLength);
    const ciphertext = nacl.secretbox(Buffer.from(JSON.stringify(metadata)), nonce, secret);
    const response = await fetch(`${serverUrl}/v1/sessions`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${account.token}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify({
            tag,
            metadata: Buffer.concat([nonce, Buffer.from(ciphertext)]).toString('base64'),
            agentState: null,
        }),
    });
    if (!response.ok) {
        fail(`${tag} fixture creation failed: ${response.status} ${await response.text()}`);
    }
    const sessionId = (await response.json())?.session?.id;
    if (typeof sessionId !== 'string') {
        fail(`${tag} fixture creation returned no session id`);
    }

    const baseTime = Date.UTC(2026, 0, 1);
    const messages = Array.from({ length: count }, (_, i) => {
        const localId = `${tag}-${String(i).padStart(4, '0')}`;
        const envelope = {
            role: 'session',
            content: {
                id: localId,
                time: baseTime + i,
                role: i % 2 === 0 ? 'user' : 'agent',
                ev: { t: 'text', text: `${tag} message ${String(i).padStart(4, '0')}` },
            },
            meta: { sentFrom: 'cli' },
        };
        const messageNonce = randomBytes(nacl.secretbox.nonceLength);
        const messageCiphertext = nacl.secretbox(
            Buffer.from(JSON.stringify(envelope)),
            messageNonce,
            secret,
        );
        return {
            content: Buffer.concat([messageNonce, Buffer.from(messageCiphertext)]).toString('base64'),
            localId,
        };
    });

    for (let at = 0; at < messages.length; at += 100) {
        const batch = messages.slice(at, at + 100);
        const messageResponse = await fetch(`${serverUrl}/v3/sessions/${encodeURIComponent(sessionId)}/messages`, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${account.token}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ messages: batch }),
        });
        if (!messageResponse.ok) {
            const text = await messageResponse.text();
            if (!text.includes('duplicate') && !text.includes('already')) {
                fail(`${tag} fixture messages failed: ${messageResponse.status} ${text}`);
            }
        }
    }
    log(`seeded ${tag} (${count} messages, flavor ${flavor})`);
}

async function ensureWeb() {
    const status = await fetchStatus(webUrl);
    if (webProduction) {
        if (status !== 0) {
            fail(`${webUrl} is already in use; stop it or set HAPPY_DEV_LOOP_WEB_PORT for the production lane`);
        }
        log('exporting the production web bundle');
        await fsp.rm(webDistDir, { recursive: true, force: true });
        const exportEnv = {
            ...process.env,
            BROWSER: 'none',
            APP_ENV: 'production',
            EXPO_PUBLIC_ENABLE_SESSION_PROTOCOL_SEND: '1',
            EXPO_PUBLIC_HAPPY_SERVER_URL: serverUrl,
        };
        delete exportEnv.CI;
        const exported = spawnSync(
            'npx',
            ['expo', 'export', '--platform', 'web', '--output-dir', webDistDir],
            { cwd: appDir, env: exportEnv, stdio: 'inherit' },
        );
        if (exported.status !== 0) fail('the production web export failed');
        log('starting the static server for the production bundle');
        const child = startLogged('web-static', process.execPath, [
            path.join(repoRoot, 'scripts/static-web-server.mjs'),
            '--dir', webDistDir,
            '--port', String(webPort),
        ], { cwd: repoRoot });
        await fsp.writeFile(webPidFile, String(child.pid));
        await waitForHttp(webUrl, 60_000);
        log(`production web ready at ${webUrl}`);
        return children.find((entry) => entry.child === child);
    }
    if (status === 200) {
        log(`reusing the web App already listening on ${webUrl}`);
        return null;
    }
    if (status !== 0) {
        fail(`${webUrl} answered ${status}; refusing to reuse it`);
    }

    log('starting the web App against the isolated server');
    // Expo disables Metro's file watcher when CI is set (`watch: !env.CI`), which makes edits
    // after startup invisible until the server restarts; never pass CI to the web bundler.
    const webEnv = {
        ...process.env,
        BROWSER: 'none',
        APP_ENV: 'development',
        EXPO_PUBLIC_ENABLE_SESSION_PROTOCOL_SEND: '1',
        EXPO_PUBLIC_HAPPY_SERVER_URL: serverUrl,
        // `--host localhost` resolves to ::1 first on this Node; the loop's URLs are
        // 127.0.0.1, so bind IPv4 and advertise that host to the web bundle.
        REACT_NATIVE_PACKAGER_HOSTNAME: '127.0.0.1',
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--dns-result-order=ipv4first'].filter(Boolean).join(' '),
    };
    delete webEnv.CI;
    // The loop is local-only: never advertise the LAN address for its web Metro.
    const child = startLogged('web', 'yarn', ['expo', 'start', '--web', '--host', 'localhost', '--port', String(webPort)], {
        cwd: appDir,
        env: webEnv,
    });
    await fsp.writeFile(webPidFile, String(child.pid));
    await waitForHttp(webUrl, 120_000);
    log(`web ready at ${webUrl}`);
    return children.find((entry) => entry.child === child);
}

function runPlaywright() {
    return new Promise((resolve) => {
        const args = ['playwright', 'test', '-c', 'playwright.dev-loop.config.ts'];
        if (perf) args.push('e2e/dev-loop/perf.test.ts');
        const child = spawn('npx', args, {
            cwd: appDir,
            env: {
                ...process.env,
                // The same-machine baseline is a dev-bundle number; a production export has its
                // own boot profile and the App's phase logs are stripped, so only the hard
                // frame/heap budgets apply there.
                ...(webProduction ? { HAPPY_PERF_BASELINE: 'off' } : {}),
                HAPPY_DEV_LOOP_ACCOUNT: accountFile,
                HAPPY_DEV_LOOP_BASE_URL: webUrl,
                HAPPY_DEV_LOOP_SERVER_URL: serverUrl,
                HAPPY_DEV_LOOP_ARTIFACTS: artifactsDir,
            },
            stdio: 'inherit',
        });
        child.on('exit', (code) => resolve(code ?? 1));
        child.on('error', () => resolve(1));
    });
}

async function main() {
    await ensureDirs();
    const secret = await masterSecret();
    const server = await ensureServer(secret);
    const account = await ensureAccount();
    ensureDataKeyCliHome({ accountFile, cliHome: dataKeyCliHome });
    log(`prepared isolated dataKey CLI home at ${dataKeyCliHome}`);
    await seedDevSession(account);
    await seedSubagentSession(account);
    await seedArchivedSession(account);
    await seedProjectSession(account);
    await seedAgySession(account);
    await seedCacheSession(account, { tag: 'happy-dev-cache-claude', flavor: 'claude', count: 260 });
    await seedCacheSession(account, { tag: 'happy-dev-cache-codex', flavor: 'codex', count: 160 });
    // The streaming scenario appends messages over REST while the list is being scrolled.
    await seedCacheSession(account, { tag: 'happy-dev-stream', flavor: 'claude', count: 400 });
    // Opt-in large session for the Batch F scrolling measurement. The normal suite stays light.
    if (process.env.HAPPY_DEV_LOOP_LARGE === '1') {
        await seedCacheSession(account, { tag: 'happy-dev-large', flavor: 'claude', count: 2000 });
    }
    if (process.env.HAPPY_DEV_LOOP_HOME_LARGE === '1') {
        const homeCount = Number(process.env.HAPPY_DEV_LOOP_HOME_COUNT ?? 240);
        await seedHomeSessions(account, Number.isFinite(homeCount) ? homeCount : 240);
    } else {
        // The normal and large-message lanes must not carry the home-list fixtures from an
        // earlier run; they compete for the 200-row session page.
        await clearHomeSessions(account);
    }

    if (serverOnly) {
        log(`server kept running at ${serverUrl}`);
        log('stop it with: kill -- -$(cat .dev-loop/server.pid)');
        log(`account: ${accountFile}`);
        log(`data-key CLI home: ${dataKeyCliHome}`);
        return;
    }

    const web = await ensureWeb();

    let code;
    try {
        log('running the isolated Playwright suite');
        code = await runPlaywright();
        log(`Playwright exited with ${code}`);
        log(`screenshots/artifacts: ${artifactsDir}`);
        log(`logs: ${logsDir}`);
    } finally {
        if (keep) {
            log(`keeping services: server ${serverUrl}, web ${webUrl}`);
            log('stop them with: kill -- -$(cat .dev-loop/server.pid) -$(cat .dev-loop/web.pid)');
        } else {
            await stopChild(web);
            await stopChild(server);
        }
    }
    process.exitCode = code;
}

main().catch(async (error) => {
    console.error(error instanceof Error ? error.message : error);
    if (!keep) {
        for (const entry of children) {
            await stopChild(entry);
        }
    }
    process.exitCode = 1;
});
