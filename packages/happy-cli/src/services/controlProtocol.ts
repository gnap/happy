import type { ProxyRoute } from '@/daemon/proxy/transport';
import type { LocalRoute } from '@/daemon/proxy/routes';
import type {
    CliProxyActionResult,
    CliProxyKeyResult,
    CliProxyProjectionRequest,
    CliProxyProjectionResult,
    CliProxyServiceSnapshot,
} from './cliProxyService';

export type ServicesControlRequest =
    | { type: 'setProxyRoute'; token: string; route: ProxyRoute | null }
    | { type: 'replaceProxyRoutes'; routes: Record<string, ProxyRoute> }
    | { type: 'getProxyRoutes' }
    | { type: 'replaceNamedRoutes'; routes: LocalRoute[] }
    | { type: 'cliProxyStatus' }
    | { type: 'cliProxyStart' }
    | { type: 'cliProxyStop' }
    | { type: 'cliProxyRestart' }
    | { type: 'cliProxyUpdateConfig'; patch: { port?: unknown; host?: unknown } }
    | { type: 'cliProxyCreateKey'; label?: string }
    | { type: 'cliProxyRevokeKey'; keyId: string }
    | { type: 'replaceCliProxyCodexAuths'; request: CliProxyProjectionRequest };

export type ServicesControlResponse =
    | {
        ok: true;
        routes?: Record<string, ProxyRoute>;
        namedRoutes?: string[];
        service?: CliProxyServiceSnapshot;
        action?: CliProxyActionResult;
        keyResult?: CliProxyKeyResult;
        projection?: CliProxyProjectionResult;
    }
    | { ok: false; error: string };
