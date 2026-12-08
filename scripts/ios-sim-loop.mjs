#!/usr/bin/env node
/**
 * iOS simulator lane for the isolated dev loop.
 *
 * Assumes:
 *   - the isolated server is running (node scripts/dev-loop.mjs --keep)
 *   - an iOS simulator runtime and the development app have been built
 *     (xcodebuild -downloadPlatform iOS; expo run:ios --device generic ...)
 *
 * Boots a dedicated simulator, installs the dev build, restores the isolated account with
 * Maestro, and captures a screenshot. It never touches the stable daemon or ~/.happy.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(repoRoot, 'packages/happy-app');
const loopDir = path.join(repoRoot, '.dev-loop');
const accountFile = path.join(loopDir, 'account.json');
const artifactsDir = path.join(loopDir, 'artifacts');
const logsDir = path.join(loopDir, 'logs');
const buildDir = path.join(loopDir, 'ios-build');
const metroPort = Number(process.env.HAPPY_DEV_LOOP_METRO_PORT ?? 8083);
const metroLogPath = path.join(loopDir, 'logs', 'metro-ios.log');
/** `--perf`: clean install, then run the large-session flow twice and report its phase timings. */
const perf = process.argv.includes('--perf');
const serverPort = Number(process.env.HAPPY_DEV_LOOP_SERVER_PORT ?? 3305);
const deviceName = 'Happy Dev Loop';
/** Only a fallback: the generated native project decides the actual id (dev vs dev-testflight). */
const fallbackBundleId = 'com.slopus.happy.dev.personal';
const isolatedMaestro = path.join(loopDir, 'tools', 'maestro', 'bin', 'maestro');
const maestro = fs.existsSync(isolatedMaestro)
    ? isolatedMaestro
    : path.join(process.env.HOME ?? '', '.maestro', 'bin', 'maestro');
const bundledJava = '/Applications/Android Studio.app/Contents/jbr/Contents/Home';
const homebrewJava = '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home';

const log = (message) => console.log(`[ios-loop] ${message}`);
const run = (command, args, options = {}) => spawnSync(command, args, { encoding: 'utf8', ...options });

function fail(message) {
    console.error(`[ios-loop] ${message}`);
    process.exit(1);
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
        if (status > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    fail(`timed out waiting for ${url}`);
}

/** The id the built app actually carries; the native project may be a different dev variant. */
function bundleIdOf(app) {
    const read = run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(app, 'Info.plist')]);
    return read.status === 0 && read.stdout.trim() ? read.stdout.trim() : fallbackBundleId;
}

function newestIosRuntime() {
    const listed = run('xcrun', ['simctl', 'list', 'runtimes', '-j']);
    if (listed.status !== 0) return null;
    const parsed = JSON.parse(listed.stdout);
    const ios = (parsed.runtimes ?? []).filter((runtime) => runtime.platform === 'iOS' && runtime.isAvailable !== false);
    ios.sort((a, b) => String(b.version).localeCompare(String(a.version), undefined, { numeric: true }));
    return ios[0]?.identifier ?? null;
}

function deviceFor(runtime) {
    const listed = run('xcrun', ['simctl', 'list', 'devices', '-j']);
    if (listed.status === 0) {
        const parsed = JSON.parse(listed.stdout);
        for (const devices of Object.values(parsed.devices ?? {})) {
            const found = devices.find((device) => device.name === deviceName && device.isAvailable !== false);
            if (found) return found.udid;
        }
    }
    const created = run('xcrun', ['simctl', 'create', deviceName, 'com.apple.CoreSimulator.SimDeviceType.iPhone-17', runtime]);
    if (created.status !== 0) fail(created.stderr || 'could not create the simulator');
    return created.stdout.trim();
}

function findApp() {
    if (!fs.existsSync(buildDir)) return null;
    const stack = [buildDir];
    while (stack.length > 0) {
        const current = stack.pop();
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory() && entry.name.endsWith('.app')) return full;
            if (entry.isDirectory()) stack.push(full);
        }
    }
    return null;
}

async function ensureMetro() {
    if ((await fetchStatus(`http://127.0.0.1:${metroPort}/status`)) > 0) {
        log(`reusing Metro on ${metroPort}`);
        return null;
    }
    log(`starting Metro on ${metroPort}`);
    const logFd = fs.openSync(path.join(logsDir, 'metro-ios.log'), 'a');
    // Expo's Metro disables its file watcher whenever CI is set (`watch: !env.CI`), so an
    // inherited CI would make edits after startup invisible until Metro restarts.
    const metroEnv = {
        ...process.env,
        APP_ENV: 'development',
        // `--host localhost` resolves to ::1 here; the dev client requests 127.0.0.1:8083.
        // Node's IPv4-first lookup makes the same loopback-only host bind the address the client
        // actually uses.
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--dns-result-order=ipv4first'].filter(Boolean).join(' '),
        REACT_NATIVE_PACKAGER_HOSTNAME: '127.0.0.1',
        EXPO_PUBLIC_ENABLE_SESSION_PROTOCOL_SEND: '1',
        EXPO_PUBLIC_HAPPY_SERVER_URL: `http://127.0.0.1:${serverPort}`,
    };
    delete metroEnv.CI;
    // The simulator shares the Mac's loopback; this Metro is for the isolated loop,
    // so it must not advertise a LAN address. The 8081 Tauri/iOS dev Metro owns LAN.
    const child = spawn('npx', ['expo', 'start', '--port', String(metroPort), '--host', 'localhost'], {
        cwd: appDir,
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: metroEnv,
    });
    child.unref();
    await waitForHttp(`http://127.0.0.1:${metroPort}/status`, 120_000);
    return child;
}

/** The bytes Metro appended while a flow ran, with ANSI colour removed. */
function readAppendedLog(offset) {
    if (!fs.existsSync(metroLogPath)) {
        fail(`Metro log not found at ${metroLogPath}; start Metro through this script so its log is captured`);
    }
    const size = fs.statSync(metroLogPath).size;
    const fd = fs.openSync(metroLogPath, 'r');
    try {
        const start = size >= offset ? offset : 0;
        const buffer = Buffer.alloc(size - start);
        if (buffer.length === 0) return '';
        fs.readSync(fd, buffer, 0, buffer.length, start);
        return buffer.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '');
    } finally {
        fs.closeSync(fd);
    }
}

/** The App's phase lines. Base64 and JSON can be long; only the summaries are matched. */
function parseNativePerf(text) {
    const matchAll = (pattern) => [...text.matchAll(pattern)].map((match) => match);
    return {
        messageReads: matchAll(/fetchMessages completed for (\S+): (\d+) messages, .*? in (\d+)ms \(hydrate (\d+)ms\)/g)
            .map((m) => ({ sessionId: m[1], messages: Number(m[2]), totalMs: Number(m[3]), hydrateMs: Number(m[4]) })),
        hotWindows: matchAll(/messageCache: hot (?:window|messages) (\d+) messages for \S+ in (\d+)ms \((\d+)b/g)
            .map((m) => ({ messages: Number(m[1]), ms: Number(m[2]), bytes: Number(m[3]) })),
        cacheLoads: matchAll(/messageCache: kind=(\w+) session=\S+ row=(\d+)ms messages=(\d+)ms\((\d+)\) reducerState=(\d+)ms\((\d+)b\)/g)
            .map((m) => ({
                kind: m[1], rowMs: Number(m[2]), messagesMs: Number(m[3]),
                messages: Number(m[4]), reducerStateMs: Number(m[5]), stateBytes: Number(m[6]),
            })),
        fetchSessions: matchAll(/fetchSessions: (\d+)ms total \| network (\d+)ms \| parse (\d+)ms .*?\| decrypt (\d+)ms \(keys (\d+)ms \+ meta (\d+)ms, yield (\d+)ms\) \| apply (\d+)ms \| (\d+) sessions/g)
            .map((m) => ({
                totalMs: Number(m[1]), networkMs: Number(m[2]), parseMs: Number(m[3]),
                decryptMs: Number(m[4]), keyDecryptMs: Number(m[5]), metadataDecryptMs: Number(m[6]),
                yieldMs: Number(m[7]), applyMs: Number(m[8]), sessions: Number(m[9]),
            })),
        cacheSaves: matchAll(/messageCache: saved (\d+) messages for \S+ .*? in (\d+)ms \(reducer state (\d+)ms\)/g)
            .map((m) => ({ messages: Number(m[1]), totalMs: Number(m[2]), reducerStateMs: Number(m[3]) })),
        listCacheSaves: matchAll(/sessionsListCache: saved (\d+) sessions .*? in (\d+)ms(?: \(hot (\d+)ms, db init (\d+)ms, serialize (\d+)ms, write (\d+)ms\))?/g)
            .map((m) => ({
                sessions: Number(m[1]), totalMs: Number(m[2]),
                hotMs: m[3] ? Number(m[3]) : null,
                initMs: m[4] ? Number(m[4]) : null,
                serializeMs: m[5] ? Number(m[5]) : null,
                writeMs: m[6] ? Number(m[6]) : null,
            })),
        frameProbes: matchAll(/(?<!ui)frameProbe (\S+): elapsed=(\d+)ms frames=(\d+) p50=([\d.]+) p95=([\d.]+) max=([\d.]+)(?: maxAt=(\d+))? dropped=(\d+) ratio=([\d.]+)/g)
            .map((m) => ({
                sessionId: m[1], elapsedMs: Number(m[2]), frames: Number(m[3]),
                p50: Number(m[4]), p95: Number(m[5]), max: Number(m[6]),
                maxAt: m[7] ? Number(m[7]) : null,
                dropped: Number(m[8]), ratio: Number(m[9]),
            })),
        uiFrameProbes: matchAll(/uiFrameProbe (\S+): elapsed=(\d+)ms frames=(\d+) p50=([\d.]+) p95=([\d.]+) max=([\d.]+)(?: maxAt=(\d+))? dropped=(\d+) ratio=([\d.]+)/g)
            .map((m) => ({
                sessionId: m[1], elapsedMs: Number(m[2]), frames: Number(m[3]),
                p50: Number(m[4]), p95: Number(m[5]), max: Number(m[6]),
                maxAt: m[7] ? Number(m[7]) : null,
                dropped: Number(m[8]), ratio: Number(m[9]),
            })),
    };
}

/** The newest Maestro screenshot with this name, if the flow produced one. */
function findMaestroScreenshot(startedAt, name) {
    const root = path.join(os.homedir(), '.maestro', 'tests');
    if (!fs.existsSync(root)) return null;
    const wanted = `${name}.png`;
    const dirs = fs.readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(root, entry.name))
        .filter((dir) => {
            try { return fs.statSync(dir).mtimeMs >= startedAt - 1000; } catch { return false; }
        })
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                const found = walk(full);
                if (found) return found;
            } else if (entry.name === wanted) {
                return full;
            }
        }
        return null;
    };
    for (const dir of dirs) {
        const found = walk(dir);
        if (found) return found;
    }
    return null;
}

function writeNativePerfReport(runs, bundleId) {
    fs.mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
    const report = {
        generatedAt: new Date().toISOString(),
        platform: 'ios-simulator',
        bundleId,
        runs,
    };
    fs.writeFileSync(path.join(artifactsDir, 'ios-perf-latest.json'), JSON.stringify(report, null, 2) + '\n');
    const rows = runs.map((run) => {
        const read = run.parsed.messageReads[0];
        const hot = run.parsed.hotWindows[0];
        const load = run.parsed.cacheLoads[0];
        const fetch = run.parsed.fetchSessions.find((entry) => entry.sessions > 0);
        const frame = run.parsed.frameProbes[run.parsed.frameProbes.length - 1];
        const uiFrame = run.parsed.uiFrameProbes[run.parsed.uiFrameProbes.length - 1];
        const formatFrame = (entry) => entry
            ? `p50 ${entry.p50} / p95 ${entry.p95}, max ${entry.max}ms${entry.maxAt !== undefined && entry.maxAt !== null ? ` @${entry.maxAt}ms` : ''}, ${entry.dropped}/${entry.frames} dropped`
            : '—';
        const cache = hot
            ? `hot ${hot.messages} msgs, ${hot.ms}ms`
            : load
                ? `sqlite row ${load.rowMs} + msgs ${load.messagesMs} + state ${load.reducerStateMs}ms`
                : '—';
        return `| ${run.label} | ${read ? `${read.totalMs}ms (hydrate ${read.hydrateMs}ms, ${read.messages} msgs)` : '—'} | ${cache} | ${fetch ? `${fetch.totalMs}ms (keys ${fetch.keyDecryptMs} + meta ${fetch.metadataDecryptMs}, yield ${fetch.yieldMs})` : '—'} | ${formatFrame(frame)} | ${formatFrame(uiFrame)} |`;
    });
    const saveRows = runs.flatMap((run) => run.parsed.listCacheSaves.map((save, index) => (
        `| ${run.label}${index > 0 ? ` (${index + 1})` : ''} | ${save.totalMs} ms | ` +
        `${save.hotMs ?? '—'} | ${save.initMs ?? '—'} | ${save.serializeMs ?? '—'} | ${save.writeMs ?? '—'} |`
    )));
    const markdown = [
        `# iOS performance lane ${report.generatedAt}`,
        '',
        `Simulator build: ${bundleId}`,
        '',
        '| Run | Message read | Cache | fetchSessions | Frames (JS rAF) | Frames (UI thread) |',
        '| --- | ---: | --- | ---: | --- | --- |',
        ...rows,
        ...(saveRows.length > 0 ? [
            '',
            'Session-list cache save (ms):',
            '',
            '| Run | total | hot copy | db init | serialize | write |',
            '| --- | ---: | ---: | ---: | ---: | ---: |',
            ...saveRows,
        ] : []),
        '',
        'Raw phase lines are in `ios-perf-latest.json`; screenshots are in the Maestro test output and',
        'under `.dev-loop/artifacts/` when the flow captured them.',
        '',
    ].join('\n');
    fs.writeFileSync(path.join(artifactsDir, 'ios-perf-latest.md'), markdown + '\n');
    console.log(markdown);
    const hasTiming = runs.some((run) =>
        run.parsed.messageReads.length > 0
        || run.parsed.hotWindows.length > 0
        || run.parsed.cacheLoads.length > 0
        || run.parsed.frameProbes.length > 0
        || run.parsed.uiFrameProbes.length > 0);
    if (!hasTiming) {
        fail('the iOS perf flow produced no cache or message-read timings; is the large fixture seeded and the app connected to the loop?');
    }
}

async function runPerfLane(udid, bundleId) {
    const javaHome = javaHomeForMaestro();
    const env = { ...process.env, JAVA_HOME: javaHome, PATH: `${javaHome}/bin:${process.env.PATH ?? ''}` };
    log('perf run: setting the App to the server-only channel');
    const prepare = run(maestro, [
        '--device', udid, 'test', '-e', `APP_ID=${bundleId}`, '.maestro/perf-prepare-channels.yml',
    ], { cwd: appDir, stdio: 'inherit', env });
    if (prepare.status !== 0) fail('the perf channel preparation flow failed');

    const results = [];
    for (const label of ['cold', 'warm']) {
        const offset = fs.existsSync(metroLogPath) ? fs.statSync(metroLogPath).size : 0;
        const startedAt = Date.now();
        log(`running the ${label} large-session flow`);
        const flow = run(maestro, [
            '--device', udid, 'test',
            '-e', `APP_ID=${bundleId}`,
            '-e', `PERF_LABEL=${label}`,
            '.maestro/perf-open-large.yml',
        ], { cwd: appDir, stdio: 'inherit', env });
        if (flow.status !== 0) fail(`the ${label} perf flow failed`);
        // Metro writes the client's console output asynchronously; give the probe's next 3s
        // cumulative window time to land as well.
        await new Promise((resolve) => setTimeout(resolve, 3_500));
        const text = readAppendedLog(offset);
        const parsed = parseNativePerf(text);
        results.push({ label, parsed });
        for (const shot of [`${label}-open`, `${label}-scrolled`]) {
            const source = findMaestroScreenshot(startedAt, shot);
            if (source) {
                const target = path.join(artifactsDir, `ios-perf-large-${shot}.png`);
                fs.copyFileSync(source, target);
                log(`screenshot: ${target}`);
            }
        }
    }
    writeNativePerfReport(results, bundleId);
}

function javaHomeForMaestro() {
    return process.env.JAVA_HOME
        ?? (fs.existsSync(homebrewJava) ? homebrewJava
            : fs.existsSync(bundledJava) ? bundledJava
                : '/opt/homebrew/opt/openjdk@17');
}

async function main() {
    await fsp.mkdir(artifactsDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(logsDir, { recursive: true, mode: 0o700 });

    const account = JSON.parse(await fsp.readFile(accountFile, 'utf8'));
    if (typeof account.backupKey !== 'string') fail('the dev-loop account has no backupKey; rerun scripts/dev-loop.mjs');

    if ((await fetchStatus(`http://127.0.0.1:${serverPort}/health`)) !== 200) {
        fail(`the isolated server is not running; start it with: node scripts/dev-loop.mjs --keep`);
    }

    const runtime = newestIosRuntime();
    if (!runtime) fail('no iOS simulator runtime installed; run: xcodebuild -downloadPlatform iOS');

    const udid = deviceFor(runtime);
    log(`simulator ${deviceName} (${udid}) on ${runtime}`);
    run('xcrun', ['simctl', 'boot', udid]);
    run('open', ['-a', 'Simulator', '--args', '-CurrentDeviceUDID', udid]);

    const app = findApp();
    if (!app) fail(`no built app under ${buildDir}; build it with expo run:ios --device generic --port ${metroPort}`);
    const bundleId = bundleIdOf(app);
    if (perf) {
        // A clean install is what makes the first open cold: the message cache and hot windows
        // live in the app container, and reinstalling is the only reset the simulator offers.
        log('perf run: uninstalling the app to clear its caches');
        run('xcrun', ['simctl', 'uninstall', udid, bundleId]);
    }
    // `simctl uninstall` keeps the simulator's Keychain, so an auth token restored by an earlier
    // run survives a reinstall; the App then skips the restore screen and stays on that stale
    // account while the server fixtures live under the current `.dev-loop/account.json` user.
    // This device is dedicated to the loop, so clear its credentials before every install.
    run('xcrun', ['simctl', 'keychain', udid, 'reset']);
    log(`installing ${app} (${bundleId})`);
    const installed = run('xcrun', ['simctl', 'install', udid, app]);
    if (installed.status !== 0) fail(installed.stderr || 'install failed');
    // The Expo dev build's floating Tools button sits over the home settings gear and swallows
    // taps meant for the App. It is a UserDefaults preference; turn it off for the loop device.
    run('xcrun', ['simctl', 'spawn', udid, 'defaults', 'write', bundleId, 'EXDevMenuShowFloatingActionButton', '-bool', 'false']);
    // A fresh install opens the developer-menu onboarding asynchronously, after Maestro's first
    // screen check; the sheet then intercepts the restore and perf taps. Expo reads these
    // UserDefaults keys on launch, so mark onboarding finished and keep the menu from opening at
    // launch (its default is true on iOS). The gesture interceptors are disabled too: Maestro's
    // swipes otherwise open the menu mid-flow.
    run('xcrun', ['simctl', 'spawn', udid, 'defaults', 'write', bundleId, 'EXDevMenuIsOnboardingFinished', '-bool', 'true']);
    run('xcrun', ['simctl', 'spawn', udid, 'defaults', 'write', bundleId, 'EXDevMenuShowsAtLaunch', '-bool', 'false']);
    run('xcrun', ['simctl', 'spawn', udid, 'defaults', 'write', bundleId, 'EXDevMenuTouchGestureEnabled', '-bool', 'false']);
    run('xcrun', ['simctl', 'spawn', udid, 'defaults', 'write', bundleId, 'EXDevMenuMotionGestureEnabled', '-bool', 'false']);

    await ensureMetro();

    if (!fs.existsSync(maestro)) fail('Maestro is not installed; install it from mobile.dev');
    log('restoring the isolated account with Maestro');
    const javaHome = javaHomeForMaestro();
    const flow = run(maestro, ['--device', udid, 'test', '-e', `APP_ID=${bundleId}`, '-e', `BACKUP_KEY=${account.backupKey}`, '.maestro/restore-dev-account.yml'], {
        cwd: appDir,
        stdio: 'inherit',
        env: {
            ...process.env,
            JAVA_HOME: javaHome,
            PATH: `${javaHome}/bin:${process.env.PATH ?? ''}`,
        },
    });
    if (flow.status !== 0) fail('Maestro flow failed');

    const screenshot = path.join(artifactsDir, 'ios-home.png');
    const shot = run('xcrun', ['simctl', 'io', udid, 'screenshot', screenshot]);
    if (shot.status !== 0) fail(shot.stderr || 'screenshot failed');
    log(`screenshot: ${screenshot}`);

    if (perf) {
        await runPerfLane(udid, bundleId);
    }
    log('done');
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
