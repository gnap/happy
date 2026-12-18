/**
 * Apply and verify the Happy Agent provider patches before building the CLI bundle.
 *
 * On some Linux hosts `bun install` skips the root postinstall hook (missing node/yarn), which
 * leaves `node_modules/@slopus/happy-providers` unpatched and makes a deployed daemon fail in
 * ways that look like account/provider errors. Running this idempotently from `prebuild` keeps
 * local and deployed builds on the same patched provider; `--check` verifies without writing.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const patchDir = join(repoRoot, 'patches');
const checkOnly = process.argv.includes('--check');
const patchPrefix = '@slopus+happy-providers+';
const packageDir = join(repoRoot, 'node_modules', '@slopus', 'happy-providers');
const packageJsonPath = join(packageDir, 'package.json');

function fail(message: string): never {
    console.error(`[provider-patches] ${message}`);
    process.exit(1);
}

if (!existsSync(packageJsonPath)) {
    fail(`cannot find ${packageJsonPath}; run bun install before building.`);
}
const patches = existsSync(patchDir)
    ? readdirSync(patchDir).filter((name) => name.startsWith(patchPrefix) && name.endsWith('.patch')).sort()
    : [];
if (patches.length === 0) {
    fail(`no ${patchPrefix}*.patch file found in ${patchDir}.`);
}
const installedVersion = (JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version?: string }).version;
for (const patchName of patches) {
    const match = /\+(\d+\.\d+\.\d+)\.patch$/u.exec(patchName);
    if (match && match[1] !== installedVersion) {
        fail(`${patchName} targets @slopus/happy-providers@${match[1]} but ${installedVersion} is installed; refresh the patch.`);
    }
}

function runPatch(args: string[], patchPath: string) {
    const result = spawnSync('patch', ['-p1', ...args, '-i', patchPath], {
        cwd: repoRoot,
        encoding: 'utf8',
    });
    if (result.error) {
        fail(`could not run patch: ${result.error.message}`);
    }
    return result;
}

function detail(result: ReturnType<typeof runPatch>): string {
    return [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
}

for (const patchName of patches) {
    const patchPath = join(patchDir, patchName);
    const reversed = runPatch(['-R', '--dry-run'], patchPath);
    if (reversed.status === 0) {
        console.log(`[provider-patches] ${patchName} already applied`);
        continue;
    }
    if (checkOnly) {
        fail(`${patchName} is not applied. Run \`bun scripts/ensure-provider-patches.ts\` or rebuild.`);
    }
    const forwardDryRun = runPatch(['--dry-run'], patchPath);
    if (forwardDryRun.status !== 0) {
        fail(`${patchName} does not apply cleanly (provider package drifted?):\n${detail(forwardDryRun)}`);
    }
    const applied = runPatch([], patchPath);
    if (applied.status !== 0) {
        fail(`${patchName} failed to apply:\n${detail(applied)}`);
    }
    const verified = runPatch(['-R', '--dry-run'], patchPath);
    if (verified.status !== 0) {
        fail(`${patchName} applied but failed verification:\n${detail(verified)}`);
    }
    console.log(`[provider-patches] applied ${patchName}`);
}
