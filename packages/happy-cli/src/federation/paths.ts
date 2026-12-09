/**
 * Where federation keeps its very small amount of local state.
 *
 * Deliberately beside the bridge rather than inside it: the bridge survives daemon restarts, while
 * trust and the bridge's loopback address are owned by the daemon. Keeping them in their own
 * directory makes an unlink a file deletion rather than a bridge migration.
 */

import { join } from 'node:path';
import { configuration } from '@/configuration';

export function federationDir(): string {
    return join(configuration.happyHomeDir, 'federation');
}

/** Links this daemon has accepted, keyed by the peer daemon's relay tag. No secrets are stored. */
export function trustFile(): string {
    return join(federationDir(), 'trust.json');
}

/**
 * Where the bridge finds the daemon's federation API and the token it presents there.
 *
 * The bridge is a separate process and outlives the daemon, so it reads this file on demand rather
 * than receiving it at start. A daemon restart rewrites both values; a bridge that sees a 401
 * re-reads the file.
 */
export function bridgeRpcFile(): string {
    return join(federationDir(), 'bridge.json');
}
