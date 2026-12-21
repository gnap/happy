import type { ProxyRoute } from '@/daemon/proxy/transport';

export type ServicesControlRequest =
    | { type: 'setProxyRoute'; token: string; route: ProxyRoute | null }
    | { type: 'replaceProxyRoutes'; routes: Record<string, ProxyRoute> }
    | { type: 'getProxyRoutes' };

export type ServicesControlResponse =
    | { ok: true; routes?: Record<string, ProxyRoute> }
    | { ok: false; error: string };
