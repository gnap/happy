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
 *
 * Environment:
 *   HAPPY_DEV_LOOP_SERVER_PORT  default 3305 (deliberately not the documented dev 3005)
 *   HAPPY_DEV_LOOP_WEB_PORT     default 8082
 */

import { spawn, spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(repoRoot, 'packages/happy-app');
const serverDir = path.join(repoRoot, 'packages/happy-server');
const loopDir = path.join(repoRoot, '.dev-loop');
const logsDir = path.join(loopDir, 'logs');
const serverDataDir = path.join(loopDir, 'server');
const accountFile = path.join(loopDir, 'account.json');
const masterSecretFile = path.join(loopDir, 'master-secret');
const serverPidFile = path.join(loopDir, 'server.pid');
const webPidFile = path.join(loopDir, 'web.pid');
const artifactsDir = path.join(loopDir, 'artifacts');

const serverPort = Number(process.env.HAPPY_DEV_LOOP_SERVER_PORT ?? 3305);
const webPort = Number(process.env.HAPPY_DEV_LOOP_WEB_PORT ?? 8082);
const keep = process.argv.includes('--keep');
const serverOnly = process.argv.includes('--server-only');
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

async function ensureWeb() {
    const status = await fetchStatus(webUrl);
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
    };
    delete webEnv.CI;
    const child = startLogged('web', 'yarn', ['expo', 'start', '--web', '--port', String(webPort)], {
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
        const child = spawn('npx', ['playwright', 'test', '-c', 'playwright.dev-loop.config.ts'], {
            cwd: appDir,
            env: {
                ...process.env,
                HAPPY_DEV_LOOP_ACCOUNT: accountFile,
                HAPPY_DEV_LOOP_BASE_URL: webUrl,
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
    await ensureAccount();

    if (serverOnly) {
        log(`server kept running at ${serverUrl}`);
        log('stop it with: kill -- -$(cat .dev-loop/server.pid)');
        log(`account: ${accountFile}`);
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
