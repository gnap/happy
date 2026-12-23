import type { ProxyRoute } from '@/daemon/proxy/transport';
import type { LocalRoute } from '@/daemon/proxy/routes';

export type ServicesControlRequest =
    | { type: 'setProxyRoute'; token: string; route: ProxyRoute | null }
    | { type: 'replaceProxyRoutes'; routes: Record<string, ProxyRoute> }
    | { type: 'getProxyRoutes' }
    | { type: 'replaceNamedRoutes'; routes: LocalRoute[] };

export type ServicesControlResponse =
    | { ok: true; routes?: Record<string, ProxyRoute>; namedRoutes?: string[] }
    | { ok: false; error: string };
