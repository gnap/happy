import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deriveMachineSshIdentity } from './identity';
import { machineSshGitWrapperScript, shellSingleQuote, writeMachineSshGitFiles } from './gitWrapper';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe('machine SSH Git wrapper', () => {
    it('writes the fixed public key line and an executable GIT_SSH_COMMAND script', () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-ssh-git-'));
        dirs.push(dir);
        const identity = deriveMachineSshIdentity(new Uint8Array(32).fill(7), 'GeorgedeMac-mini.local');
        const files = writeMachineSshGitFiles({ happyHomeDir: dir, identity });
        expect(readFileSync(files.publicKeyPath, 'utf8')).toBe(`${identity.publicKeyLine}\n`);
        expect(statSync(files.publicKeyPath).mode & 0o777).toBe(0o644);
        expect(statSync(files.gitSshCommandPath).mode & 0o777).toBe(0o700);
        const script = readFileSync(files.gitSshCommandPath, 'utf8');
        expect(script).toContain('identity');
        expect(script).toContain(shellSingleQuote(files.publicKeyPath));
        expect(script).toContain('-o IdentitiesOnly=yes');
        expect(script).toContain('github.com');
        expect(script).toContain('bitbucket.org');
        expect(existsSync(files.gitSshCommandPath)).toBe(true);
    });

    it('quotes paths for the shell and for the wrapper command', () => {
        const path = "/Users/a b/.happy/ssh-agent.pub";
        expect(shellSingleQuote(path)).toBe("'/Users/a b/.happy/ssh-agent.pub'");
        expect(machineSshGitWrapperScript(path)).toContain("-i '/Users/a b/.happy/ssh-agent.pub'");
        expect(shellSingleQuote("a'b")).toBe("'a'\\''b'");
    });
});
