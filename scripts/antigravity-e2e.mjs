#!/usr/bin/env node
/**
 * Live Antigravity end-to-end lane.
 *
 * Starts an isolated happy daemon from this checkout's bundle, spawns a real `agy acp`
 * session against the isolated dev-loop server, then runs the Playwright spec that drives
 * the web App: reply, Happy MCP tool call, and stop.
 *
 * Requirements (the dev-loop already provides the first two):
 *   - `node scripts/dev-loop.mjs --keep` left the isolated server and web App running;
 *   - HAPPY_DEV_LOOP_CLI_HOME points at a CLI home paired with that server
 *     (the default `.dev-loop/cli` is created only by the manual pairing step);
 *   - GEMINI_API_KEY (and optionally GOOGLE_GEMINI_BASE_URL) for the Antigravity profile.
 *
 * Usage:
 *   HAPPY_DEV_LOOP_CLI_HOME=... GEMINI_API_KEY=... node scripts/antigravity-e2e.mjs
 *
 * The script does not print the key. It stops the daemon it started and archives the
 * session when the run finishes; `--keep` leaves both for inspection.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliDir = path.join(repoRoot, 'packages/happy-cli');
const appDir = path.join(repoRoot, 'packages/happy-app');
const bundle = path.join(cliDir, 'dist/index.bun.mjs');
const keep = process.argv.includes('--keep');

const serverPort = Number(process.env.HAPPY_DEV_LOOP_SERVER_PORT ?? 3305);
const webPort = Number(process.env.HAPPY_DEV_LOOP_WEB_PORT ?? 8082);
const serverUrl = `http://127.0.0.1:${serverPort}`;
const webUrl = `http://127.0.0.1:${webPort}`;
const httpPort = Number(process.env.HAPPY_DEV_LOOP_DAEMON_HTTP_PORT ?? 55682);
const lanPort = Number(process.env.HAPPY_DEV_LOOP_DAEMON_LAN_PORT ?? 55683);
const accountFile = process.env.HAPPY_DEV_LOOP_ACCOUNT
    ? path.resolve(process.env.HAPPY_DEV_LOOP_ACCOUNT)
    : path.join(repoRoot, '.dev-loop/account.json');
const cliHome = process.env.HAPPY_DEV_LOOP_CLI_HOME
    ? path.resolve(process.env.HAPPY_DEV_LOOP_CLI_HOME)
    : path.join(repoRoot, '.dev-loop/cli');
const apiKey = process.env.GEMINI_API_KEY;
const baseUrl = process.env.GOOGLE_GEMINI_BASE_URL ?? 'https://llm-center.modelbest.co';

const log = (message) => console.log(`[agy-e2e] ${message}`);
const fail = (message) => { console.error(`[agy-e2e] ${message}`); process.exit(1); };

function cli(args, extraEnv = {}) {
    const result = spawnSync('bun', [bundle, ...args], {
        cwd: cliDir,
        encoding: 'utf8',
        env: {
            ...process.env,
            HAPPY_HOME_DIR: cliHome,
            HAPPY_SERVER_URL: serverUrl,
            HAPPY_DAEMON_HTTP_PORT: String(httpPort),
            HAPPY_LAN_PORT: String(lanPort),
            ...extraEnv,
        },
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

async function waitFor(url, timeoutMs, what) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            // Any HTTP answer means the listener is up; these dev servers answer 404 on `/`.
            await fetch(url, { signal: AbortSignal.timeout(1500) });
            return;
        } catch { /* not up yet */ }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    fail(`${what} did not become ready: ${url}`);
}

async function main() {
    if (!existsSync(accountFile)) fail(`missing ${accountFile}; run scripts/dev-loop.mjs first`);
    if (!existsSync(path.join(cliHome, 'access.key'))) {
        fail(`no access.key in ${cliHome}; pair the CLI home with the isolated server first`);
    }
    if (!apiKey) fail('GEMINI_API_KEY is required (the Antigravity profile key)');
    await waitFor(`${serverUrl}/`, 10_000, 'the isolated server');
    await waitFor(`${webUrl}/`, 10_000, 'the dev-loop web App');

    log('building the CLI bundle');
    const build = spawnSync('yarn', ['build:bun'], { cwd: cliDir, stdio: 'inherit' });
    if (build.status !== 0) fail('build:bun failed');

    log('replacing the isolated daemon');
    cli(['daemon', 'stop']);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    // A stale daemon from another checkout can keep this port and answer spawn-session with
    // old code. The dev port belongs to the loop; clear it before starting ours.
    const listeners = spawnSync('lsof', ['-tiTCP:' + httpPort, '-sTCP:LISTEN'], { encoding: 'utf8' })
        .stdout
        .trim()
        .split('\n')
        .filter(Boolean);
    for (const pid of listeners) {
        log(`killing stale daemon listener ${pid} on ${httpPort}`);
        try { process.kill(Number(pid), 'SIGKILL'); } catch { /* already gone */ }
    }
    const started = spawnSync('bun', [bundle, 'daemon', 'start'], {
        cwd: cliDir,
        encoding: 'utf8',
        env: {
            ...process.env,
            HAPPY_HOME_DIR: cliHome,
            HAPPY_SERVER_URL: serverUrl,
            HAPPY_DAEMON_HTTP_PORT: String(httpPort),
            HAPPY_LAN_PORT: String(lanPort),
        },
    });
    if (started.status !== 0) fail(`daemon start failed: ${started.stderr || started.stdout}`);
    await waitFor(`http://127.0.0.1:${httpPort}/`, 20_000, 'the isolated daemon');
    const expectedVersion = readFileSync(path.join(cliDir, 'src/version.ts'), 'utf8').match(/"([^"]+)"/)?.[1];
    const daemonState = JSON.parse(await fsp.readFile(path.join(cliHome, 'daemon.state.json'), 'utf8'));
    if (expectedVersion && daemonState.startedWithCliVersion && daemonState.startedWithCliVersion !== expectedVersion) {
        fail(`daemon is ${daemonState.startedWithCliVersion}, expected ${expectedVersion}`);
    }

    const directory = `/tmp/happy-agy-e2e-${Date.now()}`;
    await fsp.mkdir(directory, { recursive: true });
    log(`spawning an agy session in ${directory}`);
    const response = await fetch(`http://127.0.0.1:${httpPort}/spawn-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            directory,
            agent: 'agy',
            environmentVariables: {
                GEMINI_API_KEY: apiKey,
                GOOGLE_GEMINI_BASE_URL: baseUrl,
            },
            expect: 'accepted',
        }),
    });
    const body = await response.json();
    if (!response.ok || !body.accepted) fail(`spawn failed: ${response.status} ${JSON.stringify(body)}`);

    // The daemon persists the session row as soon as the process exists; the server id is
    // filled in when the CLI adopts. Poll the state file rather than the CLI list so the
    // script does not depend on stdout formatting.
    const stateFile = path.join(cliHome, 'daemon.state.json');
    let sessionId = null;
    let sessionTag = null;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
        const state = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
        const row = Object.values(state.sessions ?? {}).find((entry) =>
            entry.directory === directory || entry.sessionTag === body.tag || entry.sessionId === body.ref,
        );
        if (row?.serverSessionId) {
            sessionId = row.serverSessionId;
            sessionTag = row.sessionTag;
            break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!sessionId) fail('the agy session did not register on the server');

    const env = {
        ...process.env,
        HAPPY_DEV_LOOP_AGY_LIVE: '1',
        HAPPY_DEV_LOOP_AGY_SESSION: path.basename(directory),
        HAPPY_DEV_LOOP_AGY_SESSION_ID: sessionId,
        HAPPY_DEV_LOOP_ACCOUNT: accountFile,
        HAPPY_DEV_LOOP_ARTIFACTS: path.join(repoRoot, '.dev-loop/artifacts'),
    };
    log(`running the live spec against ${sessionId}`);
    const playwright = spawnSync('npx', ['playwright', 'test', '-c', 'playwright.dev-loop.config.ts', 'e2e/dev-loop/antigravity-live.test.ts'], {
        cwd: appDir,
        env,
        stdio: 'inherit',
    });

    if (!keep) {
        log('archiving the session and stopping the daemon');
        cli(['daemon', 'archive-session', sessionId]);
        cli(['daemon', 'stop']);
    } else {
        log(`kept session ${sessionId} (tag ${sessionTag}) and the daemon on ${httpPort}`);
    }
    process.exit(playwright.status ?? 1);
}

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
