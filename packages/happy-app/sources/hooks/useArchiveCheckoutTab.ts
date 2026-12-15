import * as React from 'react';
import { useRouter } from 'expo-router';
import { Modal } from '@/modal';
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
    const [locallyArchived, setLocallyArchived] = React.useState<ReadonlySet<string>>(() => new Set());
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

    const requestArchive = React.useCallback((targetId: string) => {
        const target = visibleTabs.find((chat) => chat.session.id === targetId)?.session;
        if (!target) return;
        Modal.alert(
            t('sessionInfo.archiveSession'),
            t('sessionInfo.archiveSessionConfirm'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('sessionInfo.archiveSession'),
                    style: 'default',
                    onPress: () => performArchive(targetId),
                },
            ],
        );
    }, [performArchive, visibleTabs]);

    return { visibleTabs, requestArchive };
}
