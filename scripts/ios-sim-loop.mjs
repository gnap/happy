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

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(repoRoot, 'packages/happy-app');
const loopDir = path.join(repoRoot, '.dev-loop');
const accountFile = path.join(loopDir, 'account.json');
const artifactsDir = path.join(loopDir, 'artifacts');
const logsDir = path.join(loopDir, 'logs');
const buildDir = path.join(loopDir, 'ios-build');
const metroPort = Number(process.env.HAPPY_DEV_LOOP_METRO_PORT ?? 8083);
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
    log(`installing ${app} (${bundleId})`);
    const installed = run('xcrun', ['simctl', 'install', udid, app]);
    if (installed.status !== 0) fail(installed.stderr || 'install failed');

    await ensureMetro();

    if (!fs.existsSync(maestro)) fail('Maestro is not installed; install it from mobile.dev');
    log('restoring the isolated account with Maestro');
    const javaHome = process.env.JAVA_HOME
        ?? (fs.existsSync(homebrewJava) ? homebrewJava
            : fs.existsSync(bundledJava) ? bundledJava
                : '/opt/homebrew/opt/openjdk@17');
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
    log('done');
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
