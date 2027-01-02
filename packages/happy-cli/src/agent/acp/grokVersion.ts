import { spawnSync } from 'node:child_process';

/** The oldest Grok CLI whose `grok agent stdio` ACP server this runner targets. */
export const MIN_GROK_VERSION = [0, 2, 0] as const;

export type SemanticVersion = [number, number, number];

/** Read the first `major.minor.patch` in a version banner (e.g. `grok 0.2.111 (hash)`). */
export function parseGrokVersion(text: string): SemanticVersion | null {
  const match = text.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function grokVersionIsSupported(
  text: string,
  minimum: readonly [number, number, number] = MIN_GROK_VERSION,
): boolean {
  const version = parseGrokVersion(text);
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
 * Run `grok --version` before an ACP process is spawned so a host without the CLI fails with an
 * install hint instead of a bare ENOENT from the transport.
 */
export function checkGrokVersion(command: string): {
  ok: boolean;
  version?: string;
  error?: string;
} {
  const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (result.error) {
    return {
      ok: false,
      error: `Unable to run ${command} --version: ${result.error.message}. Install the Grok CLI (>= ${MIN_GROK_VERSION.join('.')}) from https://github.com/xai-org/grok-build`,
    };
  }
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (result.status !== 0) {
    return {
      ok: false,
      error: `Grok CLI check failed (exit ${result.status ?? 'unknown'}): ${output.trim().slice(0, 200) || 'no output'}. Install or update the Grok CLI.`,
    };
  }
  const parsed = parseGrokVersion(output);
  if (!parsed) {
    return {
      ok: false,
      error: `Could not read a version from ${command} --version (output: ${output.trim().slice(0, 200)})`,
    };
  }
  const version = parsed.join('.');
  if (!grokVersionIsSupported(output)) {
    return {
      ok: false,
      version,
      error: `Grok CLI ${version} is older than the required ${MIN_GROK_VERSION.join('.')}; update it.`,
    };
  }
  return { ok: true, version };
}
