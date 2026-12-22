import * as React from 'react';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { ContextActionMenu, contextActionAnchor, type ContextActionAnchor } from '@/components/ContextActionMenu';
import { t } from '@/text';
import { useHappyAction } from '@/hooks/useHappyAction';
import { sessionArchive } from '@/sync/ops';
import { HappyError } from '@/utils/errors';
import { nextCheckoutTabAfterArchive, type ProjectChat } from '@/utils/projectHomeList';

/**
 * The checkout tab strip's long-press action: archive the chat behind a tab.
 *
 * Live tabs only hold non-archived sessions, so archiving is the recoverable action a tab offers
 * (deleting stays in the archive tail). A successful archive hides the tab immediately and, when
 * it was the chat on screen, moves to the adjacent sibling or leaves to the home list if it was
 * the checkout's last live chat.
 */
export function useArchiveCheckoutTab(
    currentSessionId: string,
    tabs: readonly ProjectChat[],
    openSession: (sessionId: string) => void,
) {
    const router = useRouter();
    const { theme } = useUnistyles();
    const [locallyArchived, setLocallyArchived] = React.useState<ReadonlySet<string>>(() => new Set());
    const [actionMenu, setActionMenu] = React.useState<{ targetId: string; anchor?: ContextActionAnchor } | null>(null);
    const visibleTabs = React.useMemo(
        () => tabs.filter((chat) => !locallyArchived.has(chat.session.id)),
        [tabs, locallyArchived],
    );

    const [, performArchive] = useHappyAction(async (targetId: string) => {
        const target = visibleTabs.find((chat) => chat.session.id === targetId)?.session;
        if (!target) return;
        const machineId = target.metadata?.machineId;
        if (!machineId) {
            throw new HappyError(t('sessionInfo.failedToArchiveSession'), false);
        }
        const result = await sessionArchive(target.id, machineId);
        if (!result.success) {
            throw new HappyError(
                result.message
                    ?? (result.reason === 'unsupported'
                        ? t('sessionInfo.archiveUnsupported')
                        : t('sessionInfo.failedToArchiveSession')),
                false,
            );
        }
        const next = nextCheckoutTabAfterArchive(visibleTabs, targetId);
        setLocallyArchived((previous) => {
            const nextSet = new Set(previous);
            nextSet.add(targetId);
            return nextSet;
        });
        if (targetId === currentSessionId) {
            if (next) {
                openSession(next.session.id);
            } else if (router.canGoBack()) {
                router.back();
            } else {
                router.replace('/');
            }
        }
    });

    const requestArchive = React.useCallback((targetId: string, event?: unknown) => {
        const target = visibleTabs.find((chat) => chat.session.id === targetId)?.session;
        if (!target) return;
        setActionMenu({ targetId, anchor: contextActionAnchor(event) });
    }, [visibleTabs]);

    const archiveMenu = (
        <ContextActionMenu
            visible={actionMenu !== null}
            anchor={actionMenu?.anchor}
            items={[{
                id: 'archive',
                label: t('sessionInfo.archiveSession'),
                icon: <Ionicons name="archive-outline" size={21} color={theme.colors.text} />,
                onSelect: () => {
                    if (actionMenu) performArchive(actionMenu.targetId);
                },
            }]}
            onClose={() => setActionMenu(null)}
            testID="checkout-tab-action-menu"
        />
    );

    return { visibleTabs, requestArchive, archiveMenu };
}
