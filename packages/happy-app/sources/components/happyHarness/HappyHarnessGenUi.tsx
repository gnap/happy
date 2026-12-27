import * as React from 'react';
import { Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { openExternalUrl } from '@/utils/openExternalUrl';
import { sync } from '@/sync/sync';

/**
 * Renderer for Happy Harness `gen_ui` presentation documents.
 *
 * The official compiled form is an `elements` map of keyed primitives (`box`, `text`, `pill`,
 * `button`, `code`, `plot`, …). This is the mobile subset: the document is parsed total (unknown
 * primitives/props take safe defaults and cycles are refused), roles/gaps/tones map onto the App
 * theme, and `message` / `open` / `copy` actions run through the Happy Harness session host.
 * The legacy flat `Text` fixture shape remains supported for historical/fixture documents.
 */

type Rec = Record<string, unknown>;
type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'muted' | string;

type Span = { text: string; strong?: boolean; emphasis?: boolean; code?: boolean; link?: string };
type Action =
    | { type: 'message'; text: string }
    | { type: 'open'; url: string }
    | { type: 'copy'; text: string }
    | { type: string };

type Node =
    | { type: 'box'; key: string; direction: 'column' | 'row'; role: string; gap: string; tone?: Tone; align: string; justify: string; children: Node[] }
    | { type: 'grid'; key: string; columns: number; density: string; divide: boolean; header: boolean; children: Node[] }
    | { type: 'scroll'; key: string; shape: string; children: Node[] }
    | { type: 'switch'; key: string; compact?: Node; regular?: Node }
    | { type: 'text'; key: string; spans: Span[]; role: string; tone?: Tone; overflow: string; align: string; fixed: boolean }
    | { type: 'icon'; key: string; name: string; tone: Tone }
    | { type: 'pill'; key: string; text: string; tone: Tone; icon?: string }
    | { type: 'button'; key: string; label: string; action?: Action; icon?: string; variant: string; group?: string }
    | { type: 'press'; key: string; action?: Action; children: Node[] }
    | { type: 'bar'; key: string; value: number; tone: Tone }
    | { type: 'marker'; key: string; status: string; rail: boolean }
    | { type: 'spark'; key: string; values: number[]; tone: Tone }
    | { type: 'plot'; key: string; summary: string; legend: Array<{ label: string; color?: unknown; value?: string; share?: string }> }
    | { type: 'code'; key: string; text: string; language?: string; title?: string }
    | { type: 'image'; key: string; file?: string; alt: string; width?: number; height?: number }
    | { type: 'legacy'; key: string; texts: string[] }
    | { type: 'opaque'; key: string; text: string };

type Parsed = { fallback?: string; root?: Node };

function asRecord(value: unknown): Rec | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Rec : null;
}
function str(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}
function num(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function arr(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}
function oneOf<T extends string>(value: unknown, options: readonly T[], fallback: T): T {
    return typeof value === 'string' && (options as readonly string[]).includes(value) ? value as T : fallback;
}

function parseSpans(value: unknown): Span[] {
    return arr(value).flatMap((raw) => {
        const item = asRecord(raw);
        const text = typeof item?.text === 'string' ? item.text : undefined;
        if (text === undefined) return [];
        return [{
            text,
            ...(item?.strong === true ? { strong: true } : {}),
            ...(item?.emphasis === true ? { emphasis: true } : {}),
            ...(item?.code === true ? { code: true } : {}),
            ...(str(item?.link) ? { link: str(item?.link) } : {}),
        }];
    });
}

function parseAction(value: unknown): Action | undefined {
    const source = asRecord(value);
    if (!source || typeof source.type !== 'string') return undefined;
    if (source.type === 'message' && typeof source.text === 'string') return { type: 'message', text: source.text };
    if (source.type === 'open' && typeof source.url === 'string') return { type: 'open', url: source.url };
    if (source.type === 'copy' && typeof source.text === 'string') return { type: 'copy', text: source.text };
    return { type: source.type };
}

function parseCompiled(document: Rec): Parsed {
    const fallback = str(document.fallback);
    const elements = asRecord(document.elements);
    if (document.genuiRender !== 1 || !elements || typeof document.root !== 'string') {
        return fallback ? { fallback } : {};
    }
    const used = new Set<string>();
    let count = 0;
    const element = (key: string, depth: number): Node | undefined => {
        if (depth > 24 || used.has(key) || count >= 400 || !Object.prototype.hasOwnProperty.call(elements, key)) return undefined;
        const source = asRecord(elements[key]);
        if (!source || typeof source.type !== 'string') return undefined;
        used.add(key);
        count += 1;
        const props = asRecord(source.props) ?? {};
        const children = () => arr(source.children).flatMap((raw) => {
            const child = typeof raw === 'string' ? element(raw, depth + 1) : undefined;
            return child ? [child] : [];
        });
        switch (source.type) {
            case 'box':
                return {
                    type: 'box', key,
                    direction: oneOf(props.direction, ['column', 'row'] as const, 'column'),
                    role: oneOf(props.role, ['plain', 'card', 'header', 'actions', 'notice', 'section', 'item', 'record', 'mosaic', 'tile'] as const, 'plain'),
                    gap: oneOf(props.gap, ['none', 'inline', 'tight', 'related', 'labeled', 'heading', 'items', 'blocks'] as const, 'none'),
                    ...(str(props.tone) ? { tone: str(props.tone) } : {}),
                    align: oneOf(props.align, ['start', 'center', 'end', 'baseline', 'stretch'] as const, 'stretch'),
                    justify: oneOf(props.justify, ['start', 'between', 'end'] as const, 'start'),
                    children: children(),
                };
            case 'grid':
                return {
                    type: 'grid', key,
                    columns: Math.max(1, Math.min(6, arr(props.columns).length || 2)),
                    density: oneOf(props.density, ['table', 'pairs'] as const, 'table'),
                    divide: props.divide === true,
                    header: props.header === true,
                    children: children(),
                };
            case 'scroll':
                return { type: 'scroll', key, shape: oneOf(props.shape, ['landscape', 'square', 'portrait'] as const, 'landscape'), children: children() };
            case 'switch': {
                const slots = asRecord(source.slots);
                const pick = (name: string): Node | undefined => {
                    const list = arr(slots?.[name]);
                    return typeof list[0] === 'string' ? element(list[0], depth + 1) : undefined;
                };
                const compact = pick('compact');
                const regular = pick('regular');
                return compact || regular ? { type: 'switch', key, ...(compact ? { compact } : {}), ...(regular ? { regular } : {}) } : undefined;
            }
            case 'text': {
                const spans = parseSpans(props.spans);
                if (spans.length === 0) return undefined;
                return {
                    type: 'text', key, spans,
                    role: oneOf(props.role, ['title', 'subtitle', 'heading', 'prompt', 'body', 'note', 'label', 'value', 'delta', 'item', 'detail', 'trailing', 'column', 'rowhead', 'cell', 'number', 'ordinal'] as const, 'body'),
                    ...(str(props.tone) ? { tone: str(props.tone) } : {}),
                    overflow: oneOf(props.overflow, ['wrap', 'clamp', 'truncate'] as const, 'wrap'),
                    align: oneOf(props.align, ['start', 'end'] as const, 'start'),
                    fixed: props.fixed === true,
                };
            }
            case 'icon': {
                const name = str(props.name);
                return name ? { type: 'icon', key, name, tone: str(props.tone) ?? 'neutral' } : undefined;
            }
            case 'pill': {
                const text = str(props.text);
                return text ? { type: 'pill', key, text, tone: str(props.tone) ?? 'neutral', ...(str(props.icon) ? { icon: str(props.icon) } : {}) } : undefined;
            }
            case 'button': {
                const label = str(props.label);
                if (!label) return undefined;
                return {
                    type: 'button', key, label,
                    ...(parseAction(props.action) ? { action: parseAction(props.action) } : {}),
                    ...(str(props.icon) ? { icon: str(props.icon) } : {}),
                    variant: oneOf(props.variant, ['primary', 'secondary', 'plain', 'chip'] as const, 'secondary'),
                    ...(str(props.group) ? { group: str(props.group) } : {}),
                };
            }
            case 'press':
                return { type: 'press', key, ...(parseAction(props.action) ? { action: parseAction(props.action) } : {}), children: children() };
            case 'bar':
                return { type: 'bar', key, value: Math.max(0, Math.min(1, num(props.value) ?? 0)), tone: str(props.tone) ?? 'accent' };
            case 'marker':
                return { type: 'marker', key, status: oneOf(props.status, ['done', 'active', 'pending', 'failed'] as const, 'pending'), rail: props.rail === true };
            case 'spark':
                return { type: 'spark', key, values: arr(props.values).filter((v): v is number => typeof v === 'number' && Number.isFinite(v)), tone: str(props.tone) ?? 'accent' };
            case 'plot': {
                const legend = arr(props.legend).flatMap((raw) => {
                    const item = asRecord(raw);
                    const label = str(item?.label);
                    return label ? [{ label, color: item?.color, value: str(item?.value), share: str(item?.share) }] : [];
                });
                return { type: 'plot', key, summary: str(props.summary) ?? '', legend };
            }
            case 'code': {
                const text = typeof props.text === 'string' ? props.text : undefined;
                return text !== undefined ? { type: 'code', key, text, language: str(props.language), title: str(props.title) } : undefined;
            }
            case 'image':
                return { type: 'image', key, file: str(props.file), alt: str(props.alt) ?? str(props.file) ?? 'image', width: num(props.width), height: num(props.height) };
            default:
                return undefined;
        }
    };
    const root = element(document.root, 0);
    return root ? { ...(fallback ? { fallback } : {}), root } : (fallback ? { fallback } : {});
}

function parseLegacy(document: Rec): Parsed {
    const elements = asRecord(document.elements);
    if (!elements) return {};
    const texts: string[] = [];
    const collect = (node: Rec, depth: number): void => {
        if (depth > 8 || texts.length >= 30) return;
        if (typeof node.text === 'string' && node.text.length > 0) {
            texts.push(node.text);
            return;
        }
        const props = asRecord(node.props);
        if (typeof props?.text === 'string' && props.text.length > 0) {
            texts.push(props.text);
            return;
        }
        const child = asRecord(node.children);
        if (child) for (const value of Object.values(child)) {
            const record = asRecord(value);
            if (record) collect(record, depth + 1);
        }
    };
    const rootKey = str(document.root);
    if (rootKey && elements[rootKey]) {
        const root = asRecord(elements[rootKey]);
        if (root) collect(root, 0);
    } else {
        for (const raw of Object.values(elements)) {
            const record = asRecord(raw);
            if (record) collect(record, 0);
        }
    }
    if (texts.length === 0) {
        return { root: { type: 'opaque', key: 'legacy', text: JSON.stringify(document).slice(0, 300) } };
    }
    return { root: { type: 'legacy', key: 'legacy', texts } };
}

function parseDocument(document: Rec): Parsed {
    const compiled = parseCompiled(document);
    if (compiled.root || compiled.fallback) return compiled;
    return parseLegacy(document);
}

function toneColor(tone: Tone | undefined, theme: { colors: Record<string, any> }): string {
    switch (tone) {
        case 'accent': return theme.colors.textLink;
        case 'success': return '#34C759';
        case 'warning': return '#FF9500';
        case 'danger': return theme.colors.textDestructive;
        case 'muted': case 'neutral': return theme.colors.textSecondary;
        default: return theme.colors.textSecondary;
    }
}

const GAP_SIZE: Record<string, number> = {
    none: 0, inline: 4, tight: 4, related: 6, labeled: 6, heading: 10, items: 8, blocks: 12,
};

function iconName(name: string | undefined): React.ComponentProps<typeof Ionicons>['name'] {
    switch (name) {
        case 'check': return 'checkmark-circle-outline';
        case 'x': return 'close-circle-outline';
        case 'alert': return 'warning-outline';
        case 'info': return 'information-circle-outline';
        case 'clock': return 'time-outline';
        case 'calendar': return 'calendar-outline';
        case 'user': return 'person-outline';
        case 'users': return 'people-outline';
        case 'file': return 'document-outline';
        case 'folder': return 'folder-outline';
        case 'code': return 'code-slash-outline';
        case 'terminal': return 'terminal-outline';
        case 'git-branch': return 'git-branch-outline';
        case 'git-commit': return 'git-commit-outline';
        case 'git-pull-request': return 'git-pull-request-outline';
        case 'link': case 'arrow-up-right': return 'open-outline';
        case 'search': return 'search-outline';
        case 'star': return 'star-outline';
        case 'heart': return 'heart-outline';
        case 'download': return 'download-outline';
        case 'upload': return 'cloud-upload-outline';
        case 'play': return 'play-outline';
        case 'pause': return 'pause-outline';
        case 'image': return 'image-outline';
        case 'chart': return 'stats-chart-outline';
        case 'globe': return 'globe-outline';
        case 'bolt': return 'flash-outline';
        case 'bug': return 'bug-outline';
        case 'lock': return 'lock-closed-outline';
        case 'sparkles': return 'sparkles-outline';
        case 'arrow-right': return 'arrow-forward-outline';
        case 'arrow-up': return 'arrow-up-outline';
        case 'arrow-down': return 'arrow-down-outline';
        case 'chevron-right': return 'chevron-forward-outline';
        case 'copy': return 'copy-outline';
        case 'dollar': return 'cash-outline';
        case 'map-pin': return 'location-outline';
        default: return 'ellipse-outline';
    }
}

export const HappyHarnessGenUi = React.memo(function HappyHarnessGenUi(props: {
    document: Rec;
    expanded: boolean;
    sessionId?: string;
}) {
    const parsed = React.useMemo(() => parseDocument(props.document), [props.document]);
    if (!parsed.root) {
        return parsed.fallback ? <Text style={styles.fallback}>{parsed.fallback}</Text> : null;
    }
    return <GenUiNodeView node={parsed.root} expanded={props.expanded} sessionId={props.sessionId} depth={0} />;
});

function GenUiNodeView(props: {
    node: Node;
    expanded: boolean;
    sessionId?: string;
    depth: number;
}) {
    const { theme } = useUnistyles();
    const node = props.node;
    if (props.depth > 24) return null;
    const child = (item: Node, index: number) => (
        <GenUiNodeView key={`${item.key}:${index}`} node={item} expanded={props.expanded} sessionId={props.sessionId} depth={props.depth + 1} />
    );
    const act = async (action: Action | undefined): Promise<void> => {
        if (!action) return;
        if (action.type === 'message' && 'text' in action && props.sessionId) {
            await sync.sendMessage(props.sessionId, action.text);
            return;
        }
        if (action.type === 'open' && 'url' in action) {
            await openExternalUrl(action.url);
            return;
        }
        if (action.type === 'copy' && 'text' in action) {
            const Clipboard = await import('expo-clipboard');
            await Clipboard.setStringAsync(action.text);
        }
    };
    switch (node.type) {
        case 'box': {
            const isRow = node.direction === 'row';
            const roleStyle: any = node.role === 'card'
                ? { borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.divider, borderRadius: 10, padding: 10, backgroundColor: theme.colors.surface }
                : node.role === 'notice'
                    ? { borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.divider, borderRadius: 8, padding: 8, backgroundColor: theme.colors.surfaceHigh }
                    : node.role === 'section' || node.role === 'item' || node.role === 'record' || node.role === 'tile'
                        ? { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.divider, paddingVertical: 4 }
                        : node.role === 'header' || node.role === 'actions'
                            ? { flexDirection: isRow ? 'row' : 'column', alignItems: node.role === 'actions' ? 'flex-start' : undefined }
                            : null;
            return (
                <View
                    style={[
                        {
                            flexDirection: isRow ? 'row' : 'column',
                            gap: GAP_SIZE[node.gap] ?? 0,
                            alignItems: node.align === 'start' ? 'flex-start' : node.align === 'end' ? 'flex-end' : node.align as any,
                            justifyContent: node.justify === 'between' ? 'space-between' : node.justify === 'end' ? 'flex-end' : 'flex-start',
                            flexWrap: isRow && node.role === 'actions' ? 'wrap' : 'nowrap',
                        },
                        roleStyle,
                    ]}
                >
                    {node.children.map(child)}
                </View>
            );
        }
        case 'grid': {
            const rows: Node[][] = [];
            for (let index = 0; index < node.children.length; index += node.columns) {
                rows.push(node.children.slice(index, index + node.columns));
            }
            return (
                <View style={{ gap: 4 }}>
                    {rows.map((row, rowIndex) => (
                        <View key={rowIndex} style={{ flexDirection: 'row', gap: 8, alignItems: 'flex-start' }}>
                            {row.map((item, colIndex) => (
                                <View key={`${item.key}:${colIndex}`} style={{ flex: 1, minWidth: 0 }}>
                                    {child(item, colIndex)}
                                </View>
                            ))}
                        </View>
                    ))}
                </View>
            );
        }
        case 'scroll': {
            const horizontal = node.shape === 'landscape' && node.children.length > 1;
            const content = (
                <View style={{ flexDirection: horizontal ? 'row' : 'column', gap: 8, alignItems: 'stretch' }}>
                    {node.children.map(child)}
                </View>
            );
            return horizontal
                ? <ScrollView horizontal showsHorizontalScrollIndicator={false}>{content}</ScrollView>
                : content;
        }
        case 'switch':
            return node.regular
                ? <GenUiNodeView node={node.regular} expanded={props.expanded} sessionId={props.sessionId} depth={props.depth + 1} />
                : node.compact
                    ? <GenUiNodeView node={node.compact} expanded={props.expanded} sessionId={props.sessionId} depth={props.depth + 1} />
                    : null;
        case 'text': {
            const roleStyle = textRoleStyle(node.role);
            const numberLines = node.overflow === 'truncate' ? 1 : node.overflow === 'clamp' ? (props.expanded ? 8 : 3) : undefined;
            return (
                <Text
                    numberOfLines={numberLines}
                    style={[
                        roleStyle,
                        {
                            color: node.tone ? toneColor(node.tone, theme) : (roleStyle.color ?? theme.colors.text),
                            textAlign: node.align === 'end' ? 'right' : 'left',
                        },
                    ]}
                >
                    {node.spans.map((span, index) => (
                        <Text
                            key={index}
                            onPress={span.link ? () => { void openExternalUrl(span.link!); } : undefined}
                            style={[
                                span.strong ? styles.strong : null,
                                span.emphasis ? styles.emphasis : null,
                                span.code ? [styles.inlineCode, { backgroundColor: theme.colors.surfaceHigh }] : null,
                                span.link ? { color: theme.colors.textLink, textDecorationLine: 'underline' } : null,
                            ]}
                        >
                            {span.text}
                        </Text>
                    ))}
                </Text>
            );
        }
        case 'icon':
            return <Ionicons name={iconName(node.name)} size={16} color={toneColor(node.tone, theme)} />;
        case 'pill':
            return (
                <View style={[styles.pill, { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider }]}>
                    {node.icon ? <Ionicons name={iconName(node.icon)} size={12} color={toneColor(node.tone, theme)} /> : null}
                    <Text style={[styles.pillText, { color: toneColor(node.tone, theme) }]}>{node.text}</Text>
                </View>
            );
        case 'button': {
            const primary = node.variant === 'primary';
            const disabled = !node.action || node.action.type === 'tool';
            return (
                <Pressable
                    testID={`happy-harness-gen-ui-button-${node.key}`}
                    accessibilityRole="button"
                    disabled={disabled}
                    onPress={() => { void act(node.action); }}
                    style={({ pressed }) => [
                        styles.button,
                        primary
                            ? { backgroundColor: theme.colors.button.primary.background }
                            : { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider, borderWidth: StyleSheet.hairlineWidth },
                        { opacity: disabled ? 0.45 : pressed ? 0.75 : 1 },
                    ]}
                >
                    {node.icon ? (
                        <Ionicons name={iconName(node.icon)} size={13} color={primary ? theme.colors.button.primary.tint : theme.colors.text} />
                    ) : null}
                    <Text style={[styles.buttonText, { color: primary ? theme.colors.button.primary.tint : theme.colors.text }]}>{node.label}</Text>
                </Pressable>
            );
        }
        case 'press': {
            const disabled = !node.action || node.action.type === 'tool';
            if (disabled) return <View style={{ gap: 4 }}>{node.children.map(child)}</View>;
            return (
                <Pressable onPress={() => { void act(node.action); }} style={({ pressed }) => ({ gap: 4, opacity: pressed ? 0.7 : 1 })}>
                    {node.children.map(child)}
                </Pressable>
            );
        }
        case 'bar':
            return (
                <View style={[styles.barTrack, { backgroundColor: theme.colors.surfaceHigh }]}>
                    <View style={[styles.barFill, { width: `${Math.round(node.value * 100)}%`, backgroundColor: toneColor(node.tone, theme) }]} />
                </View>
            );
        case 'marker': {
            const color = node.status === 'done' ? '#34C759' : node.status === 'failed' ? theme.colors.textDestructive : node.status === 'active' ? theme.colors.textLink : theme.colors.textSecondary;
            return (
                <View style={styles.marker}>
                    <View style={[styles.markerDot, { backgroundColor: color }]}>
                        {node.status === 'done' ? <Ionicons name="checkmark" size={9} color="#fff" /> : null}
                        {node.status === 'failed' ? <Ionicons name="close" size={9} color="#fff" /> : null}
                    </View>
                    {node.rail ? <View style={[styles.markerRail, { backgroundColor: theme.colors.divider }]} /> : null}
                </View>
            );
        }
        case 'spark': {
            const max = Math.max(1, ...node.values.map((value) => Math.abs(value)));
            return (
                <View style={styles.spark}>
                    {node.values.slice(-24).map((value, index) => (
                        <View key={index} style={[styles.sparkBar, { height: Math.max(2, Math.abs(value) / max * 20), backgroundColor: toneColor(node.tone, theme) }]} />
                    ))}
                </View>
            );
        }
        case 'plot':
            return (
                <View style={{ gap: 3 }}>
                    {node.summary ? <Text style={[styles.detail, { color: theme.colors.text }]}>{node.summary}</Text> : null}
                    {node.legend.map((item, index) => (
                        <View key={index} style={styles.legendRow}>
                            <View style={[styles.legendDot, { backgroundColor: theme.colors.textSecondary }]} />
                            <Text style={[styles.detail, { color: theme.colors.text }]} numberOfLines={1}>{item.label}</Text>
                            {item.value || item.share ? (
                                <Text style={[styles.detail, { color: theme.colors.textSecondary }]}>{[item.value, item.share].filter(Boolean).join(' · ')}</Text>
                            ) : null}
                        </View>
                    ))}
                </View>
            );
        case 'code': {
            const lines = node.text.split(/\r?\n/);
            const shown = props.expanded ? lines : lines.slice(0, 12);
            return (
                <View style={[styles.codeBlock, { backgroundColor: theme.colors.surface, borderColor: theme.colors.divider }]}>
                    {node.title || node.language ? (
                        <Text style={[styles.codeTitle, { color: theme.colors.textSecondary }]}>
                            {[node.title, node.language].filter(Boolean).join(' · ')}
                        </Text>
                    ) : null}
                    {shown.map((line, index) => (
                        <Text key={index} style={[styles.codeText, { color: theme.colors.text }]}>{line || ' '}</Text>
                    ))}
                    {!props.expanded && lines.length > shown.length ? (
                        <Text style={[styles.detail, { color: theme.colors.textSecondary }]}>…</Text>
                    ) : null}
                </View>
            );
        }
        case 'image':
            return (
                <View style={[styles.imagePlaceholder, { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider }]}>
                    <Ionicons name="image-outline" size={20} color={theme.colors.textSecondary} />
                    <Text style={[styles.detail, { color: theme.colors.textSecondary }]} numberOfLines={1}>{node.alt}</Text>
                </View>
            );
        case 'legacy':
            return (
                <View style={{ gap: 4 }}>
                    {node.texts.map((text, index) => (
                        <Text key={index} style={[styles.body, { color: theme.colors.text }]}>{text}</Text>
                    ))}
                </View>
            );
        case 'opaque':
            return <Text style={[styles.codeText, { color: theme.colors.textSecondary }]}>{node.text}</Text>;
    }
}

function textRoleStyle(role: string): any {
    switch (role) {
        case 'title': return { fontSize: 18, lineHeight: 24, ...Typography.ui('semiBold') };
        case 'subtitle': return { fontSize: 14, lineHeight: 19, ...Typography.ui('medium') };
        case 'heading': return { fontSize: 16, lineHeight: 21, ...Typography.ui('semiBold') };
        case 'prompt': return { fontSize: 14, lineHeight: 20, ...Typography.ui('medium') };
        case 'note': return { fontSize: 12, lineHeight: 16, ...Typography.ui('regular') };
        case 'label': return { fontSize: 11, lineHeight: 14, letterSpacing: 0.4, textTransform: 'uppercase', ...Typography.ui('medium') };
        case 'value': return { fontSize: 14, lineHeight: 19, ...Typography.ui('medium') };
        case 'delta': return { fontSize: 12, lineHeight: 16, ...Typography.mono('semiBold') };
        case 'item': return { fontSize: 14, lineHeight: 19, ...Typography.ui('medium') };
        case 'detail': return { fontSize: 12, lineHeight: 16, ...Typography.ui('regular') };
        case 'trailing': case 'ordinal': case 'column': return { fontSize: 12, lineHeight: 16, ...Typography.ui('regular') };
        case 'rowhead': return { fontSize: 12, lineHeight: 16, ...Typography.ui('medium') };
        case 'cell': return { fontSize: 13, lineHeight: 18, ...Typography.ui('regular') };
        case 'number': return { fontSize: 13, lineHeight: 18, ...Typography.mono('semiBold') };
        default: return { fontSize: 14, lineHeight: 20, ...Typography.ui('regular') };
    }
}

const styles = StyleSheet.create((theme) => ({
    fallback: { fontSize: 13, lineHeight: 18, color: theme.colors.textSecondary, ...Typography.ui('regular') },
    body: { fontSize: 14, lineHeight: 20, ...Typography.ui('regular') },
    detail: { fontSize: 12, lineHeight: 16, ...Typography.ui('regular') },
    strong: { fontWeight: '600' },
    emphasis: { fontStyle: 'italic' },
    inlineCode: { fontFamily: Typography.mono().fontFamily, fontSize: 13 },
    pill: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
    pillText: { fontSize: 11, lineHeight: 14, ...Typography.ui('semiBold') },
    button: { alignSelf: 'flex-start', flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 12, paddingVertical: 7, borderRadius: 8, minHeight: 32 },
    buttonText: { fontSize: 13, ...Typography.ui('medium') },
    barTrack: { width: '100%', height: 6, borderRadius: 3, overflow: 'hidden' },
    barFill: { height: '100%', borderRadius: 3 },
    marker: { alignItems: 'center', justifyContent: 'center', width: 18 },
    markerDot: { width: 14, height: 14, borderRadius: 7, alignItems: 'center', justifyContent: 'center' },
    markerRail: { width: 1, flex: 1, minHeight: 8 },
    spark: { flexDirection: 'row', alignItems: 'flex-end', gap: 2, height: 22 },
    sparkBar: { width: 3, borderRadius: 1 },
    legendRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    legendDot: { width: 8, height: 8, borderRadius: 4 },
    codeBlock: { padding: 8, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, gap: 2 },
    codeTitle: { fontSize: 11, lineHeight: 15, marginBottom: 2, ...Typography.ui('medium') },
    codeText: { fontSize: 12, lineHeight: 18, ...Typography.mono('regular') },
    imagePlaceholder: { height: 96, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center', gap: 4, padding: 8 },
}));
