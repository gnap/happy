import { join } from 'node:path';
import { configuration } from '@/configuration';

/** Runtime directory for the local memory service (state, pending spool, logs). */
export function memoryServiceDir(): string {
    return join(configuration.happyHomeDir, 'memory');
}

/** Unix socket the memory service listens on (0600). */
export function memorySocketPath(): string {
    return join(configuration.happyHomeDir, 'memory.sock');
}

/** Durable spool of journal entries waiting to be committed to Git. */
export function memoryPendingFile(): string {
    return join(memoryServiceDir(), 'pending.jsonl');
}

export function memoryStateFile(): string {
    return join(memoryServiceDir(), 'state.json');
}

export function memoryLockFile(): string {
    return join(memoryServiceDir(), 'memory.lock');
}
