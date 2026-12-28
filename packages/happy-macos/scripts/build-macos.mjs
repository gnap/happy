#!/usr/bin/env node
/**
 * Build the native macOS target.
 *
 *   node scripts/build-macos.mjs debug    # Debug + Metro (like Tauri dev)
 *   node scripts/build-macos.mjs release  # Release + bundled Hermes JS/assets + HappyMac.app + DMG
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const macosDir = path.join(root, 'macos');
const derivedData = path.join(macosDir, 'build');

const mode = (process.argv[2] || 'debug').toLowerCase();
if (mode !== 'debug' && mode !== 'release') {
    console.error(`Usage: node scripts/build-macos.mjs <debug|release>`);
    process.exit(2);
}

const isRelease = mode === 'release';
const configuration = isRelease ? 'Release' : 'Debug';
const appEnv = process.env.APP_ENV || (isRelease ? 'production' : 'development');
const signingIdentity = process.env.CODE_SIGN_IDENTITY || '-';
const developmentTeam = process.env.DEVELOPMENT_TEAM || '';
const nodeBinary = process.execPath;
const pathWithNode = `${path.dirname(nodeBinary)}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`;

function run(command, args, options = {}) {
    const result = spawnSync(command, args, {
        stdio: options.capture ? 'pipe' : 'inherit',
        encoding: 'utf8',
        cwd: options.cwd,
        env: options.env ?? process.env,
    });
    if (result.status !== 0) {
        if (options.capture) {
            if (result.stdout) process.stdout.write(result.stdout);
            if (result.stderr) process.stderr.write(result.stderr);
        }
        throw new Error(`${command} exited with ${result.status ?? result.signal}`);
    }
    return result.stdout ?? '';
}

function readPlist(file) {
    return JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', file], { capture: true }));
}

function fileSize(file) {
    return fs.statSync(file).size;
}

function humanSize(bytes) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const buildEnv = {
    ...process.env,
    PATH: pathWithNode,
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    RCT_NEW_ARCH_ENABLED: '1',
    NODE_BINARY: nodeBinary,
    APP_ENV: appEnv,
    NODE_ENV: isRelease ? 'production' : (process.env.NODE_ENV || 'development'),
};
// Release must run the bundle phase. `react-native-xcode.sh` treats any non-empty
// SKIP_BUNDLING (including "0") as truthy, so remove both overrides entirely.
delete buildEnv.SKIP_BUNDLING;
delete buildEnv.FORCE_BUNDLING;

// Metro and the Release bundle resolve @slopus/happy-wire through its built dist/
// (package exports), not the TypeScript sources. A worktree whose dist/ predates a
// merged wire change keeps exporting the old surface and crashes at runtime, so
// rebuild it before any native build can package or serve the app.
function buildHappyWire(env) {
    const wireRoot = path.resolve(root, '..', 'happy-wire');
    if (!fs.existsSync(path.join(wireRoot, 'package.json'))) {
        return;
    }
    const repoNodeModules = path.resolve(root, '..', '..', 'node_modules');
    const typescript = path.join(repoNodeModules, 'typescript', 'bin', 'tsc');
    const pkgroll = path.join(repoNodeModules, 'pkgroll', 'dist', 'cli.mjs');
    if (!fs.existsSync(typescript) || !fs.existsSync(pkgroll)) {
        throw new Error('Cannot rebuild @slopus/happy-wire: workspace dependencies are missing');
    }
    console.log('==> Rebuilding @slopus/happy-wire');
    fs.rmSync(path.join(wireRoot, 'dist'), { recursive: true, force: true });
    run(process.execPath, [typescript, '--noEmit'], { cwd: wireRoot, env });
    run(process.execPath, [pkgroll], { cwd: wireRoot, env });
}

buildHappyWire(buildEnv);

const xcodeArgs = [
    '-workspace', 'HappyMac.xcworkspace',
    '-scheme', 'HappyMac-macOS',
    '-configuration', configuration,
    '-destination', 'platform=macOS',
    '-derivedDataPath', 'build',
    'ONLY_ACTIVE_ARCH=YES',
    `CODE_SIGN_IDENTITY=${signingIdentity}`,
    'CODE_SIGN_STYLE=Manual',
    `DEVELOPMENT_TEAM=${developmentTeam}`,
    'build',
];

// A release's stale JS bundle/assets from earlier layouts must not survive into the new
// app (the bundle phase writes assets but does not clear the Resources/assets tree).
if (isRelease) {
    const previousResources = path.join(derivedData, 'Build', 'Products', 'Release', 'HappyMac.app', 'Contents', 'Resources');
    fs.rmSync(path.join(previousResources, 'assets'), { recursive: true, force: true });
    fs.rmSync(path.join(previousResources, 'main.jsbundle'), { force: true });
}

console.log(`==> Building HappyMac (${configuration}) with APP_ENV=${appEnv}`);
run('xcodebuild', xcodeArgs, { env: buildEnv, cwd: macosDir });

const productsDir = path.join(derivedData, 'Build', 'Products', configuration);
const builtApp = path.join(productsDir, 'HappyMac.app');
if (!fs.existsSync(builtApp)) {
    throw new Error(`Built app not found at ${builtApp}`);
}

if (!isRelease) {
    console.log(`\nDebug app: ${builtApp}`);
    console.log('Run `npm run start` (Metro on 8092) and open the app.');
    process.exit(0);
}

// ---- Release validation + bundling ----

const resources = path.join(builtApp, 'Contents', 'Resources');
const bundlePath = path.join(resources, 'main.jsbundle');
if (!fs.existsSync(bundlePath) || fileSize(bundlePath) < 100_000) {
    throw new Error(`Release JS bundle missing or too small: ${bundlePath}`);
}
const info = readPlist(path.join(builtApp, 'Contents', 'Info.plist'));
const iconKeys = [info.CFBundleIconName, info.CFBundleIconFile].filter(Boolean);
const bundledIcon = path.join(resources, 'Happy.icns');
if (iconKeys.length === 0 || !/^(Happy|AppIcon)$/.test(String(info.CFBundleIconFile)) || !fs.existsSync(bundledIcon)) {
    throw new Error(`Release app icon is missing (CFBundleIconFile=${info.CFBundleIconFile ?? 'unset'}, Happy.icns=${fs.existsSync(bundledIcon)})`);
}
if (info.CFBundleDisplayName !== 'Happy') {
    throw new Error(`Unexpected Release display name: ${info.CFBundleDisplayName ?? 'unset'}`);
}
console.log(`==> Verified bundled JS: ${bundlePath} (${humanSize(fileSize(bundlePath))})`);
console.log(`==> Verified app icon: ${info.CFBundleIconFile} + Happy.icns (${humanSize(fileSize(bundledIcon))})`);

const bundleDir = path.join(derivedData, 'Bundle', 'Release');
fs.rmSync(bundleDir, { recursive: true, force: true });
fs.mkdirSync(bundleDir, { recursive: true });

const packagedApp = path.join(bundleDir, 'HappyMac.app');
run('ditto', [builtApp, packagedApp]);

// Installable DMG: the app beside an Applications shortcut, compressed read-only.
const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : process.arch;
const version = info.CFBundleShortVersionString || '1.0';
const dmgPath = path.join(bundleDir, `HappyMac-${version}-${arch}.dmg`);
const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'happy-macos-dmg-'));
try {
    run('ditto', [packagedApp, path.join(staging, 'HappyMac.app')]);
    fs.symlinkSync('/Applications', path.join(staging, 'Applications'));
    run('hdiutil', [
        'create',
        '-volname', 'HappyMac',
        '-srcfolder', staging,
        '-ov',
        '-format', 'UDZO',
        dmgPath,
    ]);
} finally {
    fs.rmSync(staging, { recursive: true, force: true });
}

console.log(`\nRelease app: ${packagedApp}`);
console.log(`Release DMG: ${dmgPath} (${humanSize(fileSize(dmgPath))})`);
