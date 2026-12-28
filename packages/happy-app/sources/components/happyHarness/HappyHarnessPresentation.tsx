import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { useRouter } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { AgentWirePresentation } from '@slopus/happy-wire';
import type { HappyHarnessToolCallMessage } from './adapter';
import { HappyHarnessGenUi } from './HappyHarnessGenUi';
import { HappyHarnessToolGlyph } from './HappyHarnessToolGlyph';
import { buildHappyHarnessToolWords, formatToolWordCount } from './toolWords';
import { toolTranslate } from './toolTranslate';
import { formatAttachmentSize } from '@/components/AttachmentPreviewModal';
import { DiffText } from '@/components/diff/DiffText';
import { diffLanguageForPath } from '@/components/diff/diffLanguage';
import { storage } from '@/sync/storage';
import { sessionFileHref } from '@/utils/filePathParam';
import { parseSessionFileReference } from '@/utils/sessionFileLinks';
import { openExternalUrl } from '@/utils/openExternalUrl';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

/**
 * Typed AgentWire presentation cards for the Happy Harness transcript.
 *
 * The official message model carries 11 typed presentations (plus retired opaque blocks).
 * This component renders each known type with its own structured body and falls back to the
 * adapted tool row for an unknown future presentation type.
 */
type RecordValue = Record<string, unknown>;

const KNOWN_PRESENTATION_TYPES = new Set([
    'exploration',
    'exec_command',
    'background_terminal_interaction',
    'file_diff',
    'search',
    'agent_spawn',
    'media',
    'gen_ui',
    'artifact',
    'page',
    'user_input',
]);

/** Whether this renderer has a dedicated view for the presentation type. */
export function supportsHappyHarnessPresentation(presentation: AgentWirePresentation | undefined): boolean {
    return !!presentation && KNOWN_PRESENTATION_TYPES.has(presentation.type);
}

function asRecord(value: unknown): RecordValue | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function truncate(text: string, max = 160): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

function genUiTextNodes(document: RecordValue | null, limit = 6): React.ReactNode[] {
  if (!document) return [];
  const elements = asRecord(document.elements);
  if (!elements) return [];
  const rootKey = asString(document.root);
  const keys = rootKey && elements[rootKey] !== undefined ? [rootKey] : Object.keys(elements);
  const nodes: React.ReactNode[] = [];
  const visit = (key: string, depth: number): void => {
    if (nodes.length >= limit || depth > 4) return;
    const node = asRecord(elements[key]);
    if (!node) return;
    const type = asString(node.type) ?? 'Node';
    const props = asRecord(node.props);
    if (type === 'Text' && typeof props?.text === 'string') {
      nodes.push(<Text key={`${key}-${nodes.length}`} style={styles.genUiText}>{props.text}</Text>);
      return;
    }
    const childKeys = Object.keys(elements).filter((candidate) => candidate !== key && candidate.startsWith(`${key}.`));
    if (childKeys.length > 0) {
      for (const child of childKeys) visit(child, depth + 1);
      return;
    }
    nodes.push(<Text key={`${key}-${nodes.length}`} style={styles.genUiNode}>{type}</Text>);
  };
  for (const key of keys) visit(key, 0);
  if (nodes.length === 0) {
    nodes.push(<Text key="empty" style={styles.genUiNode}>{truncate(JSON.stringify(document), 140)}</Text>);
  }
  return nodes;
}

function genUiTextPreview(document: RecordValue | null): string | null {
  if (!document) return null;
  const elements = asRecord(document.elements);
  if (!elements) return null;
  for (const raw of Object.values(elements)) {
    const node = asRecord(raw);
    if (node?.type === 'Text') {
      const text = asString(asRecord(node.props)?.text);
      if (text) return truncate(text);
    }
  }
  return null;
}

function operationIcon(kind: string | undefined): React.ComponentProps<typeof Ionicons>['name'] {
  if (kind === 'list') return 'folder-outline';
  if (kind === 'read') return 'document-text-outline';
  return 'search-outline';
}

function compiledGenUiPreview(document: RecordValue | null): string | null {
  if (!document || document.genuiRender !== 1) return null;
  const elements = asRecord(document.elements);
  const rootKey = asString(document.root);
  if (!elements || !rootKey) return null;
  const seen = new Set<string>();
  const visit = (key: unknown, depth: number): string | null => {
    if (typeof key !== 'string' || seen.has(key) || depth > 12) return null;
    seen.add(key);
    const node = asRecord(elements[key]);
    if (!node) return null;
    const props = asRecord(node.props) ?? {};
    if (node.type === 'text') {
      const spans = arrayOf(props.spans).map(asRecord).filter(Boolean) as RecordValue[];
      const text = spans.map((span) => asString(span.text) ?? '').join('').trim();
      if (text) return truncate(text);
    }
    const childKeys = Array.isArray(node.children) ? node.children : [];
    for (const child of childKeys) {
      const found = visit(child, depth + 1);
      if (found) return found;
    }
    const slots = asRecord(node.slots);
    if (slots) {
      for (const slot of Object.values(slots)) {
        const first = Array.isArray(slot) ? slot[0] : undefined;
        const found = visit(first, depth + 1);
        if (found) return found;
      }
    }
    if (typeof node.type === 'string' && node.type.toLowerCase() === 'text' && typeof props.text === 'string') {
      return truncate(props.text);
    }
    return null;
  };
  return visit(rootKey, 0);
}

function diffFileText(file: RecordValue): string {
  const path = asString(file.path) ?? 'file';
  const kind = asString(file.kind);
  const lines: string[] = [
    ...(kind === 'add' ? ['new file mode 100644'] : kind === 'delete' ? ['deleted file mode 100644'] : []),
    `--- ${kind === 'add' ? '/dev/null' : `a/${path}`}`,
    `+++ ${kind === 'delete' ? '/dev/null' : `b/${path}`}`,
  ];
  for (const rawHunk of arrayOf(file.hunks)) {
    const hunk = asRecord(rawHunk) ?? {};
    const hunkLines = arrayOf(hunk.lines).map(asRecord).filter(Boolean) as RecordValue[];
    const oldCount = hunkLines.filter((line) => asString(line.kind) !== 'add').length;
    const newCount = hunkLines.filter((line) => asString(line.kind) !== 'delete').length;
    lines.push(`@@ -${asNumber(hunk.oldStart) ?? 1},${oldCount} +${asNumber(hunk.newStart) ?? 1},${newCount} @@`);
    for (const line of hunkLines) {
      const lineKind = asString(line.kind);
      lines.push(`${lineKind === 'add' ? '+' : lineKind === 'delete' ? '-' : ' '}${asString(line.text) ?? ''}`);
    }
  }
  return lines.join('\n');
}

function formatMediaDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || ms < 0) return undefined;
  const seconds = Math.round(ms / 100) / 10;
  if (seconds < 60) return `${seconds.toFixed(seconds % 1 === 0 ? 0 : 1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

function MediaPlayer(props: { kind: 'video' | 'audio'; uri: string; height?: number }) {
  const [WebViewComp, setWebViewComp] = React.useState<any>(null);
  React.useEffect(() => {
    if (Platform.OS === 'web') return;
    let cancelled = false;
    import('react-native-webview')
      .then((module) => { if (!cancelled) setWebViewComp(() => module.WebView); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);
  const html = React.useMemo(() => {
    const tag = props.kind === 'video' ? 'video' : 'audio';
    const attrs = props.kind === 'video'
      ? 'playsinline controls style="width:100%;max-height:220px;border-radius:8px;background:#000"'
      : 'controls style="width:100%"';
    const escaped = props.uri.replace(/"/g, '&quot;');
    return `<html><body style="margin:0;background:transparent"><${tag} ${attrs} src="${escaped}"></${tag}></body></html>`;
  }, [props.kind, props.uri]);
  if (Platform.OS === 'web') {
    return React.createElement(props.kind, {
      src: props.uri,
      controls: true,
      playsInline: true,
      style: props.kind === 'video'
        ? { width: '100%', maxHeight: props.height ?? 220, borderRadius: 8, background: '#000' }
        : { width: '100%' },
    });
  }
  if (!WebViewComp) {
    return (
      <View style={[styles.mediaThumb, { backgroundColor: 'transparent' }]}>
        <ActivityIndicator size="small" />
      </View>
    );
  }
  return (
    <WebViewComp
      source={{ html, baseUrl: '' }}
      originWhitelist={['*']}
      allowsInlineMediaPlayback
      mediaPlaybackRequiresUserAction={false}
      style={{ height: props.kind === 'video' ? (props.height ?? 200) : 48, backgroundColor: 'transparent' }}
    />
  );
}

function MediaItemCard(props: { item: RecordValue; columns: number; sessionId?: string; style?: any }) {
  const { theme } = useUnistyles();
  const router = useRouter();
  const item = props.item;
  const kind = asString(item.kind) ?? 'file';
  const name = asString(item.name) ?? 'file';
  const mimeType = asString(item.mimeType) ?? 'application/octet-stream';
  const size = asNumber(item.size);
  const width = asNumber(item.width);
  const height = asNumber(item.height);
  const duration = formatMediaDuration(asNumber(item.durationMs));
  const dimensions = width !== undefined && height !== undefined ? `${width}×${height}` : undefined;
  const data = asString(item.data);
  const url = asString(item.url) ?? asString(item.uri);
  const uri = data ? `data:${mimeType};base64,${data}` : url;
  const sourcePath = asString(asRecord(item.source)?.path);
  const [playing, setPlaying] = React.useState(false);
  return (
    <View
      testID={`happy-harness-media-${kind}`}
      style={[
        styles.mediaItem,
        { borderColor: theme.colors.divider, backgroundColor: theme.colors.surface },
        props.columns === 2 ? styles.mediaColumn : styles.mediaFull,
        props.style,
      ]}
    >
      {kind === 'image' && (
        uri ? (
          <Image
            source={{ uri }}
            style={[styles.mediaImage, height && width ? { height: Math.min(220, Math.max(80, 120 * height / Math.max(1, width))) } : null]}
            contentFit="cover"
            accessibilityLabel={name}
          />
        ) : (
          <View style={[styles.mediaThumb, { backgroundColor: theme.colors.surfaceHigh }]}>
            <Ionicons name="image-outline" size={22} color={theme.colors.textSecondary} />
          </View>
        )
      )}
      {(kind === 'video' || kind === 'audio') && (
        uri && playing ? (
          <MediaPlayer
            kind={kind}
            uri={uri}
            height={kind === 'video' && height && width ? Math.min(220, Math.max(120, 200 * height / Math.max(1, width))) : undefined}
          />
        ) : (
          <Pressable
            testID={`happy-harness-media-play-${kind}`}
            accessibilityRole="button"
            accessibilityLabel={name}
            disabled={!uri}
            onPress={(event) => {
              event.stopPropagation?.();
              setPlaying(true);
            }}
            style={({ pressed }) => [
              styles.mediaPlay,
              { backgroundColor: theme.colors.surfaceHigh, opacity: !uri ? 0.5 : pressed ? 0.75 : 1 },
            ]}
          >
            <Ionicons
              name={kind === 'video' ? 'play-circle-outline' : 'musical-notes-outline'}
              size={28}
              color={theme.colors.text}
            />
          </Pressable>
        )
      )}
      <View style={styles.row}>
        <Ionicons
          name={kind === 'video' ? 'videocam-outline' : kind === 'audio' ? 'musical-notes-outline' : 'document-outline'}
          size={15}
          color={theme.colors.textSecondary}
        />
        <Text style={[styles.mediaName, { color: theme.colors.text }]} numberOfLines={1}>{name}</Text>
        {sourcePath && props.sessionId ? (
          <Pressable
            testID="happy-harness-media-open-file"
            accessibilityRole="button"
            accessibilityLabel={t('session.openFile')}
            onPress={(event) => {
              event.stopPropagation?.();
              if (!props.sessionId) return;
              const reference = parseSessionFileReference(sourcePath);
              router.push(sessionFileHref(props.sessionId, reference.path, {
                line: reference.line,
                column: reference.column,
              }) as any);
            }}
            hitSlop={8}
          >
            <Ionicons name="open-outline" size={14} color={theme.colors.textLink} />
          </Pressable>
        ) : null}
      </View>
      <Text style={[styles.detailLine, { color: theme.colors.textSecondary }]} numberOfLines={1}>
        {[mimeType, dimensions, size !== undefined ? formatAttachmentSize(size) : undefined, duration].filter(Boolean).join(' · ')}
      </Text>
    </View>
  );
}

function cssLength(value: unknown, unit = 1): number | string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.endsWith('%')) {
    const parsed = Number.parseFloat(trimmed);
    return Number.isFinite(parsed) ? `${parsed}%` : undefined;
  }
  const px = /^(-?\d+(?:\.\d+)?)px$/.exec(trimmed);
  if (px) return Number(px[1]);
  const em = /^(-?\d+(?:\.\d+)?)r?em$/.exec(trimmed);
  if (em) return Number(em[1]) * 14 * unit;
  const raw = Number(trimmed);
  if (Number.isFinite(raw)) return raw;
  return undefined;
}

function gridColumnCount(template: unknown): number | undefined {
  if (typeof template !== 'string' || template.trim().length === 0) return undefined;
  const repeat = /^repeat\(\s*(\d+)\s*,/.exec(template.trim());
  if (repeat) return Math.max(1, Math.min(6, Number(repeat[1])));
  let depth = 0;
  let tokens = 0;
  let inToken = false;
  for (const char of template.trim()) {
    if (char === '(') depth += 1;
    if (char === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && /\s/.test(char)) {
      inToken = false;
      continue;
    }
    if (!inToken) {
      tokens += 1;
      inToken = true;
    }
  }
  return Math.max(1, Math.min(6, tokens));
}

function mapMediaTreeStyle(style: RecordValue | null): { style: any; gridColumns?: number } {
  if (!style) return { style: {} };
  const out: any = {};
  const numberKeys = [
    'gap', 'rowGap', 'columnGap', 'padding', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'margin', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  ] as const;
  for (const key of numberKeys) {
    const value = cssLength(style[key]);
    if (value !== undefined) out[key] = value;
  }
  for (const key of ['width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'flexBasis'] as const) {
    const value = cssLength(style[key]);
    if (value !== undefined) out[key] = value;
  }
  const radius = cssLength(style.borderRadius);
  if (radius !== undefined) out.borderRadius = radius;
  if (style.flexDirection === 'row' || style.flexDirection === 'column') out.flexDirection = style.flexDirection;
  if (style.flexDirection === 'row-reverse' || style.flexDirection === 'column-reverse') out.flexDirection = style.flexDirection;
  if (style.flexWrap === 'wrap' || style.flexWrap === 'nowrap' || style.flexWrap === 'wrap-reverse') out.flexWrap = style.flexWrap;
  for (const key of ['alignItems', 'justifyContent', 'alignSelf', 'flexGrow', 'flexShrink', 'flex'] as const) {
    if (style[key] !== undefined) out[key] = style[key];
  }
  if (style.flexGrow !== undefined) out.flexGrow = Number(style.flexGrow);
  if (style.flexShrink !== undefined) out.flexShrink = Number(style.flexShrink);
  if (style.overflow === 'hidden' || style.overflow === 'visible') out.overflow = style.overflow;
  if (style.aspectRatio !== undefined) {
    const ratio = typeof style.aspectRatio === 'number'
      ? style.aspectRatio
      : typeof style.aspectRatio === 'string' && style.aspectRatio.includes('/')
        ? (() => {
          const [left, right] = style.aspectRatio.split('/').map((part) => Number.parseFloat(part.trim()));
          return Number.isFinite(left) && Number.isFinite(right) && right > 0 ? left / right : undefined;
        })()
        : Number(style.aspectRatio);
    if (ratio !== undefined && Number.isFinite(ratio) && ratio > 0) out.aspectRatio = ratio;
  }
  if (typeof style.textAlign === 'string') out.textAlign = style.textAlign as any;
  if (style.fontWeight !== undefined) out.fontWeight = String(style.fontWeight);
  if (style.fontStyle === 'italic' || style.fontStyle === 'normal') out.fontStyle = style.fontStyle;
  if (typeof style.fontSize === 'string') {
    const size = { xs: 11, sm: 12, md: 14, lg: 16, xl: 18, '2xl': 22 }[style.fontSize];
    if (size !== undefined) out.fontSize = size;
    else out.fontSize = cssLength(style.fontSize);
  }
  if (typeof style.lineHeight === 'string') out.lineHeight = cssLength(style.lineHeight);
  const gridColumns = gridColumnCount(style.gridTemplateColumns);
  return { style: out, ...(gridColumns ? { gridColumns } : {}) };
}

function mediaTreeTone(tone: unknown, theme: { colors: Record<string, any> }): string | undefined {
  if (tone === 'accent') return theme.colors.textLink;
  if (tone === 'success') return '#34C759';
  if (tone === 'warning') return '#FF9500';
  if (tone === 'danger') return theme.colors.textDestructive;
  if (tone === 'muted' || tone === 'neutral') return theme.colors.textSecondary;
  return undefined;
}

function MediaTreeNodes(props: {
  nodes: unknown[];
  items: RecordValue[];
  sessionId?: string;
  depth: number;
  theme: { colors: Record<string, any> };
}): React.ReactNode {
  if (props.depth > 12) return null;
  return props.nodes.map((raw, index) => {
    const node = asRecord(raw);
    if (!node) return null;
    if (node.type === 'text') {
      return typeof node.text === 'string' ? <Text key={`text-${index}`}>{node.text}</Text> : null;
    }
    if (node.type === 'break') {
      return <View key={`br-${index}`} style={{ width: '100%', height: 0 }} />;
    }
    if (node.type === 'item') {
      const itemIndex = asNumber(node.index);
      const item = itemIndex !== undefined ? props.items[itemIndex] : undefined;
      if (!item) return null;
      const mapped = mapMediaTreeStyle(asRecord(node.style));
      return (
        <MediaItemCard
          key={`item-${index}-${itemIndex}`}
          item={item}
          columns={mapped.style.width ? 2 : 1}
          sessionId={props.sessionId}
          style={mapped.style}
        />
      );
    }
    if (node.type === 'element') {
      const tag = asString(node.tag) ?? 'div';
      const mapped = mapMediaTreeStyle(asRecord(node.style));
      const tone = mediaTreeTone(asRecord(node.style)?.tone, props.theme);
      const isTextTag = tag === 'figcaption' || tag === 'p' || tag === 'span' || tag === 'strong' || tag === 'em' || tag === 'code';
      const children = MediaTreeNodes({
        nodes: arrayOf(node.children),
        items: props.items,
        sessionId: props.sessionId,
        depth: props.depth + 1,
        theme: props.theme,
      });
      const textStyle = [
        mapped.style,
        tone ? { color: tone } : null,
        tag === 'strong' ? { fontWeight: '600' } : null,
        tag === 'em' ? { fontStyle: 'italic' as const } : null,
        tag === 'code' ? { fontFamily: Typography.mono().fontFamily } : null,
        { fontSize: mapped.style.fontSize ?? 14, color: mapped.style.color ?? tone ?? props.theme.colors.text },
      ];
      if (isTextTag) {
        return (
          <Text key={`el-${index}`} style={tag === 'p' || tag === 'figcaption' ? [styles.detailLine, textStyle] : textStyle}>
            {children}
          </Text>
        );
      }
      if (mapped.gridColumns) {
        const childrenArray = arrayOf(node.children);
        const rows: unknown[][] = [];
        for (let i = 0; i < childrenArray.length; i += mapped.gridColumns) {
          rows.push(childrenArray.slice(i, i + mapped.gridColumns));
        }
        return (
          <View key={`el-${index}`} style={[{ flexDirection: 'column' }, mapped.style]}>
            {rows.map((row, rowIndex) => (
              <View key={rowIndex} style={{ flexDirection: 'row', gap: mapped.style.gap ?? 6, alignItems: 'stretch' }}>
                {row.map((child, colIndex) => (
                  <View key={colIndex} style={{ flex: 1, minWidth: 0 }}>
                    {MediaTreeNodes({ nodes: [child], items: props.items, sessionId: props.sessionId, depth: props.depth + 1, theme: props.theme })}
                  </View>
                ))}
              </View>
            ))}
          </View>
        );
      }
      return (
        <View key={`el-${index}`} style={[{ flexDirection: 'column' }, mapped.style]}>
          {children}
        </View>
      );
    }
    return null;
  });
}

function MediaTreeLayout(props: { layout: RecordValue; items: RecordValue[]; sessionId?: string; theme: { colors: Record<string, any> } }) {
  const root = arrayOf(props.layout.root);
  if (root.length === 0) return null;
  return (
    <View testID="happy-harness-media-tree" style={[styles.mediaTree, { borderColor: props.theme.colors.divider }]}>
      {MediaTreeNodes({ nodes: root, items: props.items, sessionId: props.sessionId, depth: 0, theme: props.theme })}
    </View>
  );
}

function DetailBody(props: {
  presentation: RecordValue;
  expanded: boolean;
  sessionId?: string;
  subagentId?: string;
}): React.ReactElement | null {
  const { theme } = useUnistyles();
  const router = useRouter();
  const p = props.presentation;
  const type = p.type;
  if (type === 'exploration') {
    const operations = arrayOf(p.operations).map(asRecord).filter(Boolean) as RecordValue[];
    const shown = props.expanded ? operations : operations.slice(0, 4);
    return (
      <View style={styles.body}>
        {shown.map((op, index) => {
          const kind = asString(op.kind);
          const text = kind === 'list'
            ? asString(op.target) ?? 'list'
            : kind === 'read'
              ? asString(op.name) ?? 'read'
              : asString(op.command) ?? asString(op.query) ?? 'search';
          return (
            <View key={index} style={styles.row}>
              <Ionicons name={operationIcon(kind)} size={14} color={theme.colors.textSecondary} />
              <Text style={[styles.mono, { color: theme.colors.text }]} numberOfLines={1}>{text}</Text>
            </View>
          );
        })}
      </View>
    );
  }
  if (type === 'exec_command') {
    const output = asString(p.output);
    const terminalId = p.terminalId !== null && p.terminalId !== undefined ? String(p.terminalId) : undefined;
    if (!output && !terminalId) return null;
    const lines = (output ?? '').split(/\r?\n/);
    const shown = props.expanded ? lines : lines.slice(0, 4);
    return (
      <View style={[styles.body, styles.codeBlock, { backgroundColor: theme.colors.surface, borderColor: theme.colors.divider }]}>
        {output ? shown.map((line, index) => (
          <Text key={index} style={[styles.mono, { color: theme.colors.text }]}>{line || ' '}</Text>
        )) : null}
        {terminalId ? (
          <Text style={[styles.detailLine, { color: theme.colors.textSecondary }]}>terminal {terminalId}</Text>
        ) : null}
      </View>
    );
  }
  if (type === 'background_terminal_interaction') {
    const input = asString(p.input);
    const output = asString(p.output);
    if (!input && !output) return null;
    return (
      <View style={[styles.body, styles.codeBlock, { backgroundColor: theme.colors.surface, borderColor: theme.colors.divider }]}>
        {input ? (
          <Text style={[styles.mono, { color: theme.colors.text }]} numberOfLines={props.expanded ? undefined : 3}>{`> ${input.trimEnd() || ' '}`}</Text>
        ) : null}
        {output ? (
          <Text style={[styles.mono, { color: theme.colors.textSecondary }]} numberOfLines={props.expanded ? undefined : 3}>{output.trimEnd() || ' '}</Text>
        ) : null}
      </View>
    );
  }
  if (type === 'file_diff') {
    const files = arrayOf(p.files).map(asRecord).filter(Boolean) as RecordValue[];
    const shownFiles = props.expanded ? files : files.slice(0, 4);
    const omittedFiles = asNumber(p.omittedFiles) ?? Math.max(0, files.length - shownFiles.length);
    const openFile = (event: { stopPropagation?: () => void }, path: string) => {
      event.stopPropagation?.();
      if (!props.sessionId || !path) return;
      const reference = parseSessionFileReference(path);
      router.push(sessionFileHref(props.sessionId, reference.path, {
        line: reference.line,
        column: reference.column,
        subagentId: props.subagentId,
      }) as any);
    };
    return (
      <View style={styles.body}>
        {shownFiles.map((file, index) => {
          const path = asString(file.path) ?? 'file';
          const added = asNumber(file.added) ?? 0;
          const deleted = asNumber(file.deleted) ?? 0;
          const omittedLines = asNumber(file.omittedLines) ?? 0;
          const kind = asString(file.kind);
          const badge = kind === 'add' ? 'A' : kind === 'delete' ? 'D' : 'M';
          return (
            <View key={index} style={props.expanded ? [styles.diffFile, { borderColor: theme.colors.divider }] : styles.body}>
              <Pressable
                testID={`happy-harness-diff-file-${index}`}
                accessibilityRole="button"
                accessibilityLabel={`${t('session.openFile')}: ${path}`}
                onPress={(event) => openFile(event, path)}
                style={styles.fileRow}
              >
                <Text style={[styles.fileBadge, { color: theme.colors.textSecondary }]}>{badge}</Text>
                <Text style={[styles.mono, styles.flex, { color: theme.colors.text }]} numberOfLines={1}>{path}</Text>
                <Text style={[styles.statAdd, { color: theme.colors.success }]}>+{added}</Text>
                <Text style={[styles.statDelete, { color: theme.colors.textDestructive }]}>-{deleted}</Text>
                {props.sessionId ? <Ionicons name="open-outline" size={13} color={theme.colors.textLink} /> : null}
              </Pressable>
              {props.expanded ? (
                <View style={[styles.diffScroll, { borderColor: theme.colors.divider }]}>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                    <DiffText
                      diffContent={diffFileText(file)}
                      language={asString(file.language) ?? diffLanguageForPath(path)}
                      hideFileHeaders
                      newFile={kind === 'add'}
                      showHunkHeaders={arrayOf(file.hunks).length > 1}
                      collapseAfter={400}
                    />
                  </ScrollView>
                  {omittedLines > 0 ? (
                    <Text testID="happy-harness-diff-omitted-lines" style={[styles.detailLine, { color: theme.colors.textSecondary }]}>
                      {t('session.omittedLines', { count: omittedLines })}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>
          );
        })}
        {omittedFiles > 0 ? (
          <Text testID="happy-harness-diff-omitted-files" style={[styles.detailLine, { color: theme.colors.textSecondary }]}>
            {t('session.omittedFiles', { count: omittedFiles })}
          </Text>
        ) : null}
      </View>
    );
  }
  if (type === 'search') {
    const sources = arrayOf(p.sources).map(asRecord).filter(Boolean) as RecordValue[];
    if (sources.length === 0) return null;
    return (
      <View style={styles.body}>
        {sources.map((source, index) => {
          const url = asString(source.url);
          const content = (
            <>
              <Text style={[styles.sourceTitle, { color: url ? theme.colors.textLink : theme.colors.text }]} numberOfLines={1}>{asString(source.title) ?? url ?? ''}</Text>
              {props.expanded && url && (
                <Text style={[styles.sourceUrl, { color: theme.colors.textSecondary }]} numberOfLines={1}>{url}</Text>
              )}
            </>
          );
          return url ? (
            <Pressable
              key={index}
              testID={`happy-harness-search-source-${index}`}
              accessibilityRole="link"
              onPress={(event) => {
                event.stopPropagation?.();
                void openExternalUrl(url);
              }}
              style={styles.sourceRow}
            >
              {content}
            </Pressable>
          ) : <View key={index} style={styles.sourceRow}>{content}</View>;
        })}
      </View>
    );
  }
  if (type === 'agent_spawn') {
    const model = asRecord(p.model);
    return (
      <View style={styles.body}>
        {model && (
          <Text style={[styles.detailLine, { color: theme.colors.textSecondary }]} numberOfLines={1}>
            {[asString(model.providerId), asString(model.modelId)].filter(Boolean).join(' / ')}
          </Text>
        )}
        {asString(p.agentId) && (
          <Text style={[styles.mono, { color: theme.colors.textSecondary }]} numberOfLines={1}>
            {asString(p.agentId)}
          </Text>
        )}
      </View>
    );
  }
  if (type === 'media') {
    const items = arrayOf(p.items).map(asRecord).filter(Boolean) as RecordValue[];
    const layout = asRecord(p.layout);
    if (layout?.type === 'tree' && Array.isArray(layout.root)) {
      return <MediaTreeLayout layout={layout} items={items} sessionId={props.sessionId} theme={theme} />;
    }
    const columns = asNumber(layout?.columns) === 2 ? 2 : (layout === null && items.length > 1 ? 2 : 1);
    const shown = props.expanded ? items : items.slice(0, 4);
    return (
      <View style={[styles.body, styles.mediaGrid]}>
        {shown.map((item, index) => (
          <MediaItemCard key={index} item={item} columns={columns} sessionId={props.sessionId} />
        ))}
      </View>
    );
  }
  if (type === 'gen_ui') {
    const document = asRecord(p.document);
    if (!document) return null;
    return (
      <View style={styles.body} testID="happy-harness-gen-ui">
        <HappyHarnessGenUi document={document} expanded={props.expanded} sessionId={props.sessionId} />
      </View>
    );
  }
  if (type === 'artifact') {
    const artifactId = asString(p.artifactId);
    const title = asString(p.title) ?? artifactId ?? '';
    const exists = !!(artifactId && storage.getState().artifacts[artifactId]);
    const meta = [asString(p.artifactType), typeof p.version === 'number' ? `v${p.version}` : undefined, asString(p.shows)].filter(Boolean).join(' · ');
    return (
      <View style={styles.body}>
        {title ? <Text style={[styles.detailLine, { color: theme.colors.text }]} numberOfLines={2}>{title}</Text> : null}
        {meta ? <Text style={[styles.detailLine, { color: theme.colors.textSecondary }]} numberOfLines={1}>{meta}</Text> : null}
        {exists && artifactId ? (
          <Pressable
            testID="happy-harness-artifact-open"
            accessibilityRole="button"
            onPress={(event) => {
              event.stopPropagation?.();
              router.push(`/artifacts/${artifactId}`);
            }}
            style={({ pressed }) => [
              styles.actionButton,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.divider, opacity: pressed ? 0.75 : 1 },
            ]}
          >
            <Ionicons name="open-outline" size={13} color={theme.colors.textLink} />
            <Text style={[styles.actionLabel, { color: theme.colors.textLink }]}>{t('session.openArtifact')}</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }
  if (type === 'page') {
    const url = asString(p.url);
    if (!url) return null;
    const display = asString(p.display);
    return (
      <View style={styles.body}>
        <Text style={[styles.mono, { color: theme.colors.textSecondary }]} numberOfLines={props.expanded ? undefined : 1}>{url}</Text>
        <View style={styles.row}>
          {display ? <Text style={[styles.detailLine, { color: theme.colors.textSecondary }]}>{display.replace(/_/g, ' ')}</Text> : null}
          <Pressable
            testID="happy-harness-page-open"
            accessibilityRole="link"
            onPress={(event) => {
              event.stopPropagation?.();
              void openExternalUrl(url);
            }}
            style={({ pressed }) => [
              styles.actionButton,
              { backgroundColor: theme.colors.surface, borderColor: theme.colors.divider, opacity: pressed ? 0.75 : 1 },
            ]}
          >
            <Ionicons name="globe-outline" size={13} color={theme.colors.textLink} />
            <Text style={[styles.actionLabel, { color: theme.colors.textLink }]}>{t('session.openPage')}</Text>
          </Pressable>
        </View>
      </View>
    );
  }
  if (type === 'user_input') {
    const questions = arrayOf(p.questions).map(asRecord).filter(Boolean) as RecordValue[];
    const answers = asRecord(p.answers) ?? {};
    return (
      <View style={styles.body}>
        {questions.map((question, index) => {
          const id = asString(question.id);
          const answer = id ? arrayOf(answers[id]).map(asString).filter(Boolean) : [];
          const text = asString(question.question) ?? asString(question.header) ?? '';
          return (
            <View key={index} style={styles.questionRow}>
              {(props.expanded || questions.length > 1) && (
                <Text style={[styles.questionText, { color: theme.colors.textSecondary }]} numberOfLines={props.expanded ? undefined : 2}>{text}</Text>
              )}
              <Text style={[styles.answerText, { color: theme.colors.text }]} numberOfLines={props.expanded ? undefined : 2}>
                {answer.length > 0 ? answer.join(', ') : t('tools.askUserQuestion.notAnswered')}
              </Text>
            </View>
          );
        })}
      </View>
    );
  }
  return null;
}

export const HappyHarnessOpaqueBlock = React.memo(function HappyHarnessOpaqueBlock(props: {
    message: HappyHarnessToolCallMessage;
    expanded?: boolean;
}) {
    const { theme } = useUnistyles();
    const opaque = props.message.opaqueBlock;
    if (!opaque) return null;
    const preview = JSON.stringify(opaque.raw, null, props.expanded ? 2 : 0) ?? opaque.type;
    return (
        <View
            testID={`happy-harness-opaque-${opaque.type}`}
            style={[styles.card, { borderColor: theme.colors.divider, backgroundColor: theme.colors.surfaceHigh }]}
        >
            <View style={styles.header}>
                <View style={[styles.iconCircle, { backgroundColor: theme.colors.surface }]}>
                    <Ionicons name="archive-outline" size={16} color={theme.colors.textSecondary} />
                </View>
                <View style={styles.headerText}>
                    <Text style={[styles.title, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                        {t('session.legacyBlock', { type: opaque.type })}
                    </Text>
                </View>
            </View>
            <Text style={[styles.mono, { color: theme.colors.textSecondary }]} numberOfLines={props.expanded ? undefined : 2}>
                {preview}
            </Text>
        </View>
    );
});

function presentationWords(message: HappyHarnessToolCallMessage) {
    return buildHappyHarnessToolWords({ tool: message.tool, presentation: message.presentation }, toolTranslate);
}

function presentationTitle(message: HappyHarnessToolCallMessage, presentation: RecordValue, words: ReturnType<typeof buildHappyHarnessToolWords>): string {
    if (words.verb) return words.verb;
    if (presentation.type === 'user_input') return t('tools.names.question');
    return '';
}

function PresentationStats(props: { added?: number; deleted?: number; muted?: boolean }) {
    const { theme } = useUnistyles();
    if (props.added === undefined && props.deleted === undefined) return null;
    return (
        <View style={styles.statsRow}>
            {props.added !== undefined ? (
                <Text style={[styles.statCount, { color: props.muted ? theme.colors.textSecondary : theme.colors.gitAddedText }]}>
                    {`+${formatToolWordCount(props.added)}`}
                </Text>
            ) : null}
            {props.deleted !== undefined ? (
                <Text style={[styles.statCount, { color: props.muted ? theme.colors.textSecondary : theme.colors.gitRemovedText }]}>
                    {`−${formatToolWordCount(props.deleted)}`}
                </Text>
            ) : null}
        </View>
    );
}

export const HappyHarnessPresentationCard = React.memo(function HappyHarnessPresentationCard(props: {
    message: HappyHarnessToolCallMessage;
    onPress?: () => void;
    sessionId?: string;
    subagentId?: string;
}) {
    const { theme } = useUnistyles();
    const presentation = asRecord(props.message.presentation);
    if (!presentation) return null;
    const words = presentationWords(props.message);
    const title = presentationTitle(props.message, presentation, words);
    const subject = words.subject;
    const running = props.message.tool.state === 'running';
    const failed = props.message.tool.state === 'error';
    const accent = failed ? theme.colors.textDestructive : theme.colors.textSecondary;
    const genUiPreview = presentation.type === 'gen_ui'
        ? (() => {
            const document = asRecord(presentation.document);
            return compiledGenUiPreview(document) ?? genUiTextPreview(document) ?? '';
        })()
        : '';
    const accessibilityLabel = [
        title,
        subject,
        genUiPreview,
        words.added !== undefined ? `+${formatToolWordCount(words.added)}` : '',
        words.deleted !== undefined ? `−${formatToolWordCount(words.deleted)}` : '',
    ].filter((part) => part.length > 0).join(' · ');
    const ink = failed ? theme.colors.textDestructive : theme.colors.textSecondary;
    return (
        <View
            testID={`happy-harness-presentation-${asString(presentation.type) ?? 'unknown'}`}
            style={styles.inline}
        >
            <Pressable
                onPress={props.onPress}
                accessibilityRole="button"
                accessibilityLabel={accessibilityLabel || undefined}
                accessibilityState={{ busy: running }}
                style={({ pressed }) => [styles.inlineHeader, pressed && { opacity: 0.6 }]}
            >
                <View style={styles.inlineGlyph}>
                    <HappyHarnessToolGlyph glyph={words.glyph} size={14} color={accent} />
                </View>
                <View style={styles.inlineLine}>
                    {title ? <Text style={[styles.inlineVerb, { color: ink }]} numberOfLines={1}>{title}</Text> : null}
                    {subject.length > 0 ? (
                        <Text
                            style={[styles.inlineSubject, words.mono && styles.inlineSubjectMono, { color: ink }]}
                            numberOfLines={1}
                        >
                            {subject}
                        </Text>
                    ) : null}
                    <PresentationStats
                        added={words.added}
                        deleted={words.deleted}
                        muted={failed}
                    />
                </View>
                {running ? (
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                ) : failed ? (
                    <Ionicons name="alert-circle-outline" size={16} color={theme.colors.textDestructive} />
                ) : null}
            </Pressable>
            {presentation.type === 'gen_ui' ? (
                genUiPreview.length > 0 ? (
                    <View style={styles.inlineBody}>
                        <Text style={[styles.genUiPreview, { color: theme.colors.textSecondary }]} numberOfLines={2}>
                            {genUiPreview}
                        </Text>
                    </View>
                ) : null
            ) : (
                <View style={styles.inlineBody}>
                    <DetailBody presentation={presentation} expanded={false} sessionId={props.sessionId} subagentId={props.subagentId} />
                </View>
            )}
        </View>
    );
});

export const HappyHarnessPresentationHeader = React.memo(function HappyHarnessPresentationHeader(props: {
    message: HappyHarnessToolCallMessage;
}) {
    const { theme } = useUnistyles();
    const presentation = asRecord(props.message.presentation);
    if (!presentation) return null;
    const words = presentationWords(props.message);
    const title = presentationTitle(props.message, presentation, words);
    const subject = words.subject;
    return (
        <View style={styles.navHeader}>
            <HappyHarnessToolGlyph glyph={words.glyph} size={18} color={theme.colors.text} />
            <View style={styles.navHeaderText}>
                {title ? <Text style={[styles.navHeaderTitle, { color: theme.colors.textSecondary }]} numberOfLines={1}>{title}</Text> : null}
                {subject.length > 0 ? <Text style={[styles.navHeaderSubject, { color: theme.colors.text }]} numberOfLines={1}>{subject}</Text> : null}
            </View>
        </View>
    );
});

export const HappyHarnessPresentationDetail = React.memo(function HappyHarnessPresentationDetail(props: {
    message: HappyHarnessToolCallMessage;
    sessionId?: string;
    subagentId?: string;
}) {
    const { theme } = useUnistyles();
    const presentation = asRecord(props.message.presentation);
    if (!presentation) return null;
    const words = presentationWords(props.message);
    const title = presentationTitle(props.message, presentation, words);
    const subject = words.subject;
    return (
        <View testID={`happy-harness-presentation-detail-${asString(presentation.type) ?? 'unknown'}`} style={styles.detailRoot}>
            <View style={styles.header}>
                <View style={[styles.iconCircle, { backgroundColor: theme.colors.surfaceHigh }]}>
                    <HappyHarnessToolGlyph glyph={words.glyph} size={18} color={theme.colors.textSecondary} />
                </View>
                <View style={styles.headerText}>
                    {title ? <Text style={[styles.title, { color: theme.colors.textSecondary }]}>{title}</Text> : null}
                    {(subject.length > 0 || words.added !== undefined || words.deleted !== undefined) ? (
                        <View style={styles.subjectRow}>
                            {subject.length > 0 ? (
                                <Text style={[styles.subject, words.mono && styles.subjectMono, { color: theme.colors.text }]}>{subject}</Text>
                            ) : null}
                            <PresentationStats added={words.added} deleted={words.deleted} />
                        </View>
                    ) : null}
                </View>
            </View>
            <DetailBody presentation={presentation} expanded={true} sessionId={props.sessionId} subagentId={props.subagentId} />
        </View>
    );
});

function presentationIcon(type: string | undefined): React.ComponentProps<typeof Ionicons>['name'] {
    switch (type) {
        case 'exploration': return 'folder-open-outline';
        case 'exec_command': return 'terminal-outline';
        case 'background_terminal_interaction': return 'terminal-outline';
        case 'file_diff': return 'git-compare-outline';
        case 'search': return 'search-outline';
        case 'agent_spawn': return 'git-branch-outline';
        case 'media': return 'images-outline';
        case 'gen_ui': return 'sparkles-outline';
        case 'artifact': return 'document-text-outline';
        case 'page': return 'globe-outline';
        case 'user_input': return 'help-circle-outline';
        default: return 'construct-outline';
    }
}

const styles = StyleSheet.create((theme) => ({
    card: {
        marginHorizontal: 8,
        marginVertical: 4,
        padding: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 12,
        gap: 8,
    },
    inline: {
        marginVertical: 2,
        borderRadius: 4,
    },
    inlineHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 28,
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 4,
    },
    inlineGlyph: {
        width: 20,
        height: 20,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 10,
    },
    inlineLine: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        flex: 1,
        minWidth: 0,
    },
    inlineVerb: {
        flexShrink: 0,
        fontSize: 15,
        lineHeight: 20,
        ...Typography.ui('medium'),
    },
    inlineSubject: {
        flexShrink: 1,
        fontSize: 15,
        lineHeight: 20,
        ...Typography.ui('regular'),
    },
    inlineSubjectMono: {
        fontSize: 14,
        ...Typography.mono('regular'),
    },
    inlineBody: {
        paddingLeft: 38,
        paddingRight: 8,
        paddingBottom: 4,
        gap: 6,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    iconCircle: {
        width: 28,
        height: 28,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    headerText: {
        flex: 1,
        minWidth: 0,
        gap: 1,
    },
    title: {
        fontSize: 12,
        lineHeight: 16,
        ...Typography.ui('medium'),
    },
    subjectRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        flexWrap: 'wrap',
    },
    subject: {
        fontSize: 14,
        lineHeight: 20,
        flexShrink: 1,
        ...Typography.ui('regular'),
    },
    subjectMono: {
        fontSize: 13,
        ...Typography.mono('regular'),
    },
    statsRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    statCount: {
        fontSize: 12,
        lineHeight: 18,
        ...Typography.mono('regular'),
    },
    genUiPreview: {
        fontSize: 13,
        lineHeight: 18,
        ...Typography.ui('regular'),
    },
    body: {
        gap: 6,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    flex: {
        flex: 1,
        minWidth: 0,
    },
    mono: {
        fontSize: 12,
        lineHeight: 18,
        ...Typography.mono('regular'),
    },
    codeBlock: {
        padding: 8,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 8,
    },
    statAdd: {
        fontSize: 12,
        ...Typography.mono('semiBold'),
    },
    statDelete: {
        fontSize: 12,
        ...Typography.mono('semiBold'),
    },
    diffFile: {
        borderTopWidth: StyleSheet.hairlineWidth,
        paddingTop: 6,
        gap: 4,
    },
    fileRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: 28,
    },
    fileBadge: {
        width: 12,
        fontSize: 11,
        ...Typography.mono('semiBold'),
    },
    diffScroll: {
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 8,
        paddingVertical: 4,
        overflow: 'hidden',
    },
    actionButton: {
        alignSelf: 'flex-start',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: StyleSheet.hairlineWidth,
        minHeight: 32,
    },
    actionLabel: {
        fontSize: 13,
        lineHeight: 18,
        ...Typography.ui('medium'),
    },
    hunk: {
        gap: 1,
        paddingLeft: 4,
    },
    sourceRow: {
        gap: 1,
    },
    sourceTitle: {
        fontSize: 13,
        lineHeight: 18,
        ...Typography.ui('medium'),
    },
    sourceUrl: {
        fontSize: 11,
        lineHeight: 15,
        ...Typography.mono('regular'),
    },
    detailLine: {
        fontSize: 12,
        lineHeight: 16,
        ...Typography.ui('regular'),
    },
    mediaGrid: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 8,
    },
    mediaTree: {
        gap: 8,
    },
    mediaItem: {
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 8,
        padding: 8,
        gap: 6,
    },
    mediaColumn: {
        width: '47%',
    },
    mediaFull: {
        width: '100%',
    },
    mediaThumb: {
        height: 72,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
    },
    mediaImage: {
        width: '100%',
        height: 120,
        borderRadius: 6,
    },
    mediaPlay: {
        height: 64,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
    },
    mediaName: {
        flex: 1,
        fontSize: 12,
        lineHeight: 16,
        ...Typography.ui('medium'),
    },
    genUiText: {
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.ui('regular'),
    },
    genUiNode: {
        fontSize: 12,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        ...Typography.mono('regular'),
    },
    questionRow: {
        gap: 2,
    },
    questionText: {
        fontSize: 12,
        lineHeight: 16,
        ...Typography.ui('regular'),
    },
    answerText: {
        fontSize: 13,
        lineHeight: 18,
        ...Typography.ui('medium'),
    },
    detailRoot: {
        flex: 1,
        gap: 14,
    },
    navHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        maxWidth: 320,
    },
    navHeaderText: {
        flexShrink: 1,
        minWidth: 0,
    },
    navHeaderTitle: {
        fontSize: 11,
        lineHeight: 14,
        ...Typography.ui('medium'),
    },
    navHeaderSubject: {
        fontSize: 16,
        lineHeight: 20,
        ...Typography.ui('semiBold'),
    },
}));
