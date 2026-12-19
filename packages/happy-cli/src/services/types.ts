export const SERVICES_PROTOCOL_VERSION = 1;

export type HappyServicesState = {
    pid: number;
    version: string;
    protocol: number;
    startedAt: number;
    modules: {
        bridge: {
            port: number;
            socketPath: string;
            protocol: number;
        };
        memory: {
            socketPath: string;
        };
    };
};
