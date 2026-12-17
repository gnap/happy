#!/usr/bin/env node
/**
 * Hermes CPU profile of a scripted iOS scroll.
 *
 * The frame probes say *when* the JS thread stalled; this says *where*. It connects to the
 * Hermes inspector target that Expo/Metro exposes, starts the runtime sampling profiler, runs a
 * Maestro flow (by default the scroll-only large-session flow), stops the profiler, and writes the
 * raw CPU profile plus a ranked self-time summary.
 *
 * Prerequisites:
 *   - the isolated loop and its Metro are running (node scripts/dev-loop.mjs --keep)
 *   - the app is installed on the loop simulator, restored to the isolated account, and the
 *     perf prep flow has set the server-only channel / frame probe;
 *   - `ws` is available from the repository root (it is a React Native dependency).
 *
 * Usage:
 *   node scripts/ios-hermes-profile.mjs
 *   node scripts/ios-hermes-profile.mjs --device <udid> --flow packages/happy-app/.maestro/perf-scroll-large.yml
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(repoRoot, 'packages/happy-app');
const loopDir = path.join(repoRoot, '.dev-loop');
const artifactsDir = path.join(loopDir, 'artifacts');
const appPath = path.join(loopDir, 'ios-build', 'Happydev.app');
const metroPort = Number(process.env.HAPPY_DEV_LOOP_METRO_PORT ?? 8083);
const maestro = path.join(loopDir, 'tools', 'maestro', 'bin', 'maestro');
const javaHome = process.env.JAVA_HOME
    ?? (fs.existsSync('/Applications/Android Studio.app/Contents/jbr/Contents/Home')
        ? '/Applications/Android Studio.app/Contents/jbr/Contents/Home'
        : '/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home');

const argValue = (name) => {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : undefined;
};
const flow = argValue('--flow') ?? path.join(appDir, '.maestro', 'perf-scroll-large.yml');
const output = argValue('--out') ?? path.join(artifactsDir, 'hermes-profile.json');
const label = argValue('--label') ?? 'profile';

function fail(message) {
    console.error(`[hermes-profile] ${message}`);
    process.exit(1);
}

function bundleIdOf(app) {
    const read = spawnSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(app, 'Info.plist')], { encoding: 'utf8' });
    if (read.status !== 0 || !read.stdout.trim()) fail(`could not read the bundle id from ${app}`);
    return read.stdout.trim();
}

function bootedDevice() {
    const explicit = argValue('--device');
    if (explicit) return explicit;
    const listed = spawnSync('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], { encoding: 'utf8' });
    if (listed.status !== 0) fail(listed.stderr || 'simctl list failed');
    const devices = Object.values(JSON.parse(listed.stdout).devices ?? {}).flat();
    const happy = devices.find((device) => device.name === 'Happy Dev Loop');
    if (!happy) fail('no booted "Happy Dev Loop" simulator; run scripts/ios-sim-loop.mjs first');
    return happy.udid;
}

async function inspectorTarget() {
    let targets;
    try {
        targets = await (await fetch(`http://127.0.0.1:${metroPort}/json/list`)).json();
    } catch (error) {
        fail(`Metro inspector is not reachable on ${metroPort}: ${String(error)}`);
    }
    const target = targets.find((entry) => entry.webSocketDebuggerUrl);
    if (!target) fail('the app has no Hermes inspector target; is it running against this Metro?');
    return target;
}

function cdpClient(url) {
    const ws = new WebSocket(url, { origin: `http://127.0.0.1:${metroPort}` });
    const pending = new Map();
    let nextId = 0;
    ws.on('message', (data) => {
        const message = JSON.parse(data.toString());
        if (message.id && pending.has(message.id)) {
            const entry = pending.get(message.id);
            pending.delete(message.id);
            if (message.error) entry.reject(new Error(message.error.message));
            else entry.resolve(message.result);
        }
    });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
    });
    const opened = new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
    });
    return { ws, send, opened };
}

function summarize(profile) {
    const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
    const selfMicroseconds = new Map();
    profile.samples.forEach((nodeId, index) => {
        selfMicroseconds.set(nodeId, (selfMicroseconds.get(nodeId) ?? 0) + (profile.timeDeltas[index] ?? 0));
    });
    const byFunction = new Map();
    for (const [nodeId, microseconds] of selfMicroseconds) {
        const frame = nodes.get(nodeId)?.callFrame ?? {};
        const key = `${frame.functionName || '(anonymous)'} @ ${frame.url || '?'}:${(frame.lineNumber ?? 0) + 1}`;
        byFunction.set(key, (byFunction.get(key) ?? 0) + microseconds);
    }
    return [...byFunction.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 30)
        .map(([name, microseconds]) => ({ name, ms: Math.round(microseconds / 100) / 10 }));
}

async function main() {
    if (!fs.existsSync(appPath)) fail(`no simulator app at ${appPath}; build it with expo run:ios`);
    if (!fs.existsSync(maestro)) fail(`Maestro not found at ${maestro}`);
    if (!fs.existsSync(flow)) fail(`flow not found: ${flow}`);
    fs.mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });

    const udid = bootedDevice();
    const bundleId = bundleIdOf(appPath);
    const target = await inspectorTarget();
    const client = cdpClient(target.webSocketDebuggerUrl);
    await client.opened;

    await client.send('Profiler.start');
    console.log(`[hermes-profile] profiling ${target.title ?? bundleId} while ${path.basename(flow)} runs`);

    const startedAt = Date.now();
    const maestroRun = spawnSync(maestro, [
        '--device', udid, 'test',
        '-e', `APP_ID=${bundleId}`,
        '-e', `PERF_LABEL=${label}`,
        flow,
    ], {
        cwd: appDir,
        stdio: 'inherit',
        env: { ...process.env, JAVA_HOME: javaHome, PATH: `${javaHome}/bin:${process.env.PATH ?? ''}` },
    });
    if (maestroRun.status !== 0) fail('the Maestro profile flow failed');

    const { profile } = await client.send('Profiler.stop');
    client.ws.close();
    fs.writeFileSync(output, JSON.stringify(profile) + '\n');
    const summary = summarize(profile);
    const markdown = [
        `# Hermes CPU profile ${new Date().toISOString()}`,
        '',
        `Flow: \`${path.relative(repoRoot, flow)}\`  `,
        `Simulator: \`${udid}\`  `,
        `Duration: ${Math.round((profile.endTime - profile.startTime) / 1000)} s, ${profile.samples.length} samples  `,
        `Raw profile: \`${path.relative(repoRoot, output)}\``,
        '',
        '| Self time | Function |',
        '| ---: | --- |',
        ...summary.map((entry) => `| ${entry.ms} ms | \`${entry.name.replaceAll('|', '\\|')}\` |`),
        '',
    ].join('\n');
    const markdownPath = output.replace(/\.json$/, '.md');
    fs.writeFileSync(markdownPath, markdown + '\n');
    console.log(markdown);
    console.log(`[hermes-profile] wrote ${output} and ${markdownPath} (${Date.now() - startedAt}ms wall)`);
}

main().catch((error) => {
    console.error(`[hermes-profile] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
});
