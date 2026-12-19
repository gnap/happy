import type { MemorySource } from './model';
import type { MemoryScopeInput } from './scope';

export type MemoryServiceClientMessage =
    | { type: 'request'; scope: MemoryScopeInput; source?: MemorySource; request: unknown }
    | { type: 'status'; scope?: MemoryScopeInput }
    | { type: 'graph'; truncated?: boolean }
    | { type: 'entity'; entityId: string }
    | { type: 'journal'; limit?: number; offset?: number }
    | { type: 'createEntity'; scope: MemoryScopeInput; key?: string; entityType: string; name: string; source?: MemorySource }
    | { type: 'sync' }
    | { type: 'setRemote'; url: string | null; branch?: string }
    | { type: 'subscribe' };

export type MemoryServiceServerEvent = {
    t: 'memory.changed';
    revision: string;
};
