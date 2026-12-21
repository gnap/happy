/**
 * Minimal local OpenSSH agent exposing the machine's derived Ed25519 key.
 *
 * Supports the two messages git/ssh need: list identities and sign a challenge. Everything else
 * is refused rather than silently accepted. The socket is user-only (0600) under Happy's home
 * directory; no private key file is written to ~/.ssh.
 */
import { createServer, type Server, type Socket } from 'node:net';
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import nacl from 'tweetnacl';
import { deriveMachineSshIdentity, type MachineSshIdentity } from './identity';

export const SSH_AGENT_FAILURE = 5;
export const SSH_AGENTC_REQUEST_IDENTITIES = 11;
export const SSH_AGENT_IDENTITIES_ANSWER = 12;
export const SSH_AGENTC_SIGN_REQUEST = 13;
export const SSH_AGENT_SIGN_RESPONSE = 14;

const MAX_AGENT_FRAME_BYTES = 256 * 1024;

export type MachineSshAgentHandle = {
    readonly socketPath: string;
    readonly identity: MachineSshIdentity;
    close: () => Promise<void>;
};

function sshStringBytes(value: string | Uint8Array): Uint8Array {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    const out = new Uint8Array(4 + bytes.length);
    new DataView(out.buffer).setUint32(0, bytes.length, false);
    out.set(bytes, 4);
    return out;
}

function uint32(value: number): Uint8Array {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, value >>> 0, false);
    return out;
}

function concat(parts: Uint8Array[]): Buffer {
    return Buffer.concat(parts.map((part) => Buffer.from(part)));
}

function readUint32(input: Uint8Array, offset: number): number | null {
    if (offset + 4 > input.length) return null;
    return new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(offset, false);
}

function readSshString(input: Uint8Array, offset: number): { value: Uint8Array; next: number } | null {
    const length = readUint32(input, offset);
    if (length === null || offset + 4 + length > input.length) return null;
    return {
        value: input.subarray(offset + 4, offset + 4 + length),
        next: offset + 4 + length,
    };
}

function failure(): Buffer {
    return Buffer.from([SSH_AGENT_FAILURE]);
}

/** One complete agent request payload (starting with the message type byte) -> reply payload. */
export function handleAgentMessage(identity: MachineSshIdentity, request: Uint8Array): Buffer {
    if (request.length < 1) return failure();
    const type = request[0];
    if (type === SSH_AGENTC_REQUEST_IDENTITIES) {
        return concat([
            Uint8Array.of(SSH_AGENT_IDENTITIES_ANSWER),
            uint32(1),
            sshStringBytes(identity.publicKeyBlob),
            sshStringBytes(identity.hostname),
        ]);
    }
    if (type === SSH_AGENTC_SIGN_REQUEST) {
        const key = readSshString(request, 1);
        if (!key) return failure();
        const data = readSshString(request, key.next);
        if (!data) return failure();
        const flags = readUint32(request, data.next);
        if (flags === null) return failure();
        if (!Buffer.from(key.value).equals(Buffer.from(identity.publicKeyBlob))) return failure();
        // Ed25519 ignores the RSA SHA-2 flags; a zero flag is what OpenSSH sends for this type.
        const signature = nacl.sign.detached(new Uint8Array(data.value), identity.secretKey);
        const signatureBlob = concat([
            sshStringBytes('ssh-ed25519'),
            sshStringBytes(signature),
        ]);
        return concat([
            Uint8Array.of(SSH_AGENT_SIGN_RESPONSE),
            sshStringBytes(signatureBlob),
        ]);
    }
    return failure();
}

/** Write the fixed OpenSSH public key line (fixed hostname comment) for tooling to read. */
export function writeMachineSshPublicKeyFile(publicKeyPath: string, identity: MachineSshIdentity): void {
    writeFileSync(publicKeyPath, `${identity.publicKeyLine}\n`, { encoding: 'utf8', mode: 0o644 });
    chmodSync(publicKeyPath, 0o644);
}

export function encodeAgentFrame(payload: Uint8Array): Buffer {
    return concat([uint32(payload.length), payload]);
}

export async function startMachineSshAgent(options: {
    socketPath: string;
    machineKey: Uint8Array;
    hostname?: string;
}): Promise<MachineSshAgentHandle> {
    const identity = deriveMachineSshIdentity(options.machineKey, options.hostname);
    mkdirSync(dirname(options.socketPath), { recursive: true, mode: 0o700 });
    if (existsSync(options.socketPath)) {
        const stat = lstatSync(options.socketPath);
        if (!stat.isSocket()) {
            throw new Error(`Refusing to replace non-socket path: ${options.socketPath}`);
        }
        unlinkSync(options.socketPath);
    }

    const clients = new Set<Socket>();
    const server: Server = createServer((socket) => {
        clients.add(socket);
        socket.on('close', () => clients.delete(socket));
        let buffer: Buffer = Buffer.alloc(0);
        socket.on('error', () => { /* a client disappearing is normal */ });
        socket.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
            while (buffer.length >= 4) {
                const length = buffer.readUInt32BE(0);
                if (length === 0 || length > MAX_AGENT_FRAME_BYTES) {
                    socket.destroy();
                    return;
                }
                if (buffer.length < 4 + length) return;
                const payload = buffer.subarray(4, 4 + length);
                buffer = buffer.subarray(4 + length);
                let reply: Buffer;
                try {
                    reply = handleAgentMessage(identity, payload);
                } catch {
                    reply = failure();
                }
                if (!socket.destroyed) socket.write(encodeAgentFrame(reply));
            }
        });
    });

    await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
            server.removeListener('listening', onListening);
            reject(error);
        };
        const onListening = () => {
            server.removeListener('error', onError);
            resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(options.socketPath);
    });
    chmodSync(options.socketPath, 0o600);

    let closed = false;
    return {
        socketPath: options.socketPath,
        identity,
        close: async () => {
            if (closed) return;
            closed = true;
            for (const socket of clients) socket.destroy();
            clients.clear();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            try {
                if (existsSync(options.socketPath)) unlinkSync(options.socketPath);
            } catch { /* best effort */ }
        },
    };
}
