import * as React from 'react';
import { Text, type StyleProp, type TextStyle } from 'react-native';
import { useAccountDocument } from '@/hooks/useAccountDocument';
import { useSetting } from '@/sync/storage';
import {
    authenticatedProviderProfiles,
    type ProviderUsageEntry,
} from '@/sync/providerUsage';
import {
    PROVIDER_USAGE_DOCUMENT_LOGICAL_KEY,
    mergeProviderUsageDocuments,
    parseProviderUsageDocument,
    providerEntriesFromDocument,
} from '@/sync/usageRefresh';
import {
    isSmartProfileUsageEntryBlocked,
    mostConfidentSmartProfileMember,
    smartProfileUsageRemainingPercent,
} from '@/sync/smartProfiles';
import type { AIBackendProfile } from '@/sync/settings';

interface Props {
    members: readonly AIBackendProfile[];
    activeMemberId?: string | null;
    activeMemberName?: string | null;
    style?: StyleProp<TextStyle>;
}

function CachedSmartProfileSubtitle({
    members,
    activeMemberId,
    activeMemberName,
    style,
}: Props) {
    const profiles = useSetting('profiles');
    const providerProfiles = React.useMemo(
        () => authenticatedProviderProfiles(profiles),
        [profiles],
    );
    const providerDocument = useAccountDocument(PROVIDER_USAGE_DOCUMENT_LOGICAL_KEY, {
        merge: mergeProviderUsageDocuments,
    });
    const parsed = React.useMemo(
        () => parseProviderUsageDocument(providerDocument.entry.payload),
        [providerDocument.entry.payload],
    );
    const entries = React.useMemo<ProviderUsageEntry[]>(
        () => providerEntriesFromDocument(parsed, providerProfiles),
        [parsed, providerProfiles],
    );
    const activeHasKnownUsage = React.useMemo(() => {
        if (!activeMemberId) return false;
        const entry = entries.find((candidate) => candidate.profileId === activeMemberId);
        if (!entry || isSmartProfileUsageEntryBlocked(entry)) return false;
        return smartProfileUsageRemainingPercent(entry) !== null;
    }, [activeMemberId, entries]);
    const best = React.useMemo(
        () => mostConfidentSmartProfileMember(members, entries),
        [entries, members],
    );
    const shown = activeHasKnownUsage && activeMemberName
        ? activeMemberName
        : (best?.name ?? activeMemberName ?? null);
    if (!shown) return null;
    return <Text style={style} numberOfLines={1}>{shown}</Text>;
}

/**
 * Smart Profile menu option subtitle: prefer the concrete member the CLI reported; before any
 * turn has reported one, show the best-ranked candidate from the App's cached usage snapshot.
 */
export const SmartProfileOptionSubtitle = React.memo(function SmartProfileOptionSubtitle(props: Props) {
    return <CachedSmartProfileSubtitle {...props} />;
});
