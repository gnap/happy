import chalk from 'chalk';
import { readServicesState, restartServices, servicesNeedsRoot, startServices, stopServices } from './control';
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
            if (argv.includes('--json')) {
                console.log(JSON.stringify({ running: false }, null, 2));
                process.exit(1);
            }
            console.log('Local services are not running');
            process.exit(1);
        }
        if (argv.includes('--json')) {
            console.log(JSON.stringify({ running: true, state }, null, 2));
            return;
        }
        const uptime = Math.max(0, Math.round((Date.now() - state.startedAt) / 1000));
        console.log(`Local services running (pid ${state.pid}, version ${state.version}, up ${uptime}s)`);
        console.log(`  bridge: ${state.modules.bridge ? `port ${state.modules.bridge.port} (protocol ${state.modules.bridge.protocol})` : 'not running'}`);
        console.log(`  memory: ${state.modules.memory?.socketPath ?? 'not running'}`);
        if (state.modules.proxy) {
            console.log(`  proxy: 127.0.0.1:${state.modules.proxy.port}`
                + (state.modules.proxy.namedRoutes.length > 0 ? ` (routes: ${state.modules.proxy.namedRoutes.join(', ')})` : ''));
        }
        if (state.modules.sshAgent) {
            console.log(`  ssh-agent: ${state.modules.sshAgent.socketPath} (${state.modules.sshAgent.fingerprint})`);
        }
        if (state.modules.cliProxy) {
            const cliProxy = state.modules.cliProxy;
            console.log(`  cli-proxy: ${cliProxy.state}${cliProxy.enabled ? '' : ' (disabled)'}`
                + ` ${cliProxy.baseUrl}`
                + `${cliProxy.pid ? ` pid ${cliProxy.pid}` : ''}`
                + ` (${cliProxy.apiKeyCount} key${cliProxy.apiKeyCount === 1 ? '' : 's'})`
                + `${cliProxy.lastError ? ` — ${cliProxy.lastError}` : ''}`);
        }
        for (const [name, error] of Object.entries(state.moduleErrors ?? {})) {
            if (error) console.log(`  ${chalk.red(name)}: ${error}`);
        }
        return;
    }

    if (subcommand === 'start') {
        const existing = readServicesState();
        if (existing) {
            console.log(`Local services already running (pid ${existing.pid})`);
            return;
        }
        if (servicesNeedsRoot()) {
            console.error('Local services is installed as a system LaunchDaemon; run with sudo (e.g. `sudo happy services start`)');
            process.exit(1);
        }
        const state = await startServices();
        if (!state) {
            console.error('Failed to start local services');
            process.exit(1);
        }
        console.log(`Local services started (pid ${state.pid})`);
        return;
    }

    if (subcommand === 'stop') {
        if (servicesNeedsRoot()) {
            console.error('Local services is installed as a system LaunchDaemon; run with sudo (e.g. `sudo happy services stop`)');
            process.exit(1);
        }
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
        if (servicesNeedsRoot()) {
            console.error('Local services is installed as a system LaunchDaemon; run with sudo (e.g. `sudo happy services restart`)');
            process.exit(1);
        }
        const result = await restartServices();
        if (!result.state) {
            console.error(result.error ?? 'Failed to restart local services');
            process.exit(1);
        }
        console.log(`Local services restarted (pid ${result.state.pid})`);
        return;
    }

    console.log(`
${chalk.bold('happy services')} - independent local services (bridge, memory, proxy, ssh-agent, CLI proxy)

${chalk.bold('Usage:')}
  happy services status [--json]  Show local services status
  happy services start       Start local services (detached)
  happy services stop        Stop local services
  happy services restart     Restart local services
  happy services serve       Run the services process in the foreground
  happy services install     Install the OS service unit (macOS LaunchDaemon / systemd user)
  happy services uninstall   Remove the OS service unit
`);
}
