/**
 * Files that make Git use the daemon's machine SSH agent without touching the user's ~/.ssh.
 *
 * - `ssh-agent.pub`: the fixed OpenSSH public key line (fixed hostname comment), readable by tools
 *   that want to recognize the machine key (for example Python/Paramiko or ssh-keygen).
 * - `git-ssh.sh`: GIT_SSH_COMMAND wrapper that selects the machine key for GitHub/Bitbucket
 *   remotes and falls through to normal `ssh` for every other host.
 */
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MachineSshIdentity } from './identity';

export function shellSingleQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function machineSshGitWrapperScript(publicKeyPath: string): string {
    return `#!/bin/sh
# Happy machine SSH identity wrapper. Only GitHub/Bitbucket remotes get the machine key;
# every other host keeps the normal ssh configuration.
if [ -z "$SSH_AUTH_SOCK" ]; then
  exec ssh "$@"
fi
target=""
skip=""
for arg in "$@"; do
  if [ -n "$skip" ]; then
    skip=""
    continue
  fi
  case "$arg" in
    -p|-o|-l|-i|-F|-J|-b|-c|-E|-e|-I|-L|-m|-O|-Q|-R|-S|-W|-w) skip=1 ;;
    -*) ;;
    *) target="$arg"; break ;;
  esac
done
case "$target" in
  github.com|git@github.com|ssh.github.com|git@ssh.github.com|bitbucket.org|git@bitbucket.org)
    exec ssh -o IdentitiesOnly=yes -o "IdentityAgent=$SSH_AUTH_SOCK" -i ${shellSingleQuote(publicKeyPath)} "$@"
    ;;
  *)
    exec ssh "$@"
    ;;
esac
`;
}

export function writeMachineSshGitFiles(options: {
    happyHomeDir: string;
    identity: MachineSshIdentity;
}): { publicKeyPath: string; gitSshCommandPath: string } {
    const publicKeyPath = join(options.happyHomeDir, 'ssh-agent.pub');
    const gitSshCommandPath = join(options.happyHomeDir, 'ssh-agent-git-ssh.sh');
    writeFileSync(publicKeyPath, `${options.identity.publicKeyLine}\n`, { encoding: 'utf8', mode: 0o644 });
    chmodSync(publicKeyPath, 0o644);
    writeFileSync(gitSshCommandPath, machineSshGitWrapperScript(publicKeyPath), { encoding: 'utf8', mode: 0o700 });
    chmodSync(gitSshCommandPath, 0o700);
    return { publicKeyPath, gitSshCommandPath };
}
