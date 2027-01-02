import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkGrokVersion,
  grokVersionIsSupported,
  parseGrokVersion,
} from './grokVersion';

function fakeGrok(dir: string, body: string): string {
  const path = join(dir, 'grok');
  writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

describe('parseGrokVersion', () => {
  it('reads the version from the Grok CLI banner', () => {
    expect(parseGrokVersion('grok 0.2.111 (94172f2aa4e5) [stable]')).toEqual([0, 2, 111]);
    expect(parseGrokVersion('Grok CLI 1.0.0')).toEqual([1, 0, 0]);
  });

  it('rejects output with no semantic version', () => {
    expect(parseGrokVersion('grok: command not found')).toBeNull();
  });
});

describe('grokVersionIsSupported', () => {
  it('requires at least 0.2.0', () => {
    expect(grokVersionIsSupported('0.1.9')).toBe(false);
    expect(grokVersionIsSupported('0.2.0')).toBe(true);
    expect(grokVersionIsSupported('0.2.111')).toBe(true);
    expect(grokVersionIsSupported('1.0.0')).toBe(true);
  });
});

describe('checkGrokVersion', () => {
  it('reports a missing binary with the install hint', () => {
    const check = checkGrokVersion('happy-grok-binary-that-does-not-exist');
    expect(check.ok).toBe(false);
    expect(check.error).toContain('Grok CLI');
  });

  it.skipIf(process.platform === 'win32')('accepts a supported binary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'grok-version-'));
    try {
      const check = checkGrokVersion(fakeGrok(dir, 'echo "grok 0.2.111 (abc) [stable]"'));
      expect(check).toEqual({ ok: true, version: '0.2.111' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('rejects an outdated Grok CLI', () => {
    const dir = mkdtempSync(join(tmpdir(), 'grok-version-'));
    try {
      const check = checkGrokVersion(fakeGrok(dir, 'echo "grok 0.1.9"'));
      expect(check.ok).toBe(false);
      expect(check.version).toBe('0.1.9');
      expect(check.error).toContain('older than the required 0.2.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
