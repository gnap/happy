import { beforeEach, describe, expect, it, vi } from 'vitest';

const { store } = vi.hoisted(() => ({ store: new Map<string, string>() }));

vi.mock('react-native-mmkv', () => ({
    MMKV: class {
        getString(key: string) {
            return store.get(key);
        }
        set(key: string, value: string) {
            store.set(key, value);
        }
        delete(key: string) {
            store.delete(key);
        }
        clearAll() {
            store.clear();
        }
    },
}));

import { loadProfileVaultRecipients, saveProfileVaultRecipients } from './persistence';

describe('stored profile vault recipients', () => {
    beforeEach(() => {
        store.clear();
    });

    it('round-trips recipients and the pending-removal flag', () => {
        expect(loadProfileVaultRecipients()).toEqual({ recipients: {}, removalPending: false });
        const recipient = {
            machineId: 'machine-1',
            tag: 'tag-1',
            vaultPublicKey: 'public-key',
            proof: 'proof',
        };
        saveProfileVaultRecipients({
            recipients: { 'machine-1': recipient },
            removalPending: true,
        });
        expect(loadProfileVaultRecipients()).toEqual({
            recipients: { 'machine-1': recipient },
            removalPending: true,
        });
    });

    it('ignores malformed entries and malformed JSON', () => {
        store.set('profile-vault-recipients-v1', JSON.stringify({
            recipients: {
                good: {
                    machineId: 'machine-1',
                    tag: 'tag-1',
                    vaultPublicKey: 'public-key',
                    proof: 'proof',
                },
                missingProof: {
                    machineId: 'machine-2',
                    tag: 'tag-2',
                    vaultPublicKey: 'public-key',
                },
                wrongType: 'not-an-object',
            },
            removalPending: 'yes',
        }));
        expect(loadProfileVaultRecipients()).toEqual({
            recipients: {
                good: {
                    machineId: 'machine-1',
                    tag: 'tag-1',
                    vaultPublicKey: 'public-key',
                    proof: 'proof',
                },
            },
            removalPending: false,
        });
        store.set('profile-vault-recipients-v1', '{broken');
        expect(loadProfileVaultRecipients()).toEqual({ recipients: {}, removalPending: false });
    });
});
