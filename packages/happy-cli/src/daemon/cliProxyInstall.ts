/**
 * Managed installation and removal of the CLIProxyAPI binary.
 *
 * The installer owns `bin/` and `install.json` under the CLI proxy root. Service config, keys,
 * projected auth files, and runtime state are owned by the local services process and are
 * preserved across normal install/update/uninstall operations.
 */

import { createHash } from 'node:crypto';
import {
    chmodSync,
    createReadStream,
    createWriteStream,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { once } from 'node:events';
import { t as listTar, x as extractTar } from 'tar';
import { configuration } from '@/configuration';
import {
    CLI_PROXY_RELEASE_VERSION,
    cliProxyReleaseAsset,
    cliProxyReleaseBaseUrlFor,
    cliProxyReleaseUrl,
    cliProxyTargetFor,
    type CliProxyReleaseTarget,
} from './cliProxyRelease';

export const CLI_PROXY_BINARY_NAME = 'cli-proxy-api';
export const CLI_PROXY_MANIFEST_NAME = 'install.json';
export const CLI_PROXY_PREVIOUS_BINARY_NAME = 'cli-proxy-api.prev';
export const CLI_PROXY_LOG_MAX_BYTES = 10 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;

export type CliProxyInstallSource = 'github-release' | 'mirror' | 'archive';

export type CliProxyInstallManifest = {
    schema: 1;
    version: string;
    target: CliProxyReleaseTarget;
    asset: string;
    sha256: string;
    source: CliProxyInstallSource;
    binary: string;
    installedAt: number;
};

export type CliProxyInstallOptions = {
    rootDir?: string;
    platform?: NodeJS.Platform;
    arch?: string;
    force?: boolean;
    archive?: string;
    releaseBaseUrl?: string;
    fetchImpl?: typeof fetch;
    now?: () => number;
    log?: (message: string) => void;
    /** Test seam for fixture archives; production resolves the compiled-in pinned release. */
    pinnedRelease?: { version: string; asset: string; sha256: string };
};

export type CliProxyInstallResult = {
    status: 'installed' | 'updated' | 'up-to-date';
    manifest: CliProxyInstallManifest;
    binaryPath: string;
    previousManifest: CliProxyInstallManifest | null;
    hadPreviousBinary: boolean;
};

export type CliProxyUninstallOptions = {
    rootDir?: string;
    purge?: boolean;
};

export type CliProxyUninstallResult = {
    removed: string[];
    preserved: string[];
};

function defaultRootDir(): string {
    return join(configuration.happyHomeDir, 'cli-proxy');
}

export function cliProxyRootDir(rootDir?: string): string {
    return rootDir ?? defaultRootDir();
}

export function cliProxyBinaryPath(rootDir?: string): string {
    const platform = process.platform === 'win32' ? 'cli-proxy-api.exe' : CLI_PROXY_BINARY_NAME;
    return join(cliProxyRootDir(rootDir), 'bin', platform);
}

export function cliProxyInstallManifestPath(rootDir?: string): string {
    return join(cliProxyRootDir(rootDir), CLI_PROXY_MANIFEST_NAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ensurePrivateDir(path: string): void {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    try { chmodSync(path, 0o700); } catch { /* best effort */ }
}

function writeFileAtomic(path: string, content: string | Buffer, mode: number): void {
    ensurePrivateDir(dirname(path));
    const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, content, { mode });
    try { chmodSync(temp, mode); } catch { /* best effort */ }
    renameSync(temp, path);
}

function unlinkIfExists(path: string): void {
    try { unlinkSync(path); } catch { /* absent or already removed */ }
}

export function readCliProxyInstallManifest(rootDir?: string): CliProxyInstallManifest | null {
    const path = cliProxyInstallManifestPath(rootDir);
    try {
        if (!existsSync(path)) return null;
        const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        if (!isRecord(raw) || raw.schema !== 1) return null;
        const target = raw.target;
        if (target !== 'darwin-aarch64' && target !== 'darwin-x64'
            && target !== 'linux-aarch64' && target !== 'linux-x64') {
            return null;
        }
        if (typeof raw.version !== 'string'
            || typeof raw.asset !== 'string'
            || typeof raw.sha256 !== 'string'
            || typeof raw.installedAt !== 'number'
            || (raw.source !== 'github-release' && raw.source !== 'mirror' && raw.source !== 'archive')
            || raw.binary !== `bin/${CLI_PROXY_BINARY_NAME}`) {
            return null;
        }
        return {
            schema: 1,
            version: raw.version,
            target,
            asset: raw.asset,
            sha256: raw.sha256,
            source: raw.source,
            binary: raw.binary,
            installedAt: raw.installedAt,
        };
    } catch {
        return null;
    }
}

function writeCliProxyInstallManifest(rootDir: string, manifest: CliProxyInstallManifest): void {
    writeFileAtomic(
        cliProxyInstallManifestPath(rootDir),
        JSON.stringify(manifest, null, 2) + '\n',
        0o600,
    );
}

/** Validate one tar entry before extracting anything. */
export function isSafeCliProxyArchiveEntry(entryPath: string, entryType: string): boolean {
    if (!entryPath || entryPath.includes('\0')) return false;
    const normalized = entryPath.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return false;
    if (normalized.split('/').some((part) => part === '..')) return false;
    return entryType === 'File' || entryType === 'Directory';
}

async function sha256File(path: string): Promise<string> {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    for await (const chunk of stream) hash.update(chunk as Buffer);
    return hash.digest('hex');
}

async function downloadToFile(
    url: string,
    destination: string,
    fetchImpl: typeof fetch,
    maxBytes: number,
): Promise<string> {
    const response = await fetchImpl(url, { redirect: 'follow' });
    if (!response.ok) {
        throw new Error(`CLIProxyAPI download failed (${response.status}) for ${url}`);
    }
    const hash = createHash('sha256');
    let bytes = 0;
    const output = createWriteStream(destination, { mode: 0o600 });
    try {
        if (response.body) {
            for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
                const buffer = Buffer.from(chunk);
                bytes += buffer.length;
                if (bytes > maxBytes) throw new Error('CLIProxyAPI archive exceeded the maximum allowed size');
                hash.update(buffer);
                if (!output.write(buffer)) await once(output, 'drain');
            }
        } else {
            const buffer = Buffer.from(await response.arrayBuffer());
            if (buffer.length > maxBytes) throw new Error('CLIProxyAPI archive exceeded the maximum allowed size');
            hash.update(buffer);
            output.write(buffer);
        }
    } finally {
        await new Promise<void>((resolveWrite, rejectWrite) => {
            output.end((error?: Error | null) => error ? rejectWrite(error) : resolveWrite());
        });
    }
    try { chmodSync(destination, 0o600); } catch { /* best effort */ }
    return hash.digest('hex');
}

async function extractCliProxyBinary(archivePath: string, stagingDir: string): Promise<string> {
    const entries: Array<{ path: string; type: string }> = [];
    await listTar({
        file: archivePath,
        strict: true,
        onentry: (entry) => {
            entries.push({ path: entry.path, type: String(entry.type ?? '') });
        },
    });
    for (const entry of entries) {
        if (!isSafeCliProxyArchiveEntry(entry.path, entry.type)) {
            throw new Error(`refusing unsafe CLIProxyAPI archive entry: ${entry.path}`);
        }
    }
    const binaries = entries.filter((entry) =>
        entry.type === 'File' && posix.basename(entry.path) === CLI_PROXY_BINARY_NAME);
    if (binaries.length !== 1) {
        throw new Error(
            binaries.length === 0
                ? 'CLIProxyAPI archive does not contain the cli-proxy-api binary'
                : 'CLIProxyAPI archive contains more than one cli-proxy-api binary',
        );
    }
    const archiveBinary = binaries[0]!.path;
    const extractDir = join(stagingDir, 'extract');
    ensurePrivateDir(extractDir);
    await extractTar({
        file: archivePath,
        cwd: extractDir,
        strict: true,
        filter: (entryPath: string, entry: unknown) =>
            entryPath === archiveBinary
            && typeof (entry as { type?: unknown })?.type === 'string'
            && (entry as { type: string }).type === 'File',
    });
    const extracted = resolve(extractDir, archiveBinary);
    const root = resolve(extractDir);
    if (extracted !== root && !extracted.startsWith(`${root}/`)) {
        throw new Error('CLIProxyAPI binary escaped the extraction directory');
    }
    const stat = lstatSync(extracted);
    if (!stat.isFile() || stat.size === 0) {
        throw new Error('CLIProxyAPI extracted binary is missing or invalid');
    }
    chmodSync(extracted, 0o700);
    return extracted;
}

export async function installCliProxy(options: CliProxyInstallOptions = {}): Promise<CliProxyInstallResult> {
    const rootDir = cliProxyRootDir(options.rootDir);
    const platform = options.platform ?? process.platform;
    const arch = options.arch ?? process.arch;
    const target = cliProxyTargetFor(platform, arch);
    if (!target) {
        throw new Error(`CLIProxyAPI is not supported on ${platform}/${arch} (supported: macOS arm64/x64, Linux arm64/x64)`);
    }
    const pinnedAsset = cliProxyReleaseAsset(target);
    const pinned = {
        version: options.pinnedRelease?.version ?? CLI_PROXY_RELEASE_VERSION,
        asset: options.pinnedRelease?.asset ?? pinnedAsset.asset,
        sha256: options.pinnedRelease?.sha256 ?? pinnedAsset.sha256,
    };
    const binaryPath = join(rootDir, 'bin', CLI_PROXY_BINARY_NAME);
    const previousManifest = readCliProxyInstallManifest(rootDir);

    ensurePrivateDir(rootDir);
    ensurePrivateDir(join(rootDir, 'bin'));

    if (!options.force
        && previousManifest
        && previousManifest.version === pinned.version
        && previousManifest.target === target
        && previousManifest.sha256 === pinned.sha256
        && existsSync(binaryPath)
        && statSync(binaryPath).size > 0) {
        return {
            status: 'up-to-date',
            manifest: previousManifest,
            binaryPath,
            previousManifest: null,
            hadPreviousBinary: false,
        };
    }

    const archivePath = options.archive?.trim();
    const url = cliProxyReleaseUrl(target, options.releaseBaseUrl, pinned.asset);
    const source: CliProxyInstallSource = archivePath
        ? 'archive'
        : cliProxyReleaseBaseUrlFor(url);
    const stagingDir = join(rootDir, `.staging-${process.pid}-${Date.now()}`);
    ensurePrivateDir(stagingDir);
    const nextBinary = join(rootDir, 'bin', `${CLI_PROXY_BINARY_NAME}.next`);
    const previousBinary = join(rootDir, 'bin', CLI_PROXY_PREVIOUS_BINARY_NAME);
    let movedPrevious = false;
    let swapped = false;
    try {
        let downloadPath = archivePath;
        if (!downloadPath) {
            downloadPath = join(stagingDir, pinned.asset);
            await downloadToFile(url, downloadPath, options.fetchImpl ?? fetch, MAX_ARCHIVE_BYTES);
        }
        if (!existsSync(downloadPath) || !statSync(downloadPath).isFile()) {
            throw new Error(`CLIProxyAPI archive not found: ${downloadPath}`);
        }
        const digest = await sha256File(downloadPath);
        if (digest.toLowerCase() !== pinned.sha256.toLowerCase()) {
            throw new Error(
                `CLIProxyAPI archive checksum mismatch: expected ${pinned.sha256}, got ${digest}`,
            );
        }
        const extracted = await extractCliProxyBinary(downloadPath, stagingDir);
        unlinkIfExists(nextBinary);
        renameSync(extracted, nextBinary);
        chmodSync(nextBinary, 0o700);
        const hadPreviousBinary = existsSync(binaryPath);
        if (hadPreviousBinary) {
            unlinkIfExists(previousBinary);
            renameSync(binaryPath, previousBinary);
            movedPrevious = true;
        }
        try {
            renameSync(nextBinary, binaryPath);
            chmodSync(binaryPath, 0o700);
            swapped = true;
        } catch (error) {
            if (movedPrevious) {
                try { renameSync(previousBinary, binaryPath); } catch { /* rollback best effort */ }
                movedPrevious = false;
            }
            throw error;
        }
        const manifest: CliProxyInstallManifest = {
            schema: 1,
            version: pinned.version,
            target,
            asset: pinned.asset,
            sha256: pinned.sha256,
            source,
            binary: `bin/${CLI_PROXY_BINARY_NAME}`,
            installedAt: (options.now ?? Date.now)(),
        };
        writeCliProxyInstallManifest(rootDir, manifest);
        return {
            status: previousManifest || movedPrevious ? 'updated' : 'installed',
            manifest,
            binaryPath,
            previousManifest,
            hadPreviousBinary: movedPrevious,
        };
    } catch (error) {
        if (swapped) {
            if (movedPrevious) {
                unlinkIfExists(binaryPath);
                try { renameSync(previousBinary, binaryPath); } catch { /* best effort */ }
            } else {
                unlinkIfExists(binaryPath);
            }
        } else if (movedPrevious && !existsSync(binaryPath)) {
            try { renameSync(previousBinary, binaryPath); } catch { /* best effort */ }
        }
        throw error;
    } finally {
        rmSync(stagingDir, { recursive: true, force: true });
        unlinkIfExists(nextBinary);
    }
}

/** Remove the retained previous binary after a successful install/restart. */
export function finalizeCliProxyInstall(rootDir?: string): void {
    const root = cliProxyRootDir(rootDir);
    unlinkIfExists(join(root, 'bin', CLI_PROXY_PREVIOUS_BINARY_NAME));
}

/** Restore the previous binary and install manifest after a failed upgrade restart. */
export function rollbackCliProxyInstall(
    rootDir: string | undefined,
    previousManifest: CliProxyInstallManifest | null,
): void {
    const root = cliProxyRootDir(rootDir);
    const binaryPath = join(root, 'bin', CLI_PROXY_BINARY_NAME);
    const previousBinary = join(root, 'bin', CLI_PROXY_PREVIOUS_BINARY_NAME);
    if (existsSync(previousBinary)) {
        unlinkIfExists(binaryPath);
        renameSync(previousBinary, binaryPath);
        chmodSync(binaryPath, 0o700);
    }
    if (previousManifest) {
        writeCliProxyInstallManifest(root, previousManifest);
    } else {
        unlinkIfExists(cliProxyInstallManifestPath(root));
    }
}

/** Disable a stale service config when uninstalling while the daemon is not running. */
export function disableCliProxyServiceConfig(rootDir?: string): void {
    const root = cliProxyRootDir(rootDir);
    const path = join(root, 'config.json');
    try {
        if (!existsSync(path)) return;
        const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        if (!isRecord(raw) || raw.enabled === false) return;
        writeFileAtomic(path, JSON.stringify({ ...raw, enabled: false }, null, 2) + '\n', 0o600);
    } catch {
        // A malformed config will be replaced by the daemon's default when it starts.
    }
}

/** Remove the installed binary and generated runtime state, preserving config unless purged. */
export function uninstallCliProxy(options: CliProxyUninstallOptions = {}): CliProxyUninstallResult {
    const root = cliProxyRootDir(options.rootDir);
    if (options.purge) {
        rmSync(root, { recursive: true, force: true });
        return { removed: [root], preserved: [] };
    }
    const removed: string[] = [];
    const remove = (path: string): void => {
        if (!existsSync(path)) return;
        rmSync(path, { recursive: true, force: true });
        removed.push(path);
    };
    remove(join(root, 'bin', CLI_PROXY_BINARY_NAME));
    remove(join(root, 'bin', CLI_PROXY_PREVIOUS_BINARY_NAME));
    remove(join(root, 'bin', `${CLI_PROXY_BINARY_NAME}.next`));
    try { rmSync(join(root, 'bin'), { recursive: true, force: true }); } catch { /* absent */ }
    for (const name of [
        CLI_PROXY_MANIFEST_NAME,
        'config.yaml',
        'state.json',
        'projected-codex-auths.json',
        'cli-proxy.log',
        'cli-proxy.log.1',
    ]) {
        remove(join(root, name));
    }
    remove(join(root, 'auths'));
    // Remove any interrupted installer staging directories.
    try {
        for (const entry of readdirSync(root)) {
            if (entry.startsWith('.staging-')) remove(join(root, entry));
        }
    } catch {
        // Root may already be gone.
    }
    return {
        removed,
        preserved: existsSync(join(root, 'config.json')) ? [join(root, 'config.json')] : [],
    };
}
