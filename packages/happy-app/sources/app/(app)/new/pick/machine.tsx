import React from 'react';
import { View, Text } from 'react-native';
import { Stack, useRouter, useLocalSearchParams } from 'expo-router';
import { Typography } from '@/constants/Typography';
import { useAllMachines, useMachinePresenceMap, useSessions } from '@/sync/storage';
import { Ionicons } from '@expo/vector-icons';
import { machineIsReachable } from '@/utils/machineUtils';
import type { MachinePresence } from '@/sync/machinePresence';
import { collectMachineChoices, machineChoiceFor, type MachineChoice } from '@/sync/machineChoices';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { ItemList } from '@/components/ItemList';
import { SearchableListSelector } from '@/components/SearchableListSelector';
import { onMachineSelected } from '../index';
import { NewSessionPickerClose } from '@/components/NewSessionPickerClose';

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    emptyContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 20,
    },
    emptyText: {
        fontSize: 16,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        ...Typography.default(),
    },
}));

function choiceOnline(choice: MachineChoice, presence: Record<string, MachinePresence>): boolean {
    return choice.machineIds.some((id) => machineIsReachable(presence[id] ?? 'offline'));
}

export default function MachinePickerScreen() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const router = useRouter();
    const params = useLocalSearchParams<{ selectedId?: string }>();
    const machines = useAllMachines();
    /** How each of them is being reached, from the channels — the row's status, not the server's flag. */
    const presence = useMachinePresenceMap();
    const sessions = useSessions();

    // One row per computer: a machine that runs both Happy CLI and Happy Agent is one computer.
    const choices = React.useMemo(() => collectMachineChoices(machines), [machines]);
    const selectedChoice = machineChoiceFor(params.selectedId, choices) ?? null;

    const handleSelectMachine = (choice: MachineChoice) => {
        onMachineSelected(choice.id);
        router.back();
    };

    // Compute recent machines from sessions
    const recentMachines = React.useMemo(() => {
        const seen = new Set<string>();
        const withTimestamp: Array<{ machine: MachineChoice; timestamp: number }> = [];

        sessions?.forEach(item => {
            if (typeof item === 'string') return; // Skip section headers
            const session = item as any;
            if (!session.metadata?.machineId) return;
            const choice = machineChoiceFor(session.metadata.machineId, choices);
            if (choice && !seen.has(choice.id)) {
                seen.add(choice.id);
                withTimestamp.push({
                    machine: choice,
                    timestamp: session.updatedAt || session.createdAt
                });
            }
        });

        return withTimestamp
            .sort((a, b) => b.timestamp - a.timestamp)
            .map(item => item.machine);
    }, [sessions, choices]);

    if (choices.length === 0) {
        return (
            <>
                <Stack.Screen
                    options={{
                        headerShown: true,
                        headerTitle: 'Select Machine',
                        headerBackTitle: t('common.back'),
                        headerLeft: () => <NewSessionPickerClose />,
                    }}
                />
                <View style={styles.container} testID="new-session-machine-picker">
                    <View style={styles.emptyContainer}>
                        <Text style={styles.emptyText}>
                            No machines available
                        </Text>
                    </View>
                </View>
            </>
        );
    }

    return (
        <>
            <Stack.Screen
                options={{
                    headerShown: true,
                    headerTitle: 'Select Machine',
                    headerBackTitle: t('common.back'),
                    headerLeft: () => <NewSessionPickerClose />,
                }}
            />
            <ItemList testID="new-session-machine-picker">
                <SearchableListSelector<MachineChoice>
                    config={{
                        getItemId: (choice) => choice.id,
                        getItemTitle: (choice) => choice.name,
                        getItemSubtitle: undefined,
                        getItemIcon: () => (
                            <Ionicons
                                name="desktop-outline"
                                size={24}
                                color={theme.colors.textSecondary}
                            />
                        ),
                        getRecentItemIcon: () => (
                            <Ionicons
                                name="time-outline"
                                size={24}
                                color={theme.colors.textSecondary}
                            />
                        ),
                        getItemStatus: (choice) => {
                            const online = choiceOnline(choice, presence);
                            return {
                                text: online ? 'online' : 'offline',
                                color: online ? theme.colors.status.connected : theme.colors.status.disconnected,
                                dotColor: online ? theme.colors.status.connected : theme.colors.status.disconnected,
                                isPulsing: online,
                            };
                        },
                        formatForDisplay: (choice) => choice.name,
                        parseFromDisplay: (text) => {
                            return choices.find(choice =>
                                choice.name === text || choice.id === text || choice.machineIds.includes(text)
                            ) || null;
                        },
                        filterItem: (choice, searchText) => {
                            const search = searchText.toLowerCase();
                            if (choice.name.toLowerCase().includes(search)) {
                                return true;
                            }
                            return choice.machines.some((machine) =>
                                (machine.metadata?.host || '').toLowerCase().includes(search)
                            );
                        },
                        searchPlaceholder: "Type to filter machines...",
                        recentSectionTitle: "Recent Machines",
                        favoritesSectionTitle: "Favorite Machines",
                        noItemsMessage: "No machines available",
                        showFavorites: false,  // Simpler modal experience - no favorites in modal
                        showRecent: true,
                        showSearch: true,
                        allowCustomInput: false,
                        compactItems: true,
                    }}
                    items={choices}
                    recentItems={recentMachines}
                    favoriteItems={[]}
                    selectedItem={selectedChoice}
                    onSelect={handleSelectMachine}
                />
            </ItemList>
        </>
    );
}
