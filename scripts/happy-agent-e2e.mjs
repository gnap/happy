#!/usr/bin/env node
/**
 * Live Happy Agent end-to-end lane.
 *
 * Starts an isolated happy daemon from this checkout's bundle, spawns a real `happy-agent`
 * session against the isolated dev-loop server, then runs the Playwright spec that drives the
 * web App: plain reply, tool permission + session allowlist, external Claude Code subagent
 * (prompt/model/transcript + foreign permission card + reload), Full Access mode, non-image and
 * image attachment delivery, AskUserQuestion, stop, mid-session profile env switch, and daemon /
 * session restart recovery.
 *
 * Requirements (the dev-loop provides the first two):
 *   - `node scripts/dev-loop.mjs --keep` left the isolated server and web App running;
 *   - HAPPY_DEV_LOOP_CLI_HOME points at a CLI home paired with that server
 *     (the default `.dev-loop/cli` is created only by the manual pairing step);
 *   - provider credentials for the profile env: an Anthropic credential
 *     (ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN / CLAUDE_CODE_OAUTH_TOKEN) or an
 *     OpenAI/Codex credential (OPENAI_API_KEY / CODEX_API_KEY), plus optional base URL/model
 *     overrides in the same environment.
 *
 * Usage:
 *   HAPPY_DEV_LOOP_CLI_HOME=... ANTHROPIC_API_KEY=... node scripts/happy-agent-e2e.mjs
 *
 * The script does not print credentials. It stops the daemon it started and archives the
 * session when the run finishes; `--keep` leaves both for inspection.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureDataKeyCliHome } from './dev-loop-data-key.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliDir = path.join(repoRoot, 'packages/happy-cli');
const appDir = path.join(repoRoot, 'packages/happy-app');
const explicitBundle = process.env.HAPPY_DEV_LOOP_CLI_BUNDLE
    ? path.resolve(process.env.HAPPY_DEV_LOOP_CLI_BUNDLE)
    : null;
const bundle = explicitBundle ?? path.join(cliDir, 'dist/index.bun.mjs');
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
    : path.join(repoRoot, '.dev-loop/cli-data');

const PROVIDER_ENV_KEYS = [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_SMALL_FAST_MODEL',
    'OPENAI_API_KEY',
    'CODEX_API_KEY',
    'OPENAI_BASE_URL',
    'CODEX_BASE_URL',
    'OPENAI_API_BASE',
    'OPENAI_MODEL',
    'CODEX_MODEL',
    'OPENAI_COMPATIBLE_BASE_URL',
    'OPENAI_COMPATIBLE_API_KEY',
    'OPENAI_COMPATIBLE_MODEL',
    'OPENAI_COMPATIBLE_VENDOR',
    'OPENAI_COMPATIBLE_INPUT_TYPES',
    'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
    'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
];
const providerEnv = Object.fromEntries(
    PROVIDER_ENV_KEYS
        .filter((key) => typeof process.env[key] === 'string' && process.env[key].trim().length > 0)
        .map((key) => [key, process.env[key]]),
);

const log = (message) => console.log(`[happy-agent-e2e] ${message}`);
const fail = (message) => { console.error(`[happy-agent-e2e] ${message}`); process.exit(1); };

function cli(args, extraEnv = {}) {
    const result = spawnSync('bun', [bundle, ...args], {
        cwd: cliDir,
        encoding: 'utf8',
        env: {
            ...process.env,
            HAPPY_HOME_DIR: cliHome,
            HAPPY_SERVER_URL: serverUrl,
            HAPPY_VARIANT: 'dev',
            HAPPY_DAEMON_HTTP_PORT: String(httpPort),
            HAPPY_LAN_PORT: String(lanPort),
            HAPPY_LAN_ENABLED: '1',
            ...extraEnv,
        },
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

async function waitFor(url, timeoutMs, what) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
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
        ensureDataKeyCliHome({ accountFile, cliHome });
        log(`derived isolated dataKey credentials in ${cliHome}`);
    }
    if (!providerEnv.ANTHROPIC_API_KEY
        && !providerEnv.ANTHROPIC_AUTH_TOKEN
        && !providerEnv.CLAUDE_CODE_OAUTH_TOKEN
        && !providerEnv.OPENAI_API_KEY
        && !providerEnv.CODEX_API_KEY
        && !(providerEnv.OPENAI_COMPATIBLE_BASE_URL
            && providerEnv.OPENAI_COMPATIBLE_API_KEY
            && providerEnv.OPENAI_COMPATIBLE_MODEL)) {
        fail('provider credentials are required: set an Anthropic, OpenAI/Codex or OpenAI-compatible credential env var');
    }
    await waitFor(`${serverUrl}/`, 10_000, 'the isolated server');
    await waitFor(`${webUrl}/`, 10_000, 'the dev-loop web App');

    if (explicitBundle) {
        log(`using CLI bundle ${bundle}`);
    } else {
        log('building the CLI bundle');
        // The bundle is what the daemon spawns; build with bun directly so type-only test files do
        // not block the live lane.
        const build = spawnSync('bun', ['run', 'build:bun'], { cwd: cliDir, stdio: 'inherit' });
        if (build.status !== 0) fail('build:bun failed');
    }

    log('replacing the isolated daemon');
    cli(['daemon', 'stop']);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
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
            HAPPY_VARIANT: 'dev',
            HAPPY_DAEMON_HTTP_PORT: String(httpPort),
            HAPPY_LAN_PORT: String(lanPort),
            HAPPY_LAN_ENABLED: '1',
        },
    });
    if (started.status !== 0) fail(`daemon start failed: ${started.stderr || started.stdout}`);
    await waitFor(`http://127.0.0.1:${httpPort}/`, 20_000, 'the isolated daemon');
    let expectedVersion = null;
    if (explicitBundle) {
        try {
            const distVersion = JSON.parse(readFileSync(path.join(path.dirname(explicitBundle), 'version.json'), 'utf8'));
            expectedVersion = typeof distVersion.version === 'string' ? distVersion.version : null;
        } catch { /* optional */ }
    } else {
        expectedVersion = readFileSync(path.join(cliDir, 'src/version.ts'), 'utf8').match(/"([^"]+)"/)?.[1] ?? null;
    }
    const daemonState = JSON.parse(await fsp.readFile(path.join(cliHome, 'daemon.state.json'), 'utf8'));
    if (expectedVersion && daemonState.startedWithCliVersion && daemonState.startedWithCliVersion !== expectedVersion) {
        fail(`daemon is ${daemonState.startedWithCliVersion}, expected ${expectedVersion}`);
    }

    const directory = path.join(repoRoot, '.dev-loop', `happy-agent-e2e-${Date.now()}`);
    await fsp.mkdir(directory, { recursive: true });
    const skillSource = path.join(repoRoot, '.claude', 'skills', 'dev-loop', 'SKILL.md');
    if (existsSync(skillSource)) {
        const skillDir = path.join(directory, '.claude', 'skills', 'dev-loop');
        await fsp.mkdir(skillDir, { recursive: true });
        await fsp.copyFile(skillSource, path.join(skillDir, 'SKILL.md'));
    }
    log(`spawning a happy-agent session in ${directory}`);
    const response = await fetch(`http://127.0.0.1:${httpPort}/spawn-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            directory,
            agent: 'happy-agent',
            environmentVariables: providerEnv,
            expect: 'accepted',
        }),
    });
    const body = await response.json();
    if (!response.ok || !body.accepted) fail(`spawn failed: ${response.status} ${JSON.stringify(body)}`);

    const stateFile = path.join(cliHome, 'daemon.state.json');
    let sessionId = null;
    let sessionTag = null;
    let sessionPid = null;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
        const state = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
        const row = Object.values(state.sessions ?? {}).find((entry) =>
            entry.directory === directory || entry.sessionTag === body.tag || entry.sessionId === body.ref,
        );
        if (row?.serverSessionId) {
            sessionId = row.serverSessionId;
            sessionTag = row.sessionTag;
            sessionPid = row.pid ?? null;
            break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!sessionId) fail('the happy-agent session did not register on the server');
    let sessionLog = '';
    if (sessionPid) {
        try {
            const logName = (await fsp.readdir(path.join(cliHome, 'logs')))
                .find((name) => name.endsWith(`-pid-${sessionPid}.log`));
            if (logName) sessionLog = path.join(cliHome, 'logs', logName);
        } catch { /* log optional */ }
    }

    const env = {
        ...process.env,
        HAPPY_DEV_LOOP_HAPPY_AGENT_LIVE: '1',
        HAPPY_DEV_LOOP_HAPPY_AGENT_SESSION: path.basename(directory),
        HAPPY_DEV_LOOP_HAPPY_AGENT_SESSION_ID: sessionId,
        HAPPY_DEV_LOOP_HAPPY_AGENT_LOG: sessionLog,
        HAPPY_DEV_LOOP_HAPPY_AGENT_BUNDLE: bundle,
        HAPPY_DEV_LOOP_HAPPY_AGENT_CLI_HOME: cliHome,
        HAPPY_DEV_LOOP_HAPPY_AGENT_SERVER_URL: serverUrl,
        HAPPY_DEV_LOOP_HAPPY_AGENT_DAEMON_HTTP_PORT: String(httpPort),
        HAPPY_DEV_LOOP_HAPPY_AGENT_DAEMON_LAN_PORT: String(lanPort),
        HAPPY_DEV_LOOP_ACCOUNT: accountFile,
        HAPPY_DEV_LOOP_ARTIFACTS: path.join(repoRoot, '.dev-loop/artifacts'),
    };
    const spec = process.env.HAPPY_DEV_LOOP_HAPPY_AGENT_SPEC ?? 'e2e/dev-loop/happy-agent-live.test.ts';
    log(`running ${spec} against ${sessionId}`);
    const playwright = spawnSync('npx', ['playwright', 'test', '-c', 'playwright.dev-loop.config.ts', spec], {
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
