/**
 * Where the bridge keeps its own state.
 *
 * Everything lives under `$HAPPY_HOME_DIR/bridge` so the bridge can be replaced, restarted or
 * removed without touching the daemon's files, and so a test can point a store at a scratch
 * directory by passing explicit paths.
 */

import { join } from 'node:path';
import { configuration } from '@/configuration';

export function bridgeDir(): string {
    return join(configuration.happyHomeDir, 'bridge');
}

/** Liveness and address of the running bridge; removed on a clean shutdown. */
export function bridgeStateFile(): string {
    return join(bridgeDir(), 'state.json');
}

/** Exclusive lock held by the bridge process, holding its pid. */
export function bridgeLockFile(): string {
    return join(bridgeDir(), 'bridge.lock');
}

/** Control socket, 0600. The CLI talks to the bridge here. */
export function bridgeSocketPath(): string {
    return join(bridgeDir(), 'bridge.sock');
}

export function bridgeMessagesFile(): string {
    return join(bridgeDir(), 'messages.jsonl');
}
