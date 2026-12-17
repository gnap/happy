import { useSyncExternalStore } from 'react';
import {
    getProfileVaultConflict,
    subscribeProfileVaultConflict,
} from '@/sync/profileVault';

/** Current profile-vault publish conflict, if the App is waiting on another device's settings. */
export function useProfileVaultConflict() {
    return useSyncExternalStore(
        subscribeProfileVaultConflict,
        getProfileVaultConflict,
        getProfileVaultConflict,
    );
}
