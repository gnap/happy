import { createConnection } from 'node:net';
import { servicesControlSocketPath } from './paths';
import type { ServicesControlRequest, ServicesControlResponse } from './controlProtocol';
import type { ProxyRoute } from '@/daemon/proxy/transport';
import type { LocalRoute } from '@/daemon/proxy/routes';
import type {
    CliProxyActionResult,
    CliProxyKeyResult,
    CliProxyProjectionRequest,
    CliProxyProjectionResult,
    CliProxyServiceSnapshot,
} from './cliProxyService';

export type ServicesCallResult<T> =
    | { ok: true; value: T }
    | { ok: false; error: string };

const SERVICES_UNAVAILABLE_ERROR = 'Happy local services are not running';

async function callServices<T>(
    request: ServicesControlRequest,
    extract: (response: Extract<ServicesControlResponse, { ok: true }>) => T | null,
    timeoutMs = 15_000,
): Promise<ServicesCallResult<T>> {
    const response = await sendServicesControl(request, timeoutMs);
    if (!response) return { ok: false, error: SERVICES_UNAVAILABLE_ERROR };
    if (!response.ok) return { ok: false, error: response.error };
    const value = extract(response);
    if (value === null) return { ok: false, error: 'local services returned an incomplete response' };
    return { ok: true, value };
}

export async function callServicesCliProxyStatus(): Promise<ServicesCallResult<CliProxyServiceSnapshot>> {
    return await callServices({ type: 'cliProxyStatus' }, (response) => response.service ?? null);
}

export async function startServicesCliProxy(): Promise<ServicesCallResult<CliProxyActionResult>> {
    return await callServices({ type: 'cliProxyStart' }, (response) => response.action ?? null);
}

export async function stopServicesCliProxy(): Promise<ServicesCallResult<CliProxyActionResult>> {
    return await callServices({ type: 'cliProxyStop' }, (response) => response.action ?? null);
}

export async function restartServicesCliProxy(): Promise<ServicesCallResult<CliProxyActionResult>> {
    return await callServices({ type: 'cliProxyRestart' }, (response) => response.action ?? null);
}

export async function updateServicesCliProxyConfig(
    patch: { port?: unknown; host?: unknown },
): Promise<ServicesCallResult<CliProxyActionResult>> {
    return await callServices({ type: 'cliProxyUpdateConfig', patch }, (response) => response.action ?? null);
}

export async function createServicesCliProxyKey(label?: string): Promise<ServicesCallResult<CliProxyKeyResult>> {
    return await callServices(
        { type: 'cliProxyCreateKey', ...(label !== undefined ? { label } : {}) },
        (response) => response.keyResult ?? null,
    );
}

export async function revokeServicesCliProxyKey(keyId: string): Promise<ServicesCallResult<CliProxyActionResult>> {
    return await callServices({ type: 'cliProxyRevokeKey', keyId }, (response) => response.action ?? null);
}

export async function replaceServicesCliProxyCodexAuths(
    request: CliProxyProjectionRequest,
): Promise<ServicesCallResult<CliProxyProjectionResult>> {
    return await callServices(
        { type: 'replaceCliProxyCodexAuths', request },
        (response) => response.projection ?? null,
        10_000,
    );
}

export async function sendServicesControl(
    request: ServicesControlRequest,
    timeoutMs = 3_000,
    socketPath: string = servicesControlSocketPath(),
): Promise<ServicesControlResponse | null> {
    return await new Promise((resolve) => {
        let settled = false;
        const finish = (value: ServicesControlResponse | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { socket.destroy(); } catch { /* ignore */ }
            resolve(value);
        };
        const timer = setTimeout(() => finish(null), timeoutMs);
        const socket = createConnection(socketPath);
        let buffer = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => {
            try { socket.write(`${JSON.stringify(request)}\n`); } catch { finish(null); }
        });
        socket.on('data', (chunk: string) => {
            buffer += chunk;
            const newline = buffer.indexOf('\n');
            if (newline === -1) return;
            try {
                const parsed = JSON.parse(buffer.slice(0, newline)) as ServicesControlResponse;
                finish(parsed && typeof parsed === 'object' ? parsed : null);
            } catch {
                finish(null);
            }
        });
        socket.on('error', () => finish(null));
        socket.on('close', () => finish(null));
    });
}

export async function setServicesProxyRoute(token: string, route: ProxyRoute | null): Promise<boolean> {
    const response = await sendServicesControl({ type: 'setProxyRoute', token, route });
    return response?.ok === true;
}

export async function replaceServicesProxyRoutes(routes: Record<string, ProxyRoute>): Promise<boolean> {
    const response = await sendServicesControl({ type: 'replaceProxyRoutes', routes });
    return response?.ok === true;
}

export async function getServicesProxyRoutes(): Promise<Record<string, ProxyRoute> | null> {
    const response = await sendServicesControl({ type: 'getProxyRoutes' });
    return response?.ok === true && response.routes ? response.routes : null;
}

export async function replaceServicesNamedRoutes(routes: LocalRoute[]): Promise<string[] | null> {
    const response = await sendServicesControl({ type: 'replaceNamedRoutes', routes }, 8_000);
    return response?.ok === true && Array.isArray(response.namedRoutes) ? response.namedRoutes : null;
}
