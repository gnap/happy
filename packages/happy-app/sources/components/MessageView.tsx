import * as React from "react";
import { View, Text, ActivityIndicator, Pressable } from "react-native";
import { StyleSheet } from 'react-native-unistyles';
import { Image } from 'expo-image';
import { MarkdownView } from "./markdown/MarkdownView";
import { t } from '@/text';
import { Message, UserTextMessage, AgentTextMessage, ToolCallMessage, MessageFile } from "@/sync/typesMessage";
import { Metadata } from "@/sync/storageTypes";
import { layout } from "./layout";
import { ToolView } from "./tools/ToolView";
import { AgentEvent } from "@/sync/typesRaw";
import { sync } from '@/sync/sync';
import { Option } from './markdown/MarkdownView';
import { useSetting, useOutboxEntry, storage } from "@/sync/storage";
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { encodeFilePathParam } from '@/utils/filePathParam';

/**
 * What pressing a file path in a message does: open the file viewer for this session.
 *
 * A path the agent names is relative to the session's working tree — the viewer resolves it
 * against the same directory the daemon pinned — so the message only has to say which file.
 */
function useFilePress(sessionId: string) {
  const router = useRouter();
  return React.useCallback((path: string) => {
    router.push(`/session/${sessionId}/file?path=${encodeFilePathParam(path)}`);
  }, [router, sessionId]);
}

/**
 * Memoized because the chat list hands every cell a fresh `messages` array on each incoming
 * batch (see `applyMessages`), while the message objects inside it keep their identity. Without
 * this, one new message re-rendered the whole mounted window — measured at 60-250ms per batch,
 * spiking near a second on a busy session.
 */
export const MessageView = React.memo(function MessageView(props: {
  message: Message;
  metadata: Metadata | null;
  sessionId: string;
  getMessageById?: (id: string) => Message | null;
}) {
  if (props.message.kind === 'tool-call') {
    const name = (props.message as any).tool?.name;
    if (name === 'TaskCreate' || name === 'TaskUpdate' || name === 'TaskGet' || name === 'TaskList') {
      return null;
    }
  }
  return (
    <View style={styles.messageContainer} renderToHardwareTextureAndroid={true}>
      <View style={styles.messageContent}>
        <RenderBlock
          message={props.message}
          metadata={props.metadata}
          sessionId={props.sessionId}
          getMessageById={props.getMessageById}
        />
      </View>
    </View>
  );
});

// RenderBlock function that dispatches to the correct component based on message kind
function RenderBlock(props: {
  message: Message;
  metadata: Metadata | null;
  sessionId: string;
  getMessageById?: (id: string) => Message | null;
}): React.ReactElement {
  switch (props.message.kind) {
    case 'user-text':
      return <UserTextBlock message={props.message} sessionId={props.sessionId} />;

    case 'agent-text':
      return <AgentTextBlock message={props.message} sessionId={props.sessionId} />;

    case 'tool-call':
      return <ToolCallBlock
        message={props.message}
        metadata={props.metadata}
        sessionId={props.sessionId}
        getMessageById={props.getMessageById}
      />;

    case 'agent-event':
      return <AgentEventBlock event={props.message.event} metadata={props.metadata} />;


    default:
      // Exhaustive check - TypeScript will error if we miss a case
      const _exhaustive: never = props.message;
      throw new Error(`Unknown message kind: ${_exhaustive}`);
  }
}

function UserTextBlock(props: {
  message: UserTextMessage;
  sessionId: string;
}) {
  const outbox = useOutboxEntry(props.message.localId);
  const onFilePress = useFilePress(props.sessionId);
  const isSending = outbox?.status === 'sending';
  const isAcked = outbox?.status === 'acked';
  const isDelivered = outbox?.status === 'delivered';
  const isFailed = outbox?.status === 'failed';

  // Show green check briefly then remove on delivery
  React.useEffect(() => {
    if (isDelivered && props.message.localId) {
      const id = setTimeout(() => {
        storage.getState().removeOutboxEntry(props.message.localId!);
      }, 1500);
      return () => clearTimeout(id);
    }
  }, [isDelivered, props.message.localId]);

  const handleOptionPress = React.useCallback((option: Option) => {
    sync.sendMessage(props.sessionId, option.title);
  }, [props.sessionId]);

  const handleRetry = React.useCallback(() => {
    if (props.message.localId) {
      sync.retryMessage(props.message.localId);
    }
  }, [props.message.localId]);

  return (
    <View style={styles.userMessageContainer}>
      <View style={styles.userMessageRow}>
        {/* Status indicator to the left of the bubble */}
        {isSending && (
          <ActivityIndicator size="small" color="#8E8E93" style={styles.sendingSpinner} />
        )}
        {isAcked && (
          <Ionicons name="time-outline" size={14} color="#FF9500" style={styles.ackedIcon} />
        )}
        {isDelivered && (
          <Ionicons name="checkmark-circle" size={14} color="#34C759" style={styles.ackedIcon} />
        )}
        {isFailed && (
          <Pressable onPress={handleRetry} style={styles.retryButton} hitSlop={8}>
            <Ionicons name="alert-circle" size={18} color="#FF3B30" />
          </Pressable>
        )}
        <View
          testID={`user-message-bubble-${props.message.id}`}
          style={[styles.userMessageBubble, isSending && styles.userMessageBubbleSending, (isAcked || isDelivered) && styles.userMessageBubbleAcked]}
        >
          {props.message.meta?.origin === 'peer' && (
            <Text style={styles.peerMessageLabel}>{t('session.peerMessage')}</Text>
          )}
          {props.message.files && props.message.files.length > 0 && (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginBottom: 4 }}>
              {props.message.files.map((file, i) => (
                <Image
                  key={i}
                  source={{ uri: `data:${file.mimeType};base64,${file.data}` }}
                  style={{ width: 120, height: 120, borderRadius: 8 }}
                  contentFit="cover"
                />
              ))}
            </View>
          )}
          <MarkdownView
            markdown={props.message.displayText || props.message.text || ''}
            onOptionPress={handleOptionPress}
            onFilePress={onFilePress}
          />
        </View>
      </View>
    </View>
  );
}

/** Platform/infrastructure notices — meaningful but not conversational. Rendered as muted text bars. */
function isInfrastructureNotice(text: string): boolean {
  if (!text || typeof text !== 'string') return false;
  const t = text.trim();
  // Compaction / context-window notifications from the model provider
  if (/^Compacted Tip:/.test(t)) return true;
  if (/you have access to.*\d+M.*context/i.test(t)) return true;
  return false;
}

/** Hide only known CLI/system placeholders that should never be shown as bubbles (e.g. empty tool result). */
function isHiddenSystemToolResultText(text: string): boolean {
  if (!text || typeof text !== 'string') return true;
  const t = text.trim();
  if (t === '{"stdout":""}' || t === '{"stdout":"","exitCode":0}') return true;
  if (t.includes('"turnEnded":true') && t.includes('Turn completed; tool did not report end')) return true;
  if (t.includes('"aborted":true') && t.includes('Tool call ended without result')) return true;
  if (t.includes('"runningInBackground":true')) return true;
  return false;
}

function AgentTextBlock(props: {
  message: AgentTextMessage;
  sessionId: string;
}) {
  const experiments = useSetting('experiments');
  const onFilePress = useFilePress(props.sessionId);
  const handleOptionPress = React.useCallback((option: Option) => {
    sync.sendMessage(props.sessionId, option.title);
  }, [props.sessionId]);

  // Hide thinking messages unless experiments is enabled
  if (props.message.isThinking && !experiments) {
    return null;
  }
  if (isHiddenSystemToolResultText(props.message.text)) {
    return null;
  }

  // Infrastructure/compaction messages: render as muted notification bar
  // instead of a full chat bubble.
  if (isInfrastructureNotice(props.message.text)) {
    return (
      <View style={styles.agentEventContainer}>
        <Text style={styles.agentEventText}>{props.message.text}</Text>
      </View>
    );
  }

  return (
    <View style={[styles.agentMessageContainer, props.message.isThinking && { opacity: 0.3 }]}>
      <MarkdownView markdown={props.message.text} onOptionPress={handleOptionPress} onFilePress={onFilePress} />
    </View>
  );
}

function AgentEventBlock(props: {
  event: AgentEvent;
  metadata: Metadata | null;
}) {
  // Session protocol turn-end maps to ready; reducer filters it but guard here so nothing is rendered if it ever appears
  if (props.event.type === 'ready') {
    return null;
  }
  if (props.event.type === 'switch') {
    return (
      <View style={styles.agentEventContainer}>
        <Text style={styles.agentEventText}>{t('message.switchedToMode', { mode: props.event.mode })}</Text>
      </View>
    );
  }
  if (props.event.type === 'message') {
    return (
      <View style={styles.agentEventContainer}>
        <Text style={styles.agentEventText}>{props.event.message}</Text>
      </View>
    );
  }
  if (props.event.type === 'limit-reached') {
    const formatTime = (timestamp: number): string => {
      try {
        const date = new Date(timestamp * 1000); // Convert from Unix timestamp
        return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      } catch {
        return t('message.unknownTime');
      }
    };

    return (
      <View style={styles.agentEventContainer}>
        <Text style={styles.agentEventText}>
          {t('message.usageLimitUntil', { time: formatTime(props.event.endsAt) })}
        </Text>
      </View>
    );
  }
  return (
    <View style={styles.agentEventContainer}>
      <Text style={styles.agentEventText}>{t('message.unknownEvent')}</Text>
    </View>
  );
}

function ToolCallBlock(props: {
  message: ToolCallMessage;
  metadata: Metadata | null;
  sessionId: string;
  getMessageById?: (id: string) => Message | null;
}) {
  if (!props.message.tool) {
    return null;
  }
  return (
    <View style={styles.toolContainer}>
      <ToolView
        tool={props.message.tool}
        metadata={props.metadata}
        messages={props.message.children}
        sessionId={props.sessionId}
        messageId={props.message.id}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  messageContainer: {
    flexDirection: 'row',
    justifyContent: 'center',
  },
  messageContent: {
    flexDirection: 'column',
    flexGrow: 1,
    flexBasis: 0,
    maxWidth: layout.maxWidth,
  },
  userMessageContainer: {
    maxWidth: '100%',
    alignItems: 'flex-end',
    paddingHorizontal: 16,
    marginBottom: 14,
  },
  userMessageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: '76%',
    gap: 6,
  },
  userMessageBubble: {
    backgroundColor: theme.colors.userMessageBackground,
    maxWidth: '100%',
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    flexShrink: 1,
  },
  peerMessageLabel: {
    color: theme.colors.agentEventText,
    fontSize: 11,
    fontWeight: '600',
    marginTop: 2,
    marginBottom: 2,
  },
  userMessageBubbleSending: {
    opacity: 0.55,
  },
  userMessageBubbleAcked: {
    backgroundColor: 'rgba(52, 199, 89, 0.10)',
    borderLeftWidth: 3,
    borderLeftColor: '#34C759',
  },
  ackedIcon: {
    marginRight: 4,
  },
  sendingSpinner: {},
  retryButton: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  agentMessageContainer: {
    marginHorizontal: 16,
    marginBottom: 12,
    borderRadius: 16,
    // The full width of the feed, not the width of the widest thing inside.
    //
    // It was `flex-start`, which shrink-wraps: text still looked full width because a long
    // paragraph measures at the available width, but anything that sizes to its content — a
    // table, most visibly — came out as wide as its cells, and every `width: '100%'` inside it
    // resolved against that content width. That is why a table was much narrower than the body
    // text beside it, and why its cells wrapped in a sliver.
    alignSelf: 'stretch',
  },
  agentEventContainer: {
    marginHorizontal: 8,
    alignItems: 'center',
    paddingVertical: 8,
  },
  agentEventText: {
    color: theme.colors.agentEventText,
    fontSize: 14,
  },
  toolContainer: {
    marginHorizontal: 8,
  },
  debugText: {
    color: theme.colors.agentEventText,
    fontSize: 12,
  },
}));
