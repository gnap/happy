import { join } from 'node:path';
import { configuration } from '@/configuration';

export function servicesDir(): string {
    return join(configuration.happyHomeDir, 'services');
}

export function servicesStateFile(): string {
    return join(servicesDir(), 'state.json');
}

export function servicesLockFile(): string {
    return join(servicesDir(), 'services.lock');
}

/** Control socket for daemon -> services proxy-route updates (0600). */
export function servicesControlSocketPath(): string {
    return join(servicesDir(), 'services.sock');
}

/** Persisted local HTTP proxy port so restarts keep session proxy URLs working. */
export function serviceProxyPortFile(): string {
    return join(servicesDir(), 'proxy.port');
}
