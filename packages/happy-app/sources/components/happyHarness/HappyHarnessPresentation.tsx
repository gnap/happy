import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { AgentWirePresentation } from '@slopus/happy-wire';
import type { HappyHarnessToolCallMessage } from './adapter';
import { toolActivityVerbKey } from '@/components/tools/toolActivity';
import { formatAttachmentSize } from '@/components/AttachmentPreviewModal';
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

function presentationTitle(message: HappyHarnessToolCallMessage, presentation: RecordValue): string | null {
  const type = asString(presentation.type);
  if (type === 'user_input') return t('tools.names.question');
  if (type === 'gen_ui' || type === 'media') return null;
  const key = toolActivityVerbKey(message.tool.name, message.tool.state);
  return key ? t(key) : t('tools.activity.tool');
}

function presentationSubject(presentation: RecordValue): string {
  const type = presentation.type;
  if (type === 'exploration') {
    const operations = arrayOf(presentation.operations).map(asRecord).filter(Boolean) as RecordValue[];
    return operations.map((op) => {
      if (op.kind === 'list') return asString(op.target) ?? 'list';
      if (op.kind === 'read') return asString(op.name) ?? 'read';
      if (op.kind === 'search') return asString(op.query) ?? asString(op.command) ?? 'search';
      return asString(op.kind) ?? 'operation';
    }).slice(0, 3).join(' · ');
  }
  if (type === 'exec_command') return asString(presentation.command) ?? '';
  if (type === 'background_terminal_interaction') return asString(presentation.command) ?? '';
  if (type === 'file_diff') {
    const files = arrayOf(presentation.files).map(asRecord).filter(Boolean) as RecordValue[];
    const first = asString(files[0]?.path) ?? '';
    return files.length > 1 ? `${first} +${files.length - 1}` : first;
  }
  if (type === 'search') return asString(presentation.query) ?? '';
  if (type === 'agent_spawn') {
    const model = asRecord(presentation.model);
    return asString(model?.name) ?? asString(model?.modelId) ?? asString(presentation.agentId) ?? '';
  }
  if (type === 'media') {
    const items = arrayOf(presentation.items).map(asRecord).filter(Boolean) as RecordValue[];
    const first = asString(items[0]?.name) ?? '';
    return items.length > 1 ? `${first} +${items.length - 1}` : first;
  }
  if (type === 'artifact') return asString(presentation.title) ?? asString(presentation.artifactId) ?? '';
  if (type === 'page') return asString(presentation.title) ?? asString(presentation.url) ?? '';
  if (type === 'user_input') {
    const questions = arrayOf(presentation.questions).map(asRecord).filter(Boolean) as RecordValue[];
    return asString(questions[0]?.question) ?? asString(questions[0]?.header) ?? '';
  }
  if (type === 'gen_ui') {
    const document = asRecord(presentation.document);
    return genUiTextPreview(document) ?? '';
  }
  return '';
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

function DetailBody(props: { presentation: RecordValue; expanded: boolean }): React.ReactElement | null {
  const { theme } = useUnistyles();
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
    if (!output) return null;
    const lines = output.split(/\r?\n/);
    const shown = props.expanded ? lines : lines.slice(0, 4);
    return (
      <View style={[styles.body, styles.codeBlock, { backgroundColor: theme.colors.surface, borderColor: theme.colors.divider }]}>
        {shown.map((line, index) => (
          <Text key={index} style={[styles.mono, { color: theme.colors.text }]}>{line || ' '}</Text>
        ))}
      </View>
    );
  }
  if (type === 'background_terminal_interaction') {
    const input = asString(p.input);
    if (!input) return null;
    return (
      <View style={[styles.body, styles.codeBlock, { backgroundColor: theme.colors.surface, borderColor: theme.colors.divider }]}>
        <Text style={[styles.mono, { color: theme.colors.text }]} numberOfLines={props.expanded ? undefined : 3}>{input.trimEnd() || ' '}</Text>
      </View>
    );
  }
  if (type === 'file_diff') {
    const files = arrayOf(p.files).map(asRecord).filter(Boolean) as RecordValue[];
    const shownFiles = props.expanded ? files : files.slice(0, 4);
    return (
      <View style={styles.body}>
        {!props.expanded && shownFiles.map((file, index) => (
          <View key={index} style={styles.row}>
            <Text style={[styles.mono, styles.flex, { color: theme.colors.text }]} numberOfLines={1}>{asString(file.path) ?? 'file'}</Text>
            <Text style={[styles.statAdd, { color: theme.colors.success }]}>+{asNumber(file.added) ?? 0}</Text>
            <Text style={[styles.statDelete, { color: theme.colors.textDestructive }]}>-{asNumber(file.deleted) ?? 0}</Text>
          </View>
        ))}
        {props.expanded && shownFiles.map((file, fileIndex) => (
          <View key={fileIndex} style={[styles.diffFile, { borderColor: theme.colors.divider }]}>
            <View style={styles.row}>
              <Text style={[styles.mono, styles.flex, { color: theme.colors.text }]} numberOfLines={1}>{asString(file.path) ?? 'file'}</Text>
              <Text style={[styles.statAdd, { color: theme.colors.success }]}>+{asNumber(file.added) ?? 0}</Text>
              <Text style={[styles.statDelete, { color: theme.colors.textDestructive }]}>-{asNumber(file.deleted) ?? 0}</Text>
            </View>
            {arrayOf(file.hunks).map((rawHunk, hunkIndex) => {
              const hunk = asRecord(rawHunk) ?? {};
              return (
                <View key={hunkIndex} style={styles.hunk}>
                  <Text style={[styles.mono, { color: theme.colors.textSecondary }]}>
                    @@ -{asNumber(hunk.oldStart) ?? 0} +{asNumber(hunk.newStart) ?? 0} @@
                  </Text>
                  {arrayOf(hunk.lines).map((rawLine, lineIndex) => {
                    const line = asRecord(rawLine) ?? {};
                    const kind = asString(line.kind);
                    const prefix = kind === 'add' ? '+' : kind === 'delete' ? '-' : ' ';
                    return (
                      <Text
                        key={lineIndex}
                        style={[
                          styles.mono,
                          { color: kind === 'add' ? theme.colors.success : kind === 'delete' ? theme.colors.textDestructive : theme.colors.text },
                        ]}
                      >
                        {prefix}{asString(line.text) ?? ''}
                      </Text>
                    );
                  })}
                </View>
              );
            })}
          </View>
        ))}
      </View>
    );
  }
  if (type === 'search') {
    const sources = arrayOf(p.sources).map(asRecord).filter(Boolean) as RecordValue[];
    if (sources.length === 0) return null;
    return (
      <View style={styles.body}>
        {sources.map((source, index) => (
          <View key={index} style={styles.sourceRow}>
            <Text style={[styles.sourceTitle, { color: theme.colors.text }]} numberOfLines={1}>{asString(source.title) ?? asString(source.url) ?? ''}</Text>
            {props.expanded && asString(source.url) && (
              <Text style={[styles.sourceUrl, { color: theme.colors.textSecondary }]} numberOfLines={1}>{asString(source.url)}</Text>
            )}
          </View>
        ))}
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
    const columns = asNumber(layout?.columns) === 2 ? 2 : 1;
    const shown = props.expanded ? items : items.slice(0, 4);
    return (
      <View style={[styles.body, styles.mediaGrid]}>
        {shown.map((item, index) => {
          const kind = asString(item.kind) ?? 'file';
          const name = asString(item.name) ?? 'file';
          const mimeType = asString(item.mimeType);
          const size = asNumber(item.size);
          const data = asString(item.data);
          return (
            <View
              key={index}
              style={[
                styles.mediaItem,
                { borderColor: theme.colors.divider, backgroundColor: theme.colors.surface },
                columns === 2 ? styles.mediaColumn : styles.mediaFull,
              ]}
            >
              {kind === 'image' && (
                data && mimeType ? (
                  <Image
                    source={{ uri: `data:${mimeType};base64,${data}` }}
                    style={styles.mediaImage}
                    contentFit="cover"
                    accessibilityLabel={name}
                  />
                ) : (
                  <View style={[styles.mediaThumb, { backgroundColor: theme.colors.surfaceHigh }]}>
                    <Ionicons name="image-outline" size={22} color={theme.colors.textSecondary} />
                  </View>
                )
              )}
              <View style={styles.row}>
                <Ionicons
                  name={kind === 'video' ? 'videocam-outline' : kind === 'audio' ? 'musical-notes-outline' : 'document-outline'}
                  size={15}
                  color={theme.colors.textSecondary}
                />
                <Text style={[styles.mediaName, { color: theme.colors.text }]} numberOfLines={1}>{name}</Text>
              </View>
              <Text style={[styles.detailLine, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                {[mimeType, size !== undefined ? formatAttachmentSize(size) : undefined].filter(Boolean).join(' · ')}
              </Text>
            </View>
          );
        })}
      </View>
    );
  }
  if (type === 'gen_ui') {
    const document = asRecord(p.document);
    return (
      <View style={styles.body}>
        {genUiTextNodes(document, props.expanded ? 40 : 6)}
      </View>
    );
  }
  if (type === 'artifact') {
    return (
      <View style={styles.body}>
        <Text style={[styles.detailLine, { color: theme.colors.textSecondary }]} numberOfLines={1}>
          {[asString(p.artifactType), typeof p.version === 'number' ? `v${p.version}` : undefined].filter(Boolean).join(' · ')}
        </Text>
      </View>
    );
  }
  if (type === 'page') {
    const url = asString(p.url);
    if (!url) return null;
    return (
      <View style={styles.body}>
        <Text style={[styles.mono, { color: theme.colors.textSecondary }]} numberOfLines={props.expanded ? undefined : 1}>{url}</Text>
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

export const HappyHarnessPresentationCard = React.memo(function HappyHarnessPresentationCard(props: {
    message: HappyHarnessToolCallMessage;
    onPress?: () => void;
}) {
    const { theme } = useUnistyles();
    const presentation = asRecord(props.message.presentation);
    if (!presentation) return null;
    const title = presentationTitle(props.message, presentation);
    const subject = presentationSubject(presentation);
    const running = props.message.tool.state === 'running';
    return (
        <Pressable
            testID={`happy-harness-presentation-${asString(presentation.type) ?? 'unknown'}`}
            onPress={props.onPress}
            accessibilityRole="button"
            style={({ pressed }) => [
                styles.card,
                { borderColor: theme.colors.divider, backgroundColor: theme.colors.surfaceHigh, opacity: pressed ? 0.75 : 1 },
            ]}
        >
            <View style={styles.header}>
                <View style={[styles.iconCircle, { backgroundColor: theme.colors.surface }]}>
                    <Ionicons name={presentationIcon(asString(presentation.type))} size={16} color={theme.colors.textSecondary} />
                </View>
                <View style={styles.headerText}>
                    {title && <Text style={[styles.title, { color: theme.colors.textSecondary }]} numberOfLines={1}>{title}</Text>}
                    {subject.length > 0 && <Text style={[styles.subject, { color: theme.colors.text }]} numberOfLines={2}>{subject}</Text>}
                </View>
                {running ? (
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                ) : (
                    <Ionicons name="chevron-forward" size={15} color={theme.colors.textSecondary} />
                )}
            </View>
            {presentation.type !== 'gen_ui' && <DetailBody presentation={presentation} expanded={false} />}
        </Pressable>
    );
});

export const HappyHarnessPresentationHeader = React.memo(function HappyHarnessPresentationHeader(props: {
    message: HappyHarnessToolCallMessage;
}) {
    const { theme } = useUnistyles();
    const presentation = asRecord(props.message.presentation);
    if (!presentation) return null;
    const title = presentationTitle(props.message, presentation);
    const subject = presentationSubject(presentation);
    return (
        <View style={styles.navHeader}>
            <Ionicons name={presentationIcon(asString(presentation.type))} size={18} color={theme.colors.text} />
            <View style={styles.navHeaderText}>
                {title && <Text style={[styles.navHeaderTitle, { color: theme.colors.textSecondary }]} numberOfLines={1}>{title}</Text>}
                {subject.length > 0 && <Text style={[styles.navHeaderSubject, { color: theme.colors.text }]} numberOfLines={1}>{subject}</Text>}
            </View>
        </View>
    );
});

export const HappyHarnessPresentationDetail = React.memo(function HappyHarnessPresentationDetail(props: {
    message: HappyHarnessToolCallMessage;
}) {
    const { theme } = useUnistyles();
    const presentation = asRecord(props.message.presentation);
    if (!presentation) return null;
    const title = presentationTitle(props.message, presentation);
    const subject = presentationSubject(presentation);
    return (
        <View testID={`happy-harness-presentation-detail-${asString(presentation.type) ?? 'unknown'}`} style={styles.detailRoot}>
            <View style={styles.header}>
                <View style={[styles.iconCircle, { backgroundColor: theme.colors.surfaceHigh }]}>
                    <Ionicons name={presentationIcon(asString(presentation.type))} size={18} color={theme.colors.textSecondary} />
                </View>
                <View style={styles.headerText}>
                    {title && <Text style={[styles.title, { color: theme.colors.textSecondary }]}>{title}</Text>}
                    {subject.length > 0 && <Text style={[styles.subject, { color: theme.colors.text }]}>{subject}</Text>}
                </View>
            </View>
            <DetailBody presentation={presentation} expanded={true} />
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
    subject: {
        fontSize: 14,
        lineHeight: 20,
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
