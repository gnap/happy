/**
 * Derives dataKey CLI credentials for the isolated dev-loop account.
 *
 * The dev-loop account is created through `/v1/auth` from a 32-byte account seed. The web App
 * keeps using that seed (`auth_credentials = {token, secret}`), while the daemon needs the dataKey
 * credential shape (`access.key` with the account content box public key, account signing public
 * key, and a machine key) so it can serve LAN/Agent API traffic. Everything here is derived from
 * `.dev-loop/account.json`; no production account or `~/.happy` credential is read.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const nacl = createRequire(import.meta.url)('tweetnacl');

function hmacSha512(key, data) {
    return createHmac('sha512', key).update(data).digest();
}

/** Same HMAC-SHA512 tree derivation as `sources/encryption/deriveKey.ts`. */
function deriveKey(master, usage, pathSegments) {
    let digest = hmacSha512(Buffer.from(`${usage} Master Seed`), master);
    let state = { key: digest.subarray(0, 32), chainCode: digest.subarray(32) };
    for (const index of pathSegments) {
        const data = Buffer.concat([Buffer.from([0]), Buffer.from(index)]);
        digest = hmacSha512(state.chainCode, data);
        state = { key: digest.subarray(0, 32), chainCode: digest.subarray(32) };
    }
    return state.key;
}

/** The box keypair `crypto_box_seed_keypair(seed)` produces in libsodium. */
function boxPublicKeyFromSeed(seed) {
    const secret = createHash('sha512').update(seed).digest().subarray(0, 32);
    return Buffer.from(nacl.box.keyPair.fromSecretKey(new Uint8Array(secret)).publicKey);
}

function existingMachineKey(accessKeyPath) {
    try {
        const parsed = JSON.parse(fs.readFileSync(accessKeyPath, 'utf8'));
        if (typeof parsed?.encryption?.machineKey !== 'string') return null;
        const bytes = Buffer.from(parsed.encryption.machineKey, 'base64');
        return bytes.length === 32 ? bytes : null;
    } catch {
        return null;
    }
}

export function dataKeyCredentialsForAccount(account, machineKey) {
    if (typeof account?.token !== 'string' || account.token.length === 0) {
        throw new Error('dev-loop account is missing its server token');
    }
    if (typeof account?.secret !== 'string' || account.secret.length === 0) {
        throw new Error('dev-loop account is missing its account seed');
    }
    const master = Buffer.from(account.secret, 'base64url');
    if (master.length !== 32) {
        throw new Error(`dev-loop account seed must be 32 bytes, got ${master.length}`);
    }
    const contentSeed = deriveKey(master, 'Happy EnCoder', ['content']);
    const contentBoxPublicKey = boxPublicKeyFromSeed(contentSeed);
    const accountSignKeyPair = nacl.sign.keyPair.fromSeed(new Uint8Array(master));
    return {
        encryption: {
            publicKey: contentBoxPublicKey.toString('base64'),
            machineKey: machineKey.toString('base64'),
            signPublicKey: Buffer.from(accountSignKeyPair.publicKey).toString('base64'),
        },
        token: account.token,
    };
}

/**
 * Writes `.dev-loop/cli-data/access.key` for the isolated daemon, keeping an existing machine key
 * so a machine id already registered on the isolated server does not rotate its identity.
 */
export function ensureDataKeyCliHome({ accountFile, cliHome }) {
    const account = JSON.parse(fs.readFileSync(accountFile, 'utf8'));
    const accessKeyPath = path.join(cliHome, 'access.key');
    const machineKey = existingMachineKey(accessKeyPath) ?? randomBytes(32);
    const credentials = dataKeyCredentialsForAccount(account, machineKey);
    fs.mkdirSync(cliHome, { recursive: true, mode: 0o700 });
    const tempPath = `${accessKeyPath}.tmp-${process.pid}`;
    fs.writeFileSync(tempPath, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tempPath, accessKeyPath);
    try {
        fs.chmodSync(accessKeyPath, 0o600);
    } catch {
        // best effort
    }
    return { accessKeyPath };
}
