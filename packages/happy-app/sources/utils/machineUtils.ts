import type { MachinePresence } from '@/sync/machinePresence';

/**
 * Whether anything is reaching this machine right now, from what the channels say.
 *
 * This is the online question: a machine this device is reading over the LAN is online even when
 * the server has not heard from it. Spawn asks the same question — it tries the daemon channels
 * first and falls back to the server — so the server's own connection is never the gate.
 */
export function machineIsReachable(presence: MachinePresence): boolean {
    return presence !== 'offline';
}
