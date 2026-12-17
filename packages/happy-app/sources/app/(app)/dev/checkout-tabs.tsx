import * as React from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { WorktreeTabStrip } from '@/components/WorktreeTabStrip';
import type { Session } from '@/sync/storageTypes';
import type { ProjectChat } from '@/utils/projectHomeList';

function demoChat(id: string, path: string, createdAt: number, thinking = false): ProjectChat {
    const metadata = {
        path,
        host: 'dev-loop',
        version: 'dev-loop',
        os: 'darwin',
        machineId: '00000000-0000-4000-8000-000000000000',
        flavor: 'claude',
    };
    return {
        online: true,
        session: {
            id,
            seq: 1,
            createdAt,
            updatedAt: createdAt,
            active: true,
            activeAt: createdAt,
            metadata,
            metadataVersion: 1,
            agentState: null,
            agentStateVersion: 0,
            thinking,
            thinkingAt: thinking ? Date.now() : 0,
            presence: 'online',
        } as unknown as Session,
    };
}

const chats: ProjectChat[] = [
    demoChat('demo-chat-a', '/tmp/demo-checkout/Parser', 100, true),
    demoChat('demo-chat-b', '/tmp/demo-checkout/Reviewer', 200),
];

/**
 * Development fixture for the checkout tab strip: two sibling chats plus the optimistic pending
 * tab shown while a short-press `+` sibling is spawning. This state is hard to hold open against
 * the server-only dev-loop account, so the page supplies it directly.
 */
export default React.memo(function CheckoutTabsFixtureScreen() {
    return (
        <View testID="checkout-tabs-fixture" style={styles.screen}>
            <View style={styles.label}>
                <Text style={styles.title}>Checkout tabs fixture</Text>
                <Text style={styles.subtitle}>A running chat, a resting chat and a pending sibling placeholder</Text>
            </View>
            <WorktreeTabStrip
                tabs={chats}
                selectedSessionId="demo-chat-b"
                checkoutId="demo-checkout"
                onSelect={() => undefined}
                onAdd={() => undefined}
                onAddLongPress={() => undefined}
                adding
            />
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    screen: {
        flex: 1,
        backgroundColor: theme.colors.surface,
    },
    label: {
        alignItems: 'center',
        gap: 6,
        padding: 24,
    },
    title: {
        fontSize: 18,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    subtitle: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
}));
