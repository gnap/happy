import * as React from 'react';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import {
    ContextActionMenu,
    type ContextActionAnchor,
    type ContextActionItem,
} from './ContextActionMenu';

/**
 * The long-press action menu for a session row.
 *
 * A live session offers the recoverable archive; an archived session offers the destructive
 * delete. Shown as the same system-material action card as the other App menus.
 */
export const SessionActionMenu = React.memo(function SessionActionMenu(props: {
    visible: boolean;
    anchor?: ContextActionAnchor;
    archived: boolean;
    onArchive: () => void;
    onDelete: () => void;
    onClose: () => void;
    testID?: string;
}) {
    const { theme } = useUnistyles();
    const items: ContextActionItem[] = props.archived
        ? [{
            id: 'delete',
            label: t('sessionInfo.deleteSession'),
            icon: <Ionicons name="trash-outline" size={21} color={theme.colors.textDestructive} />,
            destructive: true,
            onSelect: props.onDelete,
        }]
        : [{
            id: 'archive',
            label: t('sessionInfo.archiveSession'),
            icon: <Ionicons name="archive-outline" size={21} color={theme.colors.text} />,
            onSelect: props.onArchive,
        }];
    return (
        <ContextActionMenu
            visible={props.visible}
            anchor={props.anchor}
            items={items}
            onClose={props.onClose}
            testID={props.testID ?? 'session-action-menu'}
        />
    );
});
