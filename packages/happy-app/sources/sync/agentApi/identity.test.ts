import { describe, expect, it } from 'vitest';
import { agentApiAgentIdForSession } from './identity';

describe('agentApiAgentIdForSession', () => {
    it('prefers a daemon-resolvable alias over a stale App row key', () => {
        expect(agentApiAgentIdForSession({
            id: 'cmy6qmu6q5nth012at6gsrnzl',
            daemonTag: '61cc6233-7932-4f34-bb45-59598a2c70ab',
            serverSessionId: 'cmy70fjutkqs0012ajtxyec2y',
            sessionUid: 'c4ae7d7d-3185-4711-b2e9-388b9f13ccd1',
            metadata: { sessionUid: 'c4ae7d7d-3185-4711-b2e9-388b9f13ccd1' },
        })).toBe('61cc6233-7932-4f34-bb45-59598a2c70ab');
    });

    it('falls back through the stable identities and finally the row key', () => {
        const base = { id: 'row-id' };
        expect(agentApiAgentIdForSession({ ...base, sessionUid: 'uid', serverSessionId: 'server-id' })).toBe('uid');
        expect(agentApiAgentIdForSession({ ...base, metadata: { sessionUid: 'meta-uid' }, serverSessionId: 'server-id' })).toBe('meta-uid');
        expect(agentApiAgentIdForSession({ ...base, serverSessionId: 'server-id' })).toBe('server-id');
        expect(agentApiAgentIdForSession(base)).toBe('row-id');
    });
});
