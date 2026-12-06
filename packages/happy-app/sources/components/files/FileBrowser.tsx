import * as React from 'react';
import { ActivityIndicator, FlatList, Pressable, TextInput, View } from 'react-native';
import { Text } from '@/components/StyledText';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { FileIcon } from '@/components/FileIcon';
import type { FileItem } from '@/sync/suggestionFile';
import type { GitStatusFiles } from '@/sync/gitStatusFiles';
import {
    browserChangeStats,
    browserFiles,
    browserFlatRows,
    browserTreeRows,
    changedFiles,
    filterBrowserFiles,
    type BrowserRow,
    type FileBrowserLayout,
    type FileBrowserScope,
} from './fileBrowserModel';

export type FileBrowserProps = {
    testID?: string;
    /** The machine's whole tree, flat; directories are derived. */
    items: readonly FileItem[] | null;
    changes: GitStatusFiles | null;
    loading?: boolean;
    selectedPath?: string | null;
    /** Scope is passed because a changed file opens its diff and an all-files file opens the viewer. */
    onOpenFile: (path: string, scope: FileBrowserScope) => void;
};

const STATUS_LETTER = {
    added: 'N',
    untracked: 'N',
    modified: 'M',
    deleted: 'D',
    renamed: 'R',
} as const;

/**
 * The workspace file browser: All files / Changes, search, and a tree that keeps the path's depth.
 *
 * The Desktop browser is the reference. The machine hands us a flat list, so the tree is derived
 * here; directories are rows you can close, and a file keeps the status it has in the working tree
 * beside its name. One control row, then the rows — no separate "deep" page with a second style.
 */
export function FileBrowser(props: FileBrowserProps) {
    const { theme } = useUnistyles();
    const [scope, setScope] = React.useState<FileBrowserScope>('all');
    const [layout, setLayout] = React.useState<FileBrowserLayout>('tree');
    const [query, setQuery] = React.useState('');
    const [opened, setOpened] = React.useState<ReadonlySet<string>>(new Set());
    const [closed, setClosed] = React.useState<ReadonlySet<string>>(new Set());

    const all = React.useMemo(
        () => browserFiles(props.items ?? [], props.changes),
        [props.items, props.changes],
    );
    const changed = React.useMemo(() => changedFiles(props.changes), [props.changes]);
    const scopeFiles = scope === 'all' ? all : changed;
    const visibleFiles = React.useMemo(
        () => filterBrowserFiles(scopeFiles, query),
        [scopeFiles, query],
    );
    const searching = query.trim().length > 0;

    React.useEffect(() => {
        setLayout(scope === 'all' ? 'tree' : 'flat');
    }, [scope]);

    /** Root folders land open; the reader's explicit choices are what move them. */
    const expanded = React.useMemo(() => {
        const set = new Set<string>();
        for (const file of scopeFiles) {
            const slash = file.path.indexOf('/');
            if (slash > 0) set.add(file.path.slice(0, slash));
        }
        for (const path of opened) set.add(path);
        for (const path of closed) set.delete(path);
        return set;
    }, [scopeFiles, opened, closed]);

    const rows = React.useMemo<BrowserRow[]>(() => {
        if (searching || layout === 'flat') return browserFlatRows(visibleFiles);
        return browserTreeRows(visibleFiles, expanded);
    }, [visibleFiles, searching, layout, expanded]);

    const stats = React.useMemo(() => browserChangeStats(changed), [changed]);

    const toggleFolder = React.useCallback((path: string) => {
        if (expanded.has(path)) {
            setOpened((current) => {
                const next = new Set(current);
                next.delete(path);
                return next;
            });
            setClosed((current) => new Set(current).add(path));
        } else {
            setClosed((current) => {
                const next = new Set(current);
                next.delete(path);
                return next;
            });
            setOpened((current) => new Set(current).add(path));
        }
    }, [expanded]);

    const statusColor = React.useCallback((status?: string) => {
        if (status === 'added' || status === 'untracked') return theme.colors.gitAddedText;
        if (status === 'deleted') return theme.colors.gitRemovedText;
        if (status === 'renamed') return theme.colors.textLink;
        if (status === 'modified') return theme.colors.textSecondary;
        return theme.colors.textSecondary;
    }, [theme]);

    const renderRow = React.useCallback(({ item }: { item: BrowserRow }) => {
        const indent = 8 + item.depth * 14;
        if (item.kind === 'folder') {
            return (
                <Pressable
                    testID={`file-folder-${item.id}`}
                    onPress={() => toggleFolder(item.id)}
                    style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        minHeight: 30,
                        paddingLeft: indent,
                        paddingRight: 10,
                        paddingVertical: 4,
                        gap: 4,
                    }}
                >
                    <Ionicons
                        name={item.expanded ? 'chevron-down' : 'chevron-forward'}
                        size={13}
                        color={theme.colors.textSecondary}
                    />
                    <Ionicons
                        name={item.expanded ? 'folder-open-outline' : 'folder-outline'}
                        size={16}
                        color={theme.colors.textSecondary}
                    />
                    <Text numberOfLines={1} style={styles.name}>
                        {item.name}
                    </Text>
                    {item.changed > 0 && (
                        <Text style={styles.changedCount}>{item.changed}</Text>
                    )}
                </Pressable>
            );
        }
        const selected = props.selectedPath === item.id;
        return (
            <Pressable
                testID={`file-entry-${item.id}`}
                onPress={() => props.onOpenFile(item.id, scope)}
                style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    minHeight: 30,
                    paddingLeft: indent + 12,
                    paddingRight: 10,
                    paddingVertical: 4,
                    gap: 8,
                    backgroundColor: selected ? theme.colors.surfaceHighest : 'transparent',
                }}
            >
                <FileIcon fileName={item.name} size={17} />
                <View style={{ flex: 1, minWidth: 0 }}>
                    <Text numberOfLines={1} style={styles.name}>{item.name}</Text>
                    {(layout === 'flat' || searching) && item.directory.length > 0 ? (
                        <Text numberOfLines={1} style={styles.directory}>{item.directory}</Text>
                    ) : null}
                </View>
                {item.added || item.removed ? (
                    <View style={{ flexDirection: 'row', gap: 5 }}>
                        {item.added ? <Text style={[styles.lines, { color: theme.colors.gitAddedText }]}>+{item.added}</Text> : null}
                        {item.removed ? <Text style={[styles.lines, { color: theme.colors.gitRemovedText }]}>-{item.removed}</Text> : null}
                    </View>
                ) : null}
                {item.status ? (
                    <Text style={[styles.status, { color: statusColor(item.status) }]}>
                        {STATUS_LETTER[item.status]}
                    </Text>
                ) : null}
            </Pressable>
        );
    }, [layout, props.selectedPath, props.onOpenFile, scope, searching, statusColor, theme, toggleFolder]);

    return (
        <View testID={props.testID ?? 'file-browser'} style={styles.root}>
            <View testID="file-browser-controls" style={styles.controls}>
                <View style={styles.scopes}>
                    {(['all', 'changed'] as const).map((value) => {
                        const active = scope === value;
                        return (
                            <Pressable
                                key={value}
                                testID={`file-browser-scope-${value}`}
                                onPress={() => setScope(value)}
                                style={[styles.scope, active ? styles.scopeActive : null]}
                            >
                                <Text style={[styles.scopeText, active ? styles.scopeTextActive : null]}>
                                    {value === 'all' ? t('files.allFiles') : t('files.changes')}
                                </Text>
                            </Pressable>
                        );
                    })}
                </View>
                {scope === 'changed' ? (
                    <View style={styles.changedMeta}>
                        <Text style={styles.count}>
                            {t('files.changedCount', { count: changed.length })}
                        </Text>
                        {stats.added > 0 || stats.removed > 0 ? (
                            <Text style={styles.lines}>
                                {stats.added > 0 ? <Text style={{ color: theme.colors.gitAddedText }}>+{stats.added}</Text> : null}
                                {stats.added > 0 && stats.removed > 0 ? ' ' : null}
                                {stats.removed > 0 ? <Text style={{ color: theme.colors.gitRemovedText }}>-{stats.removed}</Text> : null}
                            </Text>
                        ) : null}
                    </View>
                ) : null}
                {scope === 'changed' ? (
                    <View style={styles.layouts}>
                        <Pressable
                            testID="file-browser-layout-flat"
                            accessibilityRole="button"
                            accessibilityLabel={t('files.listLayout')}
                            onPress={() => setLayout('flat')}
                            style={[styles.layout, layout === 'flat' ? styles.layoutActive : null]}
                        >
                            <Ionicons name="list-outline" size={14} color={layout === 'flat' ? theme.colors.text : theme.colors.textSecondary} />
                        </Pressable>
                        <Pressable
                            testID="file-browser-layout-tree"
                            accessibilityRole="button"
                            accessibilityLabel={t('files.treeLayout')}
                            onPress={() => setLayout('tree')}
                            style={[styles.layout, layout === 'tree' ? styles.layoutActive : null]}
                        >
                            <Ionicons name="git-branch-outline" size={14} color={layout === 'tree' ? theme.colors.text : theme.colors.textSecondary} />
                        </Pressable>
                    </View>
                ) : null}
            </View>
            <View style={styles.searchRow}>
                <Ionicons name="search-outline" size={15} color={theme.colors.textSecondary} />
                <TextInput
                    testID="file-browser-search"
                    value={query}
                    onChangeText={setQuery}
                    placeholder={t('files.searchPlaceholder')}
                    placeholderTextColor={theme.colors.textSecondary}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={styles.searchInput}
                />
                {query.length > 0 ? (
                    <Pressable onPress={() => setQuery('')} hitSlop={8}>
                        <Ionicons name="close-circle" size={15} color={theme.colors.textSecondary} />
                    </Pressable>
                ) : null}
            </View>
            {props.loading ? (
                <ActivityIndicator size="small" style={styles.loading} color={theme.colors.textSecondary} />
            ) : rows.length === 0 ? (
                <Text style={styles.empty}>
                    {scope === 'changed' ? t('files.noChanges') : t('files.noFilesInProject')}
                </Text>
            ) : (
                <FlatList
                    testID="file-browser-rows"
                    data={rows}
                    keyExtractor={(row) => `${row.kind}:${row.id}`}
                    renderItem={renderRow}
                    style={styles.list}
                    contentContainerStyle={{ paddingBottom: 24 }}
                    initialNumToRender={24}
                    maxToRenderPerBatch={24}
                    windowSize={9}
                    keyboardShouldPersistTaps="handled"
                />
            )}
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    root: {
        flex: 1,
        minHeight: 0,
    },
    controls: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 10,
        paddingTop: 6,
        paddingBottom: 4,
    },
    scopes: {
        flexDirection: 'row',
        gap: 2,
    },
    scope: {
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 7,
    },
    scopeActive: {
        backgroundColor: theme.colors.input.background,
    },
    scopeText: {
        fontSize: 11,
        lineHeight: 15,
        color: theme.colors.textSecondary,
        ...Typography.ui('medium'),
    },
    scopeTextActive: {
        color: theme.colors.text,
        ...Typography.ui('semiBold'),
    },
    changedMeta: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        flex: 1,
        minWidth: 0,
    },
    count: {
        fontSize: 11,
        lineHeight: 15,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
    lines: {
        fontSize: 11,
        lineHeight: 15,
        ...Typography.mono(),
    },
    layouts: {
        flexDirection: 'row',
        gap: 2,
    },
    layout: {
        padding: 4,
        borderRadius: 6,
    },
    layoutActive: {
        backgroundColor: theme.colors.input.background,
    },
    searchRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        marginHorizontal: 10,
        marginBottom: 4,
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: 8,
        backgroundColor: theme.colors.input.background,
    },
    searchInput: {
        flex: 1,
        minWidth: 0,
        padding: 0,
        fontSize: 13,
        lineHeight: 17,
        color: theme.colors.text,
        ...Typography.ui('regular'),
    },
    list: {
        flex: 1,
    },
    name: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.text,
        ...Typography.ui('regular'),
    },
    directory: {
        fontSize: 10,
        lineHeight: 13,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
    changedCount: {
        fontSize: 10,
        lineHeight: 14,
        color: theme.colors.textSecondary,
        ...Typography.ui('medium'),
    },
    status: {
        fontSize: 12,
        lineHeight: 16,
        ...Typography.mono(),
    },
    loading: {
        marginTop: 18,
        alignSelf: 'center',
    },
    empty: {
        marginTop: 18,
        marginHorizontal: 14,
        fontSize: 12,
        lineHeight: 17,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        ...Typography.ui('regular'),
    },
}));
