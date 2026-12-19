import chalk from 'chalk';
import { readServicesState, startServicesDetached, stopServices, waitForServicesState } from './control';
import { installServices, uninstallServices } from './install';

export async function handleServicesCommand(argv: string[]): Promise<void> {
    const subcommand = argv[0] ?? 'help';

    if (subcommand === 'serve') {
        const { runHappyServices } = await import('./start');
        await runHappyServices();
        process.exit(0);
    }

    if (subcommand === 'status') {
        const state = readServicesState();
        if (!state) {
            console.log('Local services are not running');
            process.exit(1);
        }
        const uptime = Math.max(0, Math.round((Date.now() - state.startedAt) / 1000));
        console.log(`Local services running (pid ${state.pid}, version ${state.version}, up ${uptime}s)`);
        console.log(`  bridge: port ${state.modules.bridge.port} (protocol ${state.modules.bridge.protocol})`);
        console.log(`  memory: ${state.modules.memory.socketPath}`);
        return;
    }

    if (subcommand === 'start') {
        const existing = readServicesState();
        if (existing) {
            console.log(`Local services already running (pid ${existing.pid})`);
            return;
        }
        startServicesDetached();
        const state = await waitForServicesState();
        if (!state) {
            console.error('Failed to start local services');
            process.exit(1);
        }
        console.log(`Local services started (pid ${state.pid})`);
        return;
    }

    if (subcommand === 'stop') {
        const result = await stopServices();
        if (!result.stopped) {
            console.error(result.error ?? 'Failed to stop local services');
            process.exit(1);
        }
        console.log('Local services stopped');
        return;
    }

    if (subcommand === 'install') {
        await installServices();
        return;
    }

    if (subcommand === 'uninstall') {
        await uninstallServices();
        return;
    }

    if (subcommand === 'restart') {
        const existing = readServicesState();
        if (existing) {
            const stopped = await stopServices();
            if (!stopped.stopped) {
                console.error(stopped.error ?? 'Failed to stop local services');
                process.exit(1);
            }
        }
        startServicesDetached();
        const state = await waitForServicesState();
        if (!state) {
            console.error('Failed to start local services');
            process.exit(1);
        }
        console.log(`Local services restarted (pid ${state.pid})`);
        return;
    }

    console.log(`
${chalk.bold('happy services')} - local bridge + memory service

${chalk.bold('Usage:')}
  happy services status      Show local services status
  happy services start       Start local services (detached)
  happy services stop        Stop local services
  happy services restart     Restart local services
  happy services serve       Run the services process in the foreground
  happy services install     Install the OS service unit (macOS LaunchDaemon / systemd user)
  happy services uninstall   Remove the OS service unit
`);
}
