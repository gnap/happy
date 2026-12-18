import { connect } from 'node:net';
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import { afterEach, describe, expect, it } from 'vitest';
import {
    SSH_AGENTC_REQUEST_IDENTITIES,
    SSH_AGENTC_SIGN_REQUEST,
    SSH_AGENT_FAILURE,
    SSH_AGENT_IDENTITIES_ANSWER,
    SSH_AGENT_SIGN_RESPONSE,
    encodeAgentFrame,
    handleAgentMessage,
    startMachineSshAgent,
    writeMachineSshPublicKeyFile,
} from './agent';
import { deriveMachineSshIdentity } from './identity';

function str(value: string | Uint8Array): Buffer {
    const bytes = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length, 0);
    return Buffer.concat([length, bytes]);
}

function uint32(value: number): Buffer {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(value >>> 0, 0);
    return out;
}

function readString(buf: Buffer, offset: number): { value: Buffer; next: number } {
    const length = buf.readUInt32BE(offset);
    return { value: buf.subarray(offset + 4, offset + 4 + length), next: offset + 4 + length };
}

function signRequest(blob: Uint8Array, data: Uint8Array, flags = 0): Buffer {
    return Buffer.concat([Buffer.from([SSH_AGENTC_SIGN_REQUEST]), str(blob), str(data), uint32(flags)]);
}

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('machine SSH identity', () => {
    it('derives a stable OpenSSH ed25519 identity from the machine key', () => {
        const machineKey = new Uint8Array(32).fill(7);
        const a = deriveMachineSshIdentity(machineKey, 'GeorgedeMac-mini.local');
        const b = deriveMachineSshIdentity(machineKey, 'GeorgedeMac-mini.local');
        expect(a.publicKeyLine).toBe(b.publicKeyLine);
        expect(a.fingerprint).toBe(b.fingerprint);
        expect(a.publicKeyLine).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=* GeorgedeMac-mini\.local$/);
        expect(a.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);
        expect(Buffer.from(a.publicKeyLine.split(' ')[1], 'base64').equals(Buffer.from(a.publicKeyBlob))).toBe(true);
    });

    it('matches the cross-platform App test vector', () => {
        const identity = deriveMachineSshIdentity(
            Uint8Array.from({ length: 32 }, (_, i) => i),
            'GeorgedeMac-mini.local',
        );
        expect(identity.publicKeyLine).toBe(
            'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDIWgwG5Ee91E+hOwD1Ik5fmon4WStUJLoCjlVmfhxIG GeorgedeMac-mini.local',
        );
        expect(identity.fingerprint).toBe('SHA256:uckxBZJnASgSsbdnO0qvSqD/c0+R62v3FHqjTWhvl3A');
    });

    it('uses a different key for a different machine key', () => {
        const a = deriveMachineSshIdentity(new Uint8Array(32).fill(1), 'host');
        const b = deriveMachineSshIdentity(new Uint8Array(32).fill(2), 'host');
        expect(a.publicKeyLine).not.toBe(b.publicKeyLine);
    });
});

describe('SSH agent protocol', () => {
    const identity = deriveMachineSshIdentity(new Uint8Array(32).fill(7), 'GeorgedeMac-mini.local');

    it('answers REQUEST_IDENTITIES with the single machine key', () => {
        const reply = handleAgentMessage(identity, Buffer.from([SSH_AGENTC_REQUEST_IDENTITIES]));
        expect(reply[0]).toBe(SSH_AGENT_IDENTITIES_ANSWER);
        expect(reply.readUInt32BE(1)).toBe(1);
        const blob = readString(reply, 5);
        expect(Buffer.from(blob.value).equals(Buffer.from(identity.publicKeyBlob))).toBe(true);
        const comment = readString(reply, blob.next);
        expect(comment.value.toString('utf8')).toBe('GeorgedeMac-mini.local');
    });

    it('signs data and returns an ssh-ed25519 signature blob', () => {
        const data = Buffer.from('challenge payload');
        const reply = handleAgentMessage(identity, signRequest(identity.publicKeyBlob, data));
        expect(reply[0]).toBe(SSH_AGENT_SIGN_RESPONSE);
        const sigBlob = readString(reply, 1);
        const algorithm = readString(sigBlob.value, 0);
        expect(algorithm.value.toString('utf8')).toBe('ssh-ed25519');
        const sig = readString(sigBlob.value, algorithm.next);
        expect(sig.value.length).toBe(64);
        expect(nacl.sign.detached.verify(new Uint8Array(data), new Uint8Array(sig.value), identity.publicKey)).toBe(true);
    });

    it('refuses another key and unsupported messages', () => {
        const other = deriveMachineSshIdentity(new Uint8Array(32).fill(8), 'other');
        expect(handleAgentMessage(identity, signRequest(other.publicKeyBlob, Buffer.from('x')))[0]).toBe(SSH_AGENT_FAILURE);
        expect(handleAgentMessage(identity, Buffer.from([17]))[0]).toBe(SSH_AGENT_FAILURE);
        expect(handleAgentMessage(identity, Buffer.alloc(0))[0]).toBe(SSH_AGENT_FAILURE);
    });

    it('writes the fixed public key line for tooling', () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-ssh-pub-'));
        dirs.push(dir);
        const publicKeyPath = join(dir, 'ssh-agent.pub');
        writeMachineSshPublicKeyFile(publicKeyPath, identity);
        expect(readFileSync(publicKeyPath, 'utf8')).toBe(`${identity.publicKeyLine}\n`);
        expect(statSync(publicKeyPath).mode & 0o777).toBe(0o644);
    });

    it('serves the protocol on a user-only Unix socket and cleans it up', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-ssh-agent-'));
        dirs.push(dir);
        const socketPath = join(dir, 'ssh-agent.sock');
        const handle = await startMachineSshAgent({
            socketPath,
            machineKey: new Uint8Array(32).fill(7),
            hostname: 'GeorgedeMac-mini.local',
        });
        expect(statSync(socketPath).mode & 0o777).toBe(0o600);

        const exchange = (payload: Buffer): Promise<Buffer> => new Promise((resolve, reject) => {
            const socket = connect(socketPath);
            let buffer = Buffer.alloc(0);
            socket.on('error', reject);
            socket.on('connect', () => socket.write(encodeAgentFrame(payload)));
            socket.on('data', (chunk) => {
                buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
                if (buffer.length >= 4) {
                    const len = buffer.readUInt32BE(0);
                    if (buffer.length >= 4 + len) {
                        socket.end();
                        resolve(buffer.subarray(4, 4 + len));
                    }
                }
            });
        });

        const identities = await exchange(Buffer.from([SSH_AGENTC_REQUEST_IDENTITIES]));
        expect(identities[0]).toBe(SSH_AGENT_IDENTITIES_ANSWER);
        const signed = await exchange(signRequest(identity.publicKeyBlob, Buffer.from('socket challenge')));
        expect(signed[0]).toBe(SSH_AGENT_SIGN_RESPONSE);

        await handle.close();
        expect(existsSync(socketPath)).toBe(false);
    });
});
