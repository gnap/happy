export const SERVICES_PROTOCOL_VERSION = 1;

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
    };
    moduleErrors?: Partial<Record<'memory' | 'bridge' | 'sshAgent' | 'proxy', string>>;
};
