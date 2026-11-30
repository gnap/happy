import { describe, expect, it } from 'vitest';
import { RpcHandlerManager } from './RpcHandlerManager';
import { decodeBase64, decrypt, encodeBase64, encrypt, getRandomBytes } from '@/api/encryption';

function manager(scopePrefix: string) {
    const encryptionKey = getRandomBytes(32);
    return {
        encryptionKey,
        manager: new RpcHandlerManager({
            scopePrefix,
            encryptionKey,
            encryptionVariant: 'dataKey',
            logger: () => {},
        }),
    };
}

async function call<T>(
    target: RpcHandlerManager,
    encryptionKey: Uint8Array,
    method: string,
    params: unknown,
): Promise<T> {
    const answer = await target.handleRequest({
        method,
        params: encodeBase64(encrypt(encryptionKey, 'dataKey', params)),
    });
    return decrypt(encryptionKey, 'dataKey', decodeBase64(answer as string)) as T;
}

describe('RpcHandlerManager.adoptHandlersFrom', () => {
    it('moves the source handlers under the target prefix', async () => {
        // The local-first process registers these on its uid-scoped manager; after the server
        // names it, the same methods must answer under the server id.
        const { manager: source } = manager('uid-123');
        source.registerHandler('abort', () => 'aborted');
        source.registerHandler('permission', (request: unknown) => ({ allowed: true, request }));

        const { manager: target, encryptionKey: targetKey } = manager('server-456');
        expect(target.adoptHandlersFrom(source)).toBe(2);

        expect(target.hasHandler('abort')).toBe(true);
        expect(target.hasHandler('permission')).toBe(true);
        await expect(call(target, targetKey, 'server-456:abort', {})).resolves.toBe('aborted');
        await expect(call(target, targetKey, 'server-456:permission', { id: 1 }))
            .resolves.toEqual({ allowed: true, request: { id: 1 } });
    });

    it('keeps handlers the target already owns', async () => {
        // The real client brings its own identity and common handlers. Adoption must not
        // replace the server id with the uid the stub was bound to.
        const { manager: source } = manager('uid-123');
        source.registerHandler('getSessionId', () => ({ sessionId: 'uid-123' }));
        source.registerHandler('switch', () => 'switched');

        const { manager: target, encryptionKey } = manager('server-456');
        target.registerHandler('getSessionId', () => ({ sessionId: 'server-456' }));

        expect(target.adoptHandlersFrom(source)).toBe(1);
        await expect(call(target, encryptionKey, 'server-456:getSessionId', {}))
            .resolves.toEqual({ sessionId: 'server-456' });
        await expect(call(target, encryptionKey, 'server-456:switch', {}))
            .resolves.toBe('switched');
    });

    it('is idempotent', () => {
        const { manager: source } = manager('uid-123');
        source.registerHandler('abort', () => 'aborted');
        const { manager: target } = manager('server-456');
        expect(target.adoptHandlersFrom(source)).toBe(1);
        expect(target.adoptHandlersFrom(source)).toBe(0);
        expect(target.getHandlerCount()).toBe(1);
    });
});
