import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  antigravityVersionIsSupported,
  checkAntigravityVersion,
  parseAntigravityVersion,
} from './antigravityVersion';

/** A throwaway executable that answers `--version` the way the test needs. */
function fakeAgy(dir: string, body: string): string {
  const path = join(dir, 'agy');
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

describe('parseAntigravityVersion', () => {
  it('reads the version from a CLI banner', () => {
    expect(parseAntigravityVersion('agy version 1.5.25')).toEqual([1, 5, 25]);
    expect(parseAntigravityVersion('Antigravity CLI v1.5.5 (build 454222)')).toEqual([1, 5, 5]);
  });

  it('rejects output with no semantic version', () => {
    expect(parseAntigravityVersion('agy: command not found')).toBeNull();
  });
});

describe('antigravityVersionIsSupported', () => {
  it('requires at least 1.5.5', () => {
    expect(antigravityVersionIsSupported('1.5.4')).toBe(false);
    expect(antigravityVersionIsSupported('1.5.5')).toBe(true);
    expect(antigravityVersionIsSupported('1.5.25')).toBe(true);
    expect(antigravityVersionIsSupported('1.6.0')).toBe(true);
  });

  it('compares major and minor components numerically', () => {
    expect(antigravityVersionIsSupported('2.0.0')).toBe(true);
    expect(antigravityVersionIsSupported('0.9.9')).toBe(false);
    expect(antigravityVersionIsSupported('not a version')).toBe(false);
  });
});

describe('checkAntigravityVersion', () => {
  it('reports a missing binary with the install hint', () => {
    const check = checkAntigravityVersion('happy-agy-binary-that-does-not-exist');
    expect(check.ok).toBe(false);
    expect(check.error).toContain('Antigravity CLI');
    expect(check.error).toContain('install.sh');
  });

  it.skipIf(process.platform === 'win32')('accepts a supported binary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-version-'));
    try {
      const check = checkAntigravityVersion(fakeAgy(dir, 'echo "agy 1.5.25"'));
      expect(check).toEqual({ ok: true, version: '1.5.25' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('rejects a version older than the minimum', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-version-'));
    try {
      const check = checkAntigravityVersion(fakeAgy(dir, 'echo "agy 1.5.4"'));
      expect(check.ok).toBe(false);
      expect(check.version).toBe('1.5.4');
      expect(check.error).toContain('older than the required 1.5.5');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('does not trust a version printed by a failed invocation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-version-'));
    try {
      const check = checkAntigravityVersion(fakeAgy(dir, 'echo "1.5.25: cannot start" >&2; exit 7'));
      expect(check.ok).toBe(false);
      expect(check.error).toContain('exit 7');
      expect(check.version).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
