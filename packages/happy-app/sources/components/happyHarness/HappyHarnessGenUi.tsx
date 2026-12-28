import * as React from 'react';
import { Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { Image } from 'expo-image';
import Svg, { Circle, Line, Path, Rect, Text as SvgText } from 'react-native-svg';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { openExternalUrl } from '@/utils/openExternalUrl';
import { sync } from '@/sync/sync';
import { genUiActionEnabled } from './genUiActions';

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

type PlotSeries = { name: string; values: Array<number | null>; labels?: Array<string | null>; color?: unknown };
type PlotSlice = { label: string; value: number; color?: unknown };
type PlotAxis = { min: number; max: number; ticks: Array<{ value: number; label: string }> };

type Node =
    | { type: 'box'; key: string; direction: 'column' | 'row'; role: string; gap: string; tone?: Tone; align: string; justify: string; equal: boolean; wrap: boolean; divide: string; leading: string; grow: boolean; children: Node[] }
    | { type: 'grid'; key: string; columns: number; columnAlign: string[]; density: string; divide: boolean; header: boolean; children: Node[] }
    | { type: 'scroll'; key: string; shape: string; children: Node[] }
    | { type: 'switch'; key: string; compact?: Node; regular?: Node }
    | { type: 'text'; key: string; spans: Span[]; role: string; tone?: Tone; overflow: string; align: string; fixed: boolean }
    | { type: 'icon'; key: string; name: string; tone: Tone }
    | { type: 'pill'; key: string; text: string; tone: Tone; icon?: string }
    | { type: 'button'; key: string; label: string; action?: Action; icon?: string; variant: string; tone: Tone; group?: string }
    | { type: 'press'; key: string; action?: Action; role: string; group?: string; children: Node[] }
    | { type: 'bar'; key: string; value: number; tone: Tone }
    | { type: 'marker'; key: string; status: string; rail: boolean }
    | { type: 'spark'; key: string; values: number[]; tone: Tone }
    | { type: 'plot'; key: string; summary: string; kind: string; x: string[]; y?: PlotAxis; series: PlotSeries[]; stacked: boolean; slices: PlotSlice[]; center?: { value: string; label: string }; legend: Array<{ label: string; color?: unknown; value?: string; share?: string }> }
    | { type: 'code'; key: string; text: string; language?: string; title?: string }
    | { type: 'image'; key: string; file?: string; src?: string; alt: string; width?: number; height?: number; shape: string; role: string }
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
                    equal: props.equal === true,
                    wrap: props.wrap === true,
                    divide: oneOf(props.divide, ['none', 'full', 'inset'] as const, 'none'),
                    leading: oneOf(props.leading, ['none', 'icon', 'thumb', 'number'] as const, 'none'),
                    grow: props.grow === true,
                    children: children(),
                };
            case 'grid': {
                const rawColumns = Array.isArray(props.columns) ? props.columns : [];
                const columnAlign = rawColumns.map((raw) => {
                    const col = asRecord(raw);
                    return col?.align === 'end' ? 'end' : 'start';
                });
                return {
                    type: 'grid', key,
                    columns: Math.max(1, Math.min(6, rawColumns.length || 2)),
                    columnAlign,
                    density: oneOf(props.density, ['table', 'pairs'] as const, 'table'),
                    divide: props.divide === true,
                    header: props.header === true,
                    children: children(),
                };
            }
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
                    tone: str(props.tone) ?? 'neutral',
                    ...(str(props.group) ? { group: str(props.group) } : {}),
                };
            }
            case 'press':
                return {
                    type: 'press', key,
                    ...(parseAction(props.action) ? { action: parseAction(props.action) } : {}),
                    role: oneOf(props.role, ['plain', 'item', 'tile'] as const, 'plain'),
                    ...(str(props.group) ? { group: str(props.group) } : {}),
                    children: children(),
                };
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
                const series = arr(props.series).flatMap((raw) => {
                    const item = asRecord(raw);
                    if (!item) return [];
                    return [{
                        name: str(item.name) ?? '',
                        values: arr(item.values).map((value) => typeof value === 'number' && Number.isFinite(value) ? value : null),
                        ...(Array.isArray(item.labels) ? { labels: item.labels.map((label) => typeof label === 'string' ? label : null) } : {}),
                        ...(item.color !== undefined ? { color: item.color } : {}),
                    }];
                });
                const slices = arr(props.slices).flatMap((raw) => {
                    const item = asRecord(raw);
                    const label = str(item?.label);
                    const value = num(item?.value);
                    return label && value !== undefined ? [{ label, value, ...(item?.color !== undefined ? { color: item.color } : {}) }] : [];
                });
                const rawY = asRecord(props.y);
                const y = rawY && num(rawY.min) !== undefined && num(rawY.max) !== undefined
                    ? {
                        min: num(rawY.min)!,
                        max: num(rawY.max)!,
                        ticks: arr(rawY.ticks).flatMap((raw) => {
                            const tick = asRecord(raw);
                            const value = num(tick?.value);
                            return value !== undefined ? [{ value, label: str(tick?.label) ?? String(value) }] : [];
                        }),
                    }
                    : undefined;
                const rawCenter = asRecord(props.center);
                const center = rawCenter && str(rawCenter.value) ? { value: str(rawCenter.value)!, label: str(rawCenter.label) ?? '' } : undefined;
                return {
                    type: 'plot', key, summary: str(props.summary) ?? '', legend,
                    kind: oneOf(props.kind, ['line', 'area', 'bar', 'donut'] as const, 'bar'),
                    x: arr(props.x).map((value) => typeof value === 'string' ? value : String(value ?? '')),
                    ...(y ? { y } : {}),
                    series, stacked: props.stacked === true, slices,
                    ...(center ? { center } : {}),
                };
            }
            case 'code': {
                const text = typeof props.text === 'string' ? props.text : undefined;
                return text !== undefined ? { type: 'code', key, text, language: str(props.language), title: str(props.title) } : undefined;
            }
            case 'image': {
                const source = str(props.src) ?? str(props.url) ?? (typeof props.data === 'string' && typeof props.mimeType === 'string' ? `data:${props.mimeType};base64,${props.data}` : undefined);
                return {
                    type: 'image', key, file: str(props.file), ...(source ? { src: source } : {}),
                    alt: str(props.alt) ?? str(props.file) ?? 'image', width: num(props.width), height: num(props.height),
                    shape: oneOf(props.shape, ['landscape', 'square', 'portrait'] as const, 'landscape'),
                    role: oneOf(props.role, ['figure', 'tile', 'thumb', 'cover'] as const, 'figure'),
                };
            }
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

const PLOT_PALETTE = ['#0A84FF', '#34C759', '#FF9F0A', '#AF52DE', '#FF453A', '#30D5C8', '#FFD60A', '#5856D6', '#FF375F', '#64D2FF'];
const PLOT_COLOR_NAMES: Record<string, string> = {
    red: '#FF453A', orange: '#FF9F0A', yellow: '#FFD60A', green: '#34C759', teal: '#30D5C8', cyan: '#64D2FF',
    blue: '#0A84FF', indigo: '#5E5CE6', purple: '#AF52DE', pink: '#FF375F', brown: '#A2845E', gray: '#8E8E93',
};

function plotColor(color: unknown, theme: { colors: Record<string, any> }, fallbackIndex: number): string {
    if (typeof color === 'number' && Number.isFinite(color)) {
        const index = Math.max(0, Math.trunc(color) - 1) % PLOT_PALETTE.length;
        return PLOT_PALETTE[index]!;
    }
    if (typeof color === 'string') {
        if (color === 'muted' || color === 'neutral') return theme.colors.textSecondary;
        if (color === 'accent') return theme.colors.textLink;
        if (color === 'success') return '#34C759';
        if (color === 'warning') return '#FF9500';
        if (color === 'danger') return theme.colors.textDestructive;
        if (PLOT_COLOR_NAMES[color]) return PLOT_COLOR_NAMES[color]!;
        if (/^(?:#|rgb|hsl)/i.test(color)) return color;
    }
    return PLOT_PALETTE[fallbackIndex % PLOT_PALETTE.length]!;
}

function GenUiPlotView(props: {
    node: Extract<Node, { type: 'plot' }>;
    theme: { colors: Record<string, any> };
}) {
    const node = props.node;
    const theme = props.theme;
    const [width, setWidth] = React.useState(0);
    const height = width >= 560 ? Math.round(width / 2) : Math.round(width * 10 / 16);
    const categories = Math.max(1, node.x.length, ...node.series.map((series) => series.values.length));
    const values: number[] = [];
    for (const series of node.series) for (const value of series.values) if (value !== null) values.push(value);
    for (const slice of node.slices) values.push(slice.value);
    const axis = node.y ?? {
        min: Math.min(0, ...values),
        max: Math.max(1, ...values),
        ticks: [0, 0.5, 1].map((ratio) => {
            const min = Math.min(0, ...values);
            const max = Math.max(1, ...values);
            const value = min + (max - min) * ratio;
            return { value, label: value >= 1000 ? `${Math.round(value / 100) / 10}k` : String(Math.round(value * 10) / 10) };
        }),
    };
    const top = 8;
    const bottom = height - 26;
    const left = 38;
    const right = Math.max(left + 1, width - 8);
    const band = (right - left) / categories;
    const yScale = (value: number): number => bottom - ((value - axis.min) / Math.max(1e-9, axis.max - axis.min)) * (bottom - top);
    const baseline = Math.max(axis.min, Math.min(0, axis.max));
    const legend = node.legend.length > 0
        ? node.legend
        : node.slices.map((slice) => ({ label: slice.label, color: slice.color, value: String(slice.value), share: undefined }));

    const cartesian = () => {
        if (node.kind === 'donut' && node.slices.length > 0) {
            const radius = Math.max(20, Math.min(width, height) * 0.34);
            const cx = width / 2;
            const cy = height / 2;
            const circumference = 2 * Math.PI * radius;
            const total = Math.max(1e-9, node.slices.reduce((sum, slice) => sum + Math.max(0, slice.value), 0));
            let offset = 0;
            return (
                <>
                    {node.slices.map((slice, index) => {
                        const ratio = Math.max(0, slice.value) / total;
                        const dash = ratio * circumference;
                        const element = (
                            <Circle
                                key={index}
                                cx={cx}
                                cy={cy}
                                r={radius}
                                stroke={plotColor(slice.color, theme, index)}
                                strokeWidth={Math.max(12, radius * 0.34)}
                                fill="none"
                                strokeDasharray={`${dash} ${Math.max(0, circumference - dash)}`}
                                strokeDashoffset={-offset}
                            />
                        );
                        offset += dash;
                        return element;
                    })}
                </>
            );
        }
        const parts: React.ReactNode[] = [];
        for (const [index, tick] of axis.ticks.entries()) {
            const y = Math.round(yScale(tick.value)) + 0.5;
            parts.push(
                <Line key={`grid-${index}`} x1={left} x2={right} y1={y} y2={y} stroke={theme.colors.divider} strokeWidth={1} />,
                <SvgText key={`tick-${index}`} x={left - 6} y={y + 3} fontSize={10} fill={theme.colors.textSecondary} textAnchor="end">{tick.label}</SvgText>,
            );
        }
        if (node.kind === 'bar') {
            const group = Math.min(band * 0.64, 96);
            const columns = node.stacked ? 1 : Math.max(1, node.series.length);
            const gap = columns > 1 ? 3 : 0;
            const barWidth = Math.max(2, (group - gap * (columns - 1)) / columns);
            for (let index = 0; index < categories; index += 1) {
                let positive = baseline;
                let negative = baseline;
                node.series.forEach((series, seriesIndex) => {
                    const value = series.values[index];
                    if (value === null || value === undefined) return;
                    const from = node.stacked ? (value >= 0 ? positive : negative) : baseline;
                    const to = node.stacked ? from + value : value;
                    if (node.stacked) {
                        if (value >= 0) positive = to;
                        else negative = to;
                    }
                    const x = left + band * index + (band - group) / 2 + (node.stacked ? 0 : seriesIndex * (barWidth + gap));
                    const y0 = yScale(from);
                    const y1 = yScale(to);
                    parts.push(
                        <Rect
                            key={`bar-${seriesIndex}-${index}`}
                            x={x}
                            y={Math.min(y0, y1)}
                            width={node.stacked ? group : barWidth}
                            height={Math.max(1, Math.abs(y1 - y0))}
                            rx={2}
                            fill={plotColor(series.color, theme, seriesIndex)}
                        />,
                    );
                });
            }
        } else {
            const base = Array.from({ length: categories }, () => baseline);
            node.series.forEach((series, seriesIndex) => {
                const color = plotColor(series.color, theme, seriesIndex);
                let run: Array<{ x: number; y: number; from: number }> = [];
                const flush = () => {
                    if (run.length === 0) return;
                    const path = run.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x},${point.y}`).join(' ');
                    if (node.kind === 'area' && run.length > 1) {
                        const floor = [...run].reverse().map((point) => `L${point.x},${yScale(point.from)}`).join(' ');
                        parts.push(<Path key={`area-${seriesIndex}-${run.length}`} d={`${path} ${floor} Z`} fill={color} fillOpacity={0.22} />);
                    }
                    parts.push(<Path key={`line-${seriesIndex}-${run.length}`} d={path} stroke={color} strokeWidth={2} fill="none" />);
                    if (node.kind === 'line' || run.length === 1) {
                        run.forEach((point, pointIndex) => parts.push(<Circle key={`point-${seriesIndex}-${run.length}-${pointIndex}`} cx={point.x} cy={point.y} r={3} fill={color} />));
                    }
                    run = [];
                };
                for (let index = 0; index < categories; index += 1) {
                    const value = series.values[index];
                    if (value === null || value === undefined) {
                        flush();
                        continue;
                    }
                    const from = node.stacked ? (base[index] ?? baseline) : baseline;
                    const to = node.stacked ? from + value : value;
                    if (node.stacked) base[index] = to;
                    run.push({ x: left + band * (index + 0.5), y: yScale(to), from });
                }
                flush();
            });
        }
        for (let index = 0; index < categories; index += 1) {
            const label = node.x[index];
            if (!label) continue;
            parts.push(
                <SvgText key={`x-${index}`} x={left + band * (index + 0.5)} y={height - 8} fontSize={10} fill={theme.colors.textSecondary} textAnchor="middle">
                    {label.length > 9 ? `${label.slice(0, 8)}…` : label}
                </SvgText>,
            );
        }
        return parts;
    };

    return (
        <View
            testID={`happy-harness-gen-ui-plot-${node.kind}`}
            accessibilityRole="image"
            accessibilityLabel={node.summary || undefined}
            style={{ gap: 6 }}
        >
            <View
                style={[styles.plotFrame, { backgroundColor: theme.colors.surface, borderColor: theme.colors.divider }]}
                onLayout={(event) => setWidth(Math.floor(event.nativeEvent.layout.width))}
            >
                {width > 0 ? (
                    <View style={{ position: 'relative' }}>
                        <Svg width={width} height={height}>{cartesian()}</Svg>
                        {node.kind === 'donut' && node.center ? (
                            <View pointerEvents="none" style={styles.plotCenter}>
                                <Text style={[styles.plotCenterValue, { color: theme.colors.text }]}>{node.center.value}</Text>
                                <Text style={[styles.detail, { color: theme.colors.textSecondary }]}>{node.center.label}</Text>
                            </View>
                        ) : null}
                    </View>
                ) : (
                    <View style={{ height: 180 }} />
                )}
            </View>
            {node.summary ? <Text style={[styles.detail, { color: theme.colors.text }]}>{node.summary}</Text> : null}
            {legend.length > 0 ? (
                <View style={styles.plotLegend}>
                    {legend.map((item, index) => (
                        <View key={index} style={styles.legendRow}>
                            <View style={[styles.legendDot, { backgroundColor: plotColor(item.color, theme, index) }]} />
                            <Text style={[styles.detail, { color: theme.colors.text }]} numberOfLines={1}>{item.label}</Text>
                            {item.value || item.share ? (
                                <Text style={[styles.detail, { color: theme.colors.textSecondary }]}>{[item.value, item.share].filter(Boolean).join(' · ')}</Text>
                            ) : null}
                        </View>
                    ))}
                </View>
            ) : null}
        </View>
    );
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
    const actionAllowed = (action: Action | undefined): boolean => (
        genUiActionEnabled(action, { sessionId: props.sessionId })
    );
    const act = async (action: Action | undefined): Promise<void> => {
        if (!action || !actionAllowed(action)) return;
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
            const children = node.children.flatMap((item, index) => {
                const content = node.equal || node.grow ? (
                    <View key={`${item.key}:${index}`} style={{ flex: node.equal ? 1 : undefined, flexGrow: node.grow ? 1 : undefined, minWidth: 0 }}>
                        <GenUiNodeView node={item} expanded={props.expanded} sessionId={props.sessionId} depth={props.depth + 1} />
                    </View>
                ) : child(item, index);
                if (index === 0 || node.divide === 'none') return [content];
                const divider = (
                    <View
                        key={`divide:${index}`}
                        style={isRow
                            ? { width: StyleSheet.hairlineWidth, alignSelf: node.divide === 'full' ? 'stretch' : 'center', backgroundColor: theme.colors.divider }
                            : { height: StyleSheet.hairlineWidth, alignSelf: node.divide === 'full' ? 'stretch' : 'center', marginHorizontal: node.divide === 'inset' ? 6 : 0, backgroundColor: theme.colors.divider }}
                    />
                );
                return [divider, content];
            });
            return (
                <View
                    style={[
                        {
                            flexDirection: isRow ? 'row' : 'column',
                            gap: GAP_SIZE[node.gap] ?? 0,
                            alignItems: node.align === 'start' ? 'flex-start' : node.align === 'end' ? 'flex-end' : node.align === 'baseline' ? 'baseline' : node.align as any,
                            justifyContent: node.justify === 'between' ? 'space-between' : node.justify === 'end' ? 'flex-end' : 'flex-start',
                            flexWrap: node.wrap || (isRow && node.role === 'actions') ? 'wrap' : 'nowrap',
                            flexGrow: node.grow ? 1 : undefined,
                        },
                        roleStyle,
                    ]}
                >
                    {children}
                </View>
            );
        }
        case 'grid': {
            const rows: Node[][] = [];
            for (let index = 0; index < node.children.length; index += node.columns) {
                rows.push(node.children.slice(index, index + node.columns));
            }
            const gap = node.density === 'pairs' ? 12 : 5;
            return (
                <View style={{ gap }}>
                    {rows.map((row, rowIndex) => (
                        <View
                            key={rowIndex}
                            style={[
                                { flexDirection: 'row', gap: 8, alignItems: 'flex-start' },
                                rowIndex > 0 && node.divide ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.divider, paddingTop: gap } : null,
                            ]}
                        >
                            {row.map((item, colIndex) => (
                                <View
                                    key={`${item.key}:${colIndex}`}
                                    style={{
                                        flex: 1,
                                        minWidth: 0,
                                        alignItems: node.columnAlign[colIndex] === 'end' ? 'flex-end' : 'flex-start',
                                        opacity: node.header && rowIndex === 0 ? 0.72 : 1,
                                    }}
                                >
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
                            flexShrink: node.fixed ? 0 : undefined,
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
            const plain = node.variant === 'plain';
            const chip = node.variant === 'chip';
            const disabled = !actionAllowed(node.action);
            const tint = primary
                ? theme.colors.button.primary.tint
                : node.tone && node.tone !== 'neutral'
                    ? toneColor(node.tone, theme)
                    : theme.colors.text;
            return (
                <Pressable
                    testID={`happy-harness-gen-ui-button-${node.key}`}
                    accessibilityRole="button"
                    accessibilityState={{ disabled }}
                    disabled={disabled}
                    onPress={() => { void act(node.action); }}
                    style={({ pressed }) => [
                        styles.button,
                        primary
                            ? { backgroundColor: theme.colors.button.primary.background }
                            : plain
                                ? { backgroundColor: 'transparent', paddingHorizontal: 4 }
                                : chip
                                    ? { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider, borderWidth: StyleSheet.hairlineWidth, borderRadius: 999, paddingHorizontal: 10 }
                                    : { backgroundColor: theme.colors.surfaceHigh, borderColor: theme.colors.divider, borderWidth: StyleSheet.hairlineWidth },
                        { opacity: disabled ? 0.45 : pressed ? 0.75 : 1 },
                    ]}
                >
                    {node.icon ? <Ionicons name={iconName(node.icon)} size={13} color={tint} /> : null}
                    <Text style={[styles.buttonText, { color: tint }, plain ? { textDecorationLine: 'underline' as const } : null]}>{node.label}</Text>
                </Pressable>
            );
        }
        case 'press': {
            const disabled = !actionAllowed(node.action);
            const pressStyle = node.role === 'tile'
                ? { gap: 4, padding: 8, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.colors.divider, backgroundColor: theme.colors.surface }
                : node.role === 'item'
                    ? { gap: 4, paddingVertical: 4, borderRadius: 6 }
                    : { gap: 4 };
            if (disabled) return <View style={pressStyle}>{node.children.map(child)}</View>;
            return (
                <Pressable
                    accessibilityState={{ disabled: !actionAllowed(node.action) }}
                    disabled={!actionAllowed(node.action)}
                    onPress={() => { void act(node.action); }}
                    style={({ pressed }) => [pressStyle, { opacity: pressed ? 0.7 : 1 }]}
                >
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
            return <GenUiPlotView node={node} theme={theme} />;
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
            return node.src ? (
                <Image
                    source={{ uri: node.src }}
                    style={[
                        styles.genUiImage,
                        {
                            aspectRatio: node.width && node.height ? node.width / node.height : node.shape === 'square' ? 1 : node.shape === 'portrait' ? 0.75 : 16 / 9,
                            borderRadius: node.role === 'thumb' ? 6 : 10,
                            backgroundColor: theme.colors.surfaceHigh,
                        },
                    ]}
                    contentFit={node.role === 'cover' || node.role === 'tile' ? 'cover' : 'contain'}
                    accessibilityLabel={node.alt}
                />
            ) : (
                <View
                    style={[
                        styles.imagePlaceholder,
                        {
                            aspectRatio: node.width && node.height ? node.width / node.height : node.shape === 'square' ? 1 : node.shape === 'portrait' ? 0.75 : 16 / 9,
                            backgroundColor: theme.colors.surfaceHigh,
                            borderColor: theme.colors.divider,
                        },
                    ]}
                >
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
    imagePlaceholder: { minHeight: 96, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center', gap: 4, padding: 8 },
    genUiImage: { width: '100%', maxHeight: 280 },
    plotFrame: { borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden', minHeight: 180 },
    plotCenter: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
    plotCenterValue: { fontSize: 18, lineHeight: 23, ...Typography.ui('semiBold') },
    plotLegend: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
}));
