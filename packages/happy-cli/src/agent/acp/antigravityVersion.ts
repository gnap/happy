import { spawnSync } from 'node:child_process';

/** The oldest Antigravity CLI whose ACP config shape this runner targets. */
export const MIN_ANTIGRAVITY_VERSION = [1, 5, 5] as const;

export type SemanticVersion = [number, number, number];

/** Read the first `major.minor.patch` in a version banner. */
export function parseAntigravityVersion(text: string): SemanticVersion | null {
  const match = text.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function antigravityVersionIsSupported(
  text: string,
  minimum: readonly [number, number, number] = MIN_ANTIGRAVITY_VERSION,
): boolean {
  const version = parseAntigravityVersion(text);
  if (!version) {
    return false;
  }
  for (let index = 0; index < 3; index += 1) {
    if (version[index] !== minimum[index]) {
      return version[index] > minimum[index];
    }
  }
  return true;
}

/**
 * Run `agy --version` and turn a missing/old binary into a message that says what to do.
 * This runs before the ACP process is spawned, so a host without the CLI fails with the
 * install hint rather than a bare ENOENT from the transport.
 */
export function checkAntigravityVersion(command: string): {
  ok: boolean;
  version?: string;
  error?: string;
} {
  const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (result.error) {
    return {
      ok: false,
      error: `Unable to run ${command} --version: ${result.error.message}. Install the Antigravity CLI (>= 1.5.5) from https://antigravity.google/cli/install.sh`,
    };
  }
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  // A failed invocation can still print a version-looking string in its error text; that is not
  // a usable CLI. Require a clean exit before trusting the banner.
  if (result.status !== 0) {
    return {
      ok: false,
      error: `Antigravity CLI check failed (exit ${result.status ?? 'unknown'}): ${output.trim().slice(0, 200) || 'no output'}. Reinstall or update it from https://antigravity.google/cli/install.sh`,
    };
  }
  const parsed = parseAntigravityVersion(output);
  if (!parsed) {
    return {
      ok: false,
      error: `Could not read a version from ${command} --version (output: ${output.trim().slice(0, 200)})`,
    };
  }
  const version = parsed.join('.');
  if (!antigravityVersionIsSupported(output)) {
    return {
      ok: false,
      version,
      error: `Antigravity CLI ${version} is older than the required ${MIN_ANTIGRAVITY_VERSION.join('.')}; update it from https://antigravity.google/cli/install.sh`,
    };
  }
  return { ok: true, version };
}
