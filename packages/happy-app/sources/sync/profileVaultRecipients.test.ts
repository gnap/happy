import { describe, expect, it } from 'vitest';

import {
    pruneProfileVaultRecipients,
    rememberProfileVaultRecipient,
    type ProfileVaultRecipient,
} from './profileVaultRecipients';

function recipient(machineId: string, vaultPublicKey = `key-${machineId}`): ProfileVaultRecipient {
    return {
        machineId,
        tag: `tag-${machineId}`,
        vaultPublicKey,
        proof: `proof-${machineId}`,
    };
}

describe('profile vault recipients', () => {
    it('remembers new recipients and replaces rotated daemon keys', () => {
        const recipients = new Map<string, ProfileVaultRecipient>();
        expect(rememberProfileVaultRecipient(recipients, recipient('m1'))).toBe(true);
        expect(rememberProfileVaultRecipient(recipients, recipient('m1'))).toBe(false);
        expect(recipients.get('m1')?.vaultPublicKey).toBe('key-m1');

        expect(rememberProfileVaultRecipient(recipients, recipient('m1', 'rotated'))).toBe(true);
        expect(recipients.get('m1')?.vaultPublicKey).toBe('rotated');
    });

    it('prunes only machines known before the request that are absent from the authoritative list', () => {
        const recipients = new Map<string, ProfileVaultRecipient>([
            ['removed', recipient('removed')],
            ['kept', recipient('kept')],
            ['learnedDuringFetch', recipient('learnedDuringFetch')],
        ]);
        const removed = pruneProfileVaultRecipients(
            recipients,
            new Set(['kept']),
            new Set(['removed', 'kept']),
        );
        expect(removed).toEqual(['removed']);
        expect([...recipients.keys()].sort()).toEqual(['kept', 'learnedDuringFetch']);
    });
});
