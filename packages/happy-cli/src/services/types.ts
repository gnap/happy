export const SERVICES_PROTOCOL_VERSION = 1;

export type HappyServicesCliProxyModule = {
    state: 'not-installed' | 'stopped' | 'starting' | 'ready' | 'error';
    enabled: boolean;
    version?: string;
    baseUrl: string;
    listen: { host: string; port: number };
    apiKeyCount: number;
    pid?: number;
    lastError?: string;
};

export type HappyServicesState = {
    pid: number;
    version: string;
    protocol: number;
    startedAt: number;
    modules: {
        bridge?: {
            port: number;
            socketPath: string;
            protocol: number;
        };
        memory?: {
            socketPath: string;
        };
        sshAgent?: {
            socketPath: string;
            publicKeyPath: string;
            fingerprint: string;
        };
        proxy?: {
            port: number;
            namedRoutes: string[];
        };
        cliProxy?: HappyServicesCliProxyModule;
    };
    moduleErrors?: Partial<Record<'memory' | 'bridge' | 'sshAgent' | 'proxy' | 'cliProxy', string>>;
};
