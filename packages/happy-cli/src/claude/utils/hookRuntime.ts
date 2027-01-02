/**
 * Which binary runs the hook.
 *
 * An explicit `--js-runtime` wins. Otherwise use the runtime already running Happy: Claude Code
 * spawns this as a plain command with the session's PATH, and a host that runs Happy under bun
 * (the Linux daemons) may have no `node` at all — every Stop and SessionStart hook then exited 127
 * and the session silently lost its cron reconciliation and session tracking.
 */
export function hookRuntime(
    jsRuntime?: 'node' | 'bun',
    underBun: boolean = typeof (process.versions as { bun?: string }).bun === 'string',
): 'node' | 'bun' {
    return jsRuntime ?? (underBun ? 'bun' : 'node');
}

/**
 * The command name or absolute path that runs the hook.
 *
 * The running runtime's own executable is absolute so the hook no longer depends on the PATH
 * Claude Code happens to hand the shell: a launchd-started macOS daemon has only
 * `/usr/bin:/bin:/usr/sbin:/sbin`, where a bare `bun` exits 127 and turns every Stop hook into
 * `stop_hook_prevented`. An explicitly requested *other* runtime still has to be resolved by
 * the shell's PATH, because this process is not that runtime.
 */
export function hookRuntimeCommand(
    jsRuntime?: 'node' | 'bun',
    options?: { underBun?: boolean; execPath?: string },
): string {
    const underBun = options?.underBun ?? typeof (process.versions as { bun?: string }).bun === 'string';
    const runtime = hookRuntime(jsRuntime, underBun);
    const runningWith = underBun ? 'bun' : 'node';
    const execPath = options?.execPath ?? process.execPath;
    return runtime === runningWith && execPath ? execPath : runtime;
}
