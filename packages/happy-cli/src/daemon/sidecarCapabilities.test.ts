import { describe, expect, it } from 'vitest';
import { sidecarCapabilityProvider } from './sidecar';
import { GUI_CAPABILITY_ID, GUI_CAPABILITY_VERSION, guiProviderId } from './machineCapabilities';

const ready = (gui: boolean, keychain: 'unlocked' | 'locked' | 'unknown' = 'unlocked') => ({
    kind: 'ready' as const,
    capabilities: { gui, keychain },
    since: 1,
    lastPongAt: 2,
});

describe('sidecarCapabilityProvider', () => {
    it('registers the GUI provider while the sidecar is connected', () => {
        expect(sidecarCapabilityProvider(ready(true), 501)).toEqual({
            providerId: guiProviderId(501),
            providerKind: 'sidecar',
            scope: { uid: 501, domain: 'aqua' },
            capabilities: [{
                id: GUI_CAPABILITY_ID,
                version: GUI_CAPABILITY_VERSION,
                state: 'available',
                attributes: { keychain: 'unlocked' },
            }],
        });
    });

    it('keeps a connected sidecar with no GUI session registered as unavailable', () => {
        const provider = sidecarCapabilityProvider(ready(false, 'locked'), 501);
        expect(provider?.capabilities[0]).toMatchObject({
            id: GUI_CAPABILITY_ID,
            state: 'unavailable',
            attributes: { keychain: 'locked' },
            reason: { code: 'no_gui_session' },
        });
    });

    it('does not register a provider when no sidecar is connected', () => {
        expect(sidecarCapabilityProvider({ kind: 'absent' }, 501)).toBeNull();
        expect(sidecarCapabilityProvider({ kind: 'lost', since: 1, reason: 'socket closed' }, 501)).toBeNull();
    });
});

describe('SidecarHub capability provider wiring', () => {
    it('registers the gui provider on hello and removes it when the sidecar disconnects', async () => {
        const { mkdtempSync, existsSync } = await import('node:fs');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const { connect } = await import('node:net');
        const { SidecarHub } = await import('./sidecarHub');
        const { encodeSidecarFrame, SIDECAR_PROTOCOL_VERSION } = await import('./sidecar');
        const { CapabilityRegistry, guiProviderId } = await import('./machineCapabilities');
        const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
        const socketPath = join(mkdtempSync(join(tmpdir(), 'happy-sidecar-cap-')), 'sidecar.sock');
        const registry = new CapabilityRegistry();
        const hub = new SidecarHub({
            socketPath,
            expectedUid: uid,
            onSpawn: () => {},
            onSignal: () => {},
            onEvent: () => {},
            onCapabilityProvider: (provider) => {
                if (provider) registry.setProvider(provider);
                else registry.removeProvider(guiProviderId(uid));
            },
            log: () => {},
        });
        const waitFor = async (condition: () => boolean) => {
            const deadline = Date.now() + 3000;
            while (!condition()) {
                if (Date.now() > deadline) throw new Error('condition not reached');
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
        };
        hub.start();
        try {
            await waitFor(() => existsSync(socketPath));
            const socket = connect(socketPath);
            await new Promise<void>((resolve, reject) => {
                socket.once('connect', () => resolve());
                socket.once('error', reject);
            });
            socket.write(encodeSidecarFrame({
                t: 'hello',
                protocol: SIDECAR_PROTOCOL_VERSION,
                uid,
                capabilities: { gui: true, keychain: 'unlocked' },
            }));
            await waitFor(() => registry.isAvailable(GUI_CAPABILITY_ID));
            socket.destroy();
            await waitFor(() => !registry.isAvailable(GUI_CAPABILITY_ID));
        } finally {
            hub.stop();
        }
    });
});
