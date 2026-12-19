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
