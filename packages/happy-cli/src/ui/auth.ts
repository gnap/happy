import { decodeBase64, encodeBase64, encodeBase64Url } from "@/api/encryption";
import { configuration, serverHttpsAgent } from "@/configuration";
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import tweetnacl from 'tweetnacl';
import axios from 'axios';
import { displayQRCode } from "./qrcode";
import { delay } from "@/utils/time";
import { writeCredentialsLegacy, readCredentials, updateSettings, Credentials, writeCredentialsDataKey } from "@/persistence";
import { generateWebAuthUrl } from "@/api/webAuth";
import { openBrowser } from "@/utils/browser";
import { AuthSelector, AuthMethod } from "./ink/AuthSelector";
import { render } from 'ink';
import React from 'react';
import { randomUUID } from 'node:crypto';
import chalk from 'chalk';
import { logger } from './logger';

export async function doAuth(): Promise<Credentials | null> {
    console.clear();

    // Show authentication method selector
    const authMethod = await selectAuthenticationMethod();
    if (!authMethod) {
        console.log('\nAuthentication cancelled.\n');
        process.exit(0);
    }

    // Generating ephemeral key
    const secret = new Uint8Array(randomBytes(32));
    const keypair = tweetnacl.box.keyPair.fromSecretKey(secret);

    // Create a new authentication request
    try {
        if (process.env.DEBUG) {
            console.log(`[AUTH DEBUG] Sending auth request to: ${configuration.serverUrl}/v1/auth/request`);
            console.log(`[AUTH DEBUG] Public key: ${encodeBase64(keypair.publicKey).substring(0, 20)}...`);
        }
        await axios.post(
            `${configuration.serverUrl}/v1/auth/request`,
            {
                publicKey: encodeBase64(keypair.publicKey),
                supportsV2: true
            },
            {
                timeout: 30_000,
        // A real bound, unlike `timeout`: it also covers DNS and connection setup.
        signal: AbortSignal.timeout(30_000),
                httpsAgent: serverHttpsAgent,
            }
        );
        if (process.env.DEBUG) {
            console.log(`[AUTH DEBUG] Auth request sent successfully`);
        }
    } catch (error: unknown) {
        const err = error as { code?: string; message?: string; response?: { status?: number; data?: unknown } };
        const detail = err.code
            ? ` (${err.code}${err.message ? ': ' + err.message : ''})`
            : err.response
              ? ` (HTTP ${err.response.status})`
              : err.message
                ? ` (${err.message})`
                : '';
        logger.debug(`[AUTH] Failed to create auth request to ${configuration.serverUrl}/v1/auth/request${detail}`, err);
        if (process.env.DEBUG) {
            console.log(`[AUTH DEBUG] Failed to send auth request:`, error);
        }
        if (err.code === 'ETIMEDOUT' || err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND') {
            console.log(`Failed to reach server (${err.code}). Check network or HAPPY_SERVER_URL.`);
        } else {
            console.log('Failed to create authentication request, please try again later.');
        }
        return null;
    }

    // Handle authentication based on selected method
    if (authMethod === 'mobile') {
        return await doMobileAuth(keypair);
    } else {
        return await doWebAuth(keypair);
    }
}

/**
 * Display authentication method selector and return user choice
 */
function selectAuthenticationMethod(): Promise<AuthMethod | null> {
    return new Promise((resolve) => {
        let hasResolved = false;

        const onSelect = (method: AuthMethod) => {
            if (!hasResolved) {
                hasResolved = true;
                app.unmount();
                resolve(method);
            }
        };

        const onCancel = () => {
            if (!hasResolved) {
                hasResolved = true;
                app.unmount();
                resolve(null);
            }
        };

        const app = render(React.createElement(AuthSelector, { onSelect, onCancel }), {
            exitOnCtrlC: false,
            patchConsole: false
        });
    });
}

/**
 * Handle mobile authentication flow
 */
async function doMobileAuth(keypair: tweetnacl.BoxKeyPair): Promise<Credentials | null> {
    console.clear();
    console.log('\nMobile Authentication\n');
    console.log('Scan this QR code with your Happy mobile app:\n');

    const authUrl = 'happy://terminal?' + encodeBase64Url(keypair.publicKey);
    displayQRCode(authUrl);

    console.log('\nOr manually enter this URL:');
    console.log(authUrl);
    console.log('');

    return await waitForAuthentication(keypair);
}

/**
 * Handle web authentication flow
 */
async function doWebAuth(keypair: tweetnacl.BoxKeyPair): Promise<Credentials | null> {
    console.clear();
    console.log('\nWeb Authentication\n');

    const webUrl = generateWebAuthUrl(keypair.publicKey);
    console.log('Opening your browser...');

    const browserOpened = await openBrowser(webUrl);

    if (browserOpened) {
        console.log('✓ Browser opened\n');
        console.log('Complete authentication in your browser window.');
    } else {
        console.log('Could not open browser automatically.');
    }

    // I changed this to always show the URL because we got a report from
    // someone running happy inside a devcontainer that they saw the
    // "Complete authentication in your browser window." but nothing opened.
    // https://github.com/slopus/happy/issues/19
    console.log('\nIf the browser did not open, please copy and paste this URL:');
    console.log(webUrl);
    console.log('');

    return await waitForAuthentication(keypair);
}

/**
 * Poll auth status using native https with serverHttpsAgent (IPv4) to avoid axios timeout issues.
 */
function checkAuthStatusWithHttps(url: string, body: string): Promise<{ state?: string; token?: string; response?: string }> {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const isHttp = u.protocol === 'http:';
        // `HAPPY_SERVER_URL=http://localhost:3005` is the documented local-dev setup, but this
        // poll used `https.request` unconditionally and died with ERR_SSL_WRONG_VERSION_NUMBER.
        const options: http.RequestOptions = {
            hostname: u.hostname,
            port: u.port || (isHttp ? 80 : 443),
            path: u.pathname,
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
            ...(isHttp ? {} : { agent: serverHttpsAgent }),
        };
        const req = (isHttp ? http.request : https.request)(
            options,
            (res: http.IncomingMessage) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    try {
                        resolve(JSON.parse(data || '{}'));
                    } catch {
                        reject(new Error('Invalid JSON'));
                    }
                });
            }
        );
        req.on('error', reject);
        req.setTimeout(30_000, () => { req.destroy(); reject(new Error('ETIMEDOUT')); });
        req.write(body);
        req.end();
    });
}

/**
 * Wait for authentication to complete and return credentials
 */
async function waitForAuthentication(keypair: tweetnacl.BoxKeyPair): Promise<Credentials | null> {
    process.stdout.write('Waiting for authentication');
    let dots = 0;
    let cancelled = false;

    // Handle Ctrl-C during waiting
    const handleInterrupt = () => {
        cancelled = true;
        console.log('\n\nAuthentication cancelled.');
        process.exit(0);
    };

    process.on('SIGINT', handleInterrupt);

    const authRequestUrl = `${configuration.serverUrl}/v1/auth/request`;
    const authRequestBody = JSON.stringify({
        publicKey: encodeBase64(keypair.publicKey),
        supportsV2: true
    });

    const retryableErrors = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED']);
    const maxRetries = 8;
    let consecutiveErrors = 0;

    try {
        while (!cancelled) {
            try {
                const data = await checkAuthStatusWithHttps(authRequestUrl, authRequestBody);
                consecutiveErrors = 0; // reset on success
                if (data.state === 'authorized' && data.token && data.response) {
                    let token = data.token as string;
                    let r = decodeBase64(data.response);
                    let decrypted = decryptWithEphemeralKey(r, keypair.secretKey);
                    if (decrypted) {
                        if (decrypted.length === 32) {
                            const credentials = {
                                secret: decrypted,
                                token: token
                            }
                            await writeCredentialsLegacy(credentials);
                            console.log('\n\n✓ Authentication successful\n');
                            return {
                                encryption: {
                                    type: 'legacy',
                                    secret: decrypted
                                },
                                token: token
                            };
                        } else {
                            if (decrypted[0] === 0) {
                                // The App appends its account signing public key after the box
                                // key (`[0, box(32), sign(32)]`). Older Apps send only the box
                                // key; older CLIs read the first 32 bytes and ignore the rest, so
                                // the extra field is backward compatible in both directions.
                                const signPublicKey = decrypted.length >= 65 ? decrypted.slice(33, 65) : undefined;
                                const credentials = {
                                    publicKey: decrypted.slice(1, 33),
                                    machineKey: randomBytes(32),
                                    ...(signPublicKey ? { signPublicKey } : {}),
                                    token: token
                                }
                                await writeCredentialsDataKey(credentials);
                                console.log('\n\n✓ Authentication successful\n');
                                return {
                                    encryption: {
                                        type: 'dataKey',
                                        publicKey: credentials.publicKey,
                                        machineKey: credentials.machineKey,
                                        ...(credentials.signPublicKey ? { signPublicKey: credentials.signPublicKey } : {})
                                    },
                                    token: token
                                };
                            } else {
                                console.log('\n\nFailed to decrypt response. Please try again.');
                                return null;
                            }
                        }
                    } else {
                        console.log('\n\nFailed to decrypt response. Please try again.');
                        return null;
                    }
                }
            } catch (error: unknown) {
                const err = error as { code?: string; message?: string };
                const code = err?.code ?? (err?.message === 'ETIMEDOUT' ? 'ETIMEDOUT' : undefined);
                logger.debug('[AUTH] Poll error:', code ?? err?.message ?? error);
                if (code && retryableErrors.has(code) && consecutiveErrors < maxRetries) {
                    consecutiveErrors++;
                    logger.debug(`[AUTH] Retrying after ${code} (${consecutiveErrors}/${maxRetries})`);
                } else {
                    console.log('\n\nFailed to check authentication status. Please try again.');
                    console.log(chalk.gray('  Error: ' + (code ?? err?.message ?? String(error))));
                    return null;
                }
            }

            // Animate waiting dots
            process.stdout.write('\rWaiting for authentication' + '.'.repeat((dots % 3) + 1) + '   ');
            dots++;

            await delay(1000);
        }
    } finally {
        process.off('SIGINT', handleInterrupt);
    }

    return null;
}

export function decryptWithEphemeralKey(encryptedBundle: Uint8Array, recipientSecretKey: Uint8Array): Uint8Array | null {
    // Extract components from bundle: ephemeral public key (32 bytes) + nonce (24 bytes) + encrypted data
    const ephemeralPublicKey = encryptedBundle.slice(0, 32);
    const nonce = encryptedBundle.slice(32, 32 + tweetnacl.box.nonceLength);
    const encrypted = encryptedBundle.slice(32 + tweetnacl.box.nonceLength);

    const decrypted = tweetnacl.box.open(encrypted, nonce, ephemeralPublicKey, recipientSecretKey);
    if (!decrypted) {
        return null;
    }

    return decrypted;
}


/**
 * Ensure authentication and machine setup
 * This replaces the onboarding flow and ensures everything is ready
 */
export async function authAndSetupMachineIfNeeded(): Promise<{
    credentials: Credentials;
    machineId: string;
}> {
    logger.debug('[AUTH] Starting auth and machine setup...');

    // Step 1: Handle authentication
    let credentials = await readCredentials();
    let newAuth = false;

    if (!credentials) {
        logger.debug('[AUTH] No credentials found, starting authentication flow...');
        const authResult = await doAuth();
        if (!authResult) {
            throw new Error('Authentication failed or was cancelled');
        }
        credentials = authResult;
        newAuth = true;
    } else {
        logger.debug('[AUTH] Using existing credentials');
    }

    // Make sure we have a machine ID
    // Server machine entity will be created either by the daemon or by the CLI
    const settings = await updateSettings(async s => {
        if (newAuth || !s.machineId) {
            return {
                ...s,
                machineId: randomUUID()
            };
        }
        return s;
    });

    logger.debug(`[AUTH] Machine ID: ${settings.machineId}`);

    return { credentials, machineId: settings.machineId! };
}