import * as React from "react";
import { View, Text, Pressable, Platform } from "react-native";
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Image } from 'expo-image';
import { MarkdownView } from "./markdown/MarkdownView";
import { t } from '@/text';
import { Typography } from '@/constants/Typography';
import { Message, UserTextMessage, AgentTextMessage, ToolCallMessage } from "@/sync/typesMessage";
import { Metadata } from "@/sync/storageTypes";
import { layout } from "./layout";
import { ToolView } from "./tools/ToolView";
import { AgentEvent } from "@/sync/typesRaw";
import { sync } from '@/sync/sync';
import * as Clipboard from 'expo-clipboard';
import { Option } from './markdown/MarkdownView';
import { useOutboxEntry, useSetting, storage } from "@/sync/storage";
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { sessionFileHref } from '@/utils/filePathParam';
import { formatMessageTime } from '@/sync/messageDividers';
import { MessageHoldOverlay, HoldAnchor } from './MessageHoldOverlay';
import { captureRef } from 'react-native-view-shot';
import { codeBlockTouchedRecently } from './markdown/codeSelection';
import { hapticsLight } from './haptics';
import { getAvailablePermissionModes } from './modelModeOptions';
import { getBuiltInProfile } from '@/sync/profileUtils';
import { Modal } from '@/modal';
import { compactionNoticeSubject } from '@/utils/compactionNotice';
import { AttachmentPreviewModal, isImageAttachment } from './AttachmentPreviewModal';
import { AttachmentFileCard } from './AttachmentFileCard';
import { usesMouseTextSelection } from '@/utils/platform';
import {
  failureActionForMessage,
  failureResolutionFromMetadata,
  getFailureResolution,
  isFailureMessageText,
  setFailureResolution,
  type FailureActionHandlers,
  type FailureResolution,
  type FailureSwitchTarget,
} from '@/utils/failureActions';

/**
 * What pressing a file path in a message does: open the file viewer for this session.
 *
 * A path the agent names is relative to the session's working tree — the viewer resolves it
 * against the same directory the daemon pinned — so the message only has to say which file.
 */
function useFilePress(sessionId: string) {
  const router = useRouter();
  return React.useCallback((path: string, line?: number, column?: number) => {
    router.push(sessionFileHref(sessionId, path, { line, column }) as any);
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
  /** The harness has accepted this prompt but its turn has not started yet. */
  queued?: boolean;
  /** Optimistic Agent API pending send status (the legacy outbox is not populated for it). */
  outboxStatus?: 'sending' | 'delivered' | 'failed';
  /** Detailed failure reason from the Agent API send, shown under a failed bubble. */
  sendError?: string;
  /** Retry handler for an optimistic Agent API send; defaults to the legacy outbox retry. */
  onRetry?: () => void;
  /** Retry / Switch / New chat actions for a legacy session service failure card. */
  failureAction?: FailureActionHandlers;
  /** Stable failure message identifier for local and shared resolution records. */
  failureResolutionId?: string;
  /** The composer's selected model, when a failure may offer to continue there. */
  failureSwitchTarget?: FailureSwitchTarget | null;
}) {
  const [hovered, setHovered] = React.useState(false);
  const [hold, setHold] = React.useState<{ text: string; anchor: HoldAnchor; snapshot?: { uri: string; width: number; height: number } } | null>(null);
  const mouseSelection = usesMouseTextSelection();
  const showTime = Platform.OS !== 'web' || hovered;
  const hoverProps = Platform.OS === 'web'
    ? ({
        onPointerEnter: () => setHovered(true),
        onPointerLeave: () => setHovered(false),
      } as any)
    : undefined;
  const containerRef = React.useRef<View>(null);
  const onLongPressCopy = React.useCallback(async (text: string, eventOrAnchor: any) => {
    if (!text) return;
    // Desktop's pointer selection owns messages; a held tool row keeps its quick subject copy
    // without opening the touch hold card.
    if (mouseSelection) {
      await Clipboard.setStringAsync(text);
      return;
    }
    // A code block's long press belongs to native text selection, not the message hold.
    if (codeBlockTouchedRecently()) return;
    hapticsLight();
    const given = eventOrAnchor && typeof eventOrAnchor.x === 'number' && typeof eventOrAnchor.y === 'number'
      ? eventOrAnchor as HoldAnchor
      : null;
    let anchor: HoldAnchor = given ?? {
      x: eventOrAnchor?.nativeEvent?.pageX ?? 0,
      y: eventOrAnchor?.nativeEvent?.pageY ?? 0,
      width: 0,
      height: 0,
    };
    const node = containerRef.current;
    if (!given && node) {
      anchor = await new Promise<HoldAnchor>((resolve) => {
        node.measureInWindow((x, y, width, height) => resolve({ x, y, width, height }));
      });
    }
    // The official client lifts a snapshot of the message block, so the lifted card keeps the
    // exact markdown/tool layout instead of re-rendering a plain text approximation. Capture
    // before the row is hidden; the transform fallback in the overlay covers web and failures.
    let snapshot: { uri: string; width: number; height: number } | undefined;
    if (Platform.OS !== 'web' && node && anchor.width > 0 && anchor.height > 0) {
      try {
        const uri = await captureRef(node, { format: 'png', quality: 1, result: 'tmpfile' });
        snapshot = { uri, width: anchor.width, height: anchor.height };
      } catch {
        // Keep the text card; a failed capture must not make the message un-liftable.
      }
    }
    setHold({ text, anchor, snapshot });
  }, [mouseSelection]);
  if (props.message.kind === 'tool-call') {
    const name = (props.message as any).tool?.name;
    if (name === 'TaskCreate' || name === 'TaskUpdate' || name === 'TaskGet' || name === 'TaskList') {
      return null;
    }
  }
  return (
    <View ref={containerRef} style={[styles.messageContainer, hold !== null && { opacity: 0 }]} renderToHardwareTextureAndroid={true} {...hoverProps}>
      <View style={styles.messageContent}>
        <RenderBlock
          message={props.message}
          metadata={props.metadata}
          sessionId={props.sessionId}
          getMessageById={props.getMessageById}
          showTime={showTime}
          onLongPressCopy={onLongPressCopy}
          queued={props.queued}
          outboxStatus={props.outboxStatus}
          sendError={props.sendError}
          onRetry={props.onRetry}
          failureAction={props.failureAction}
          failureResolutionId={props.failureResolutionId}
          failureSwitchTarget={props.failureSwitchTarget}
        />
      </View>
      {!mouseSelection && (
        <MessageHoldOverlay
          visible={hold !== null}
          text={hold?.text ?? ''}
          anchor={hold?.anchor ?? { x: 0, y: 0, width: 0, height: 0 }}
          snapshot={hold?.snapshot}
          align={props.message.kind === 'user-text' ? 'right' : 'left'}
          onClose={() => setHold(null)}
        />
      )}
    </View>
  );
});

// RenderBlock function that dispatches to the correct component based on message kind
function RenderBlock(props: {
  message: Message;
  metadata: Metadata | null;
  sessionId: string;
  getMessageById?: (id: string) => Message | null;
  showTime: boolean;
  onLongPressCopy: (text: string, event: any) => void;
  queued?: boolean;
  outboxStatus?: 'sending' | 'delivered' | 'failed';
  sendError?: string;
  onRetry?: () => void;
  failureAction?: FailureActionHandlers;
  failureResolutionId?: string;
  failureSwitchTarget?: FailureSwitchTarget | null;
}): React.ReactElement {
  switch (props.message.kind) {
    case 'user-text':
      return <UserTextBlock message={props.message} sessionId={props.sessionId} onLongPressCopy={props.onLongPressCopy} queued={props.queued} outboxStatus={props.outboxStatus} sendError={props.sendError} onRetry={props.onRetry} />;

    case 'agent-text':
      // Desktop's settled turn owns the copy action on its Completed line; drawing the inline
      // meta row too put two copy buttons under the same answer. New iOS keeps its inline row.
      return <AgentTextBlock
        message={props.message}
        sessionId={props.sessionId}
        showTime={props.showTime}
        onLongPressCopy={props.onLongPressCopy}
        hideCopy={Platform.OS === 'web'
          || Platform.OS === 'macos'
          || props.metadata?.flavor === 'happy-agent'
          || props.metadata?.flavor === 'happy'}
      />;

    case 'tool-call':
      return <ToolCallBlock
        message={props.message}
        metadata={props.metadata}
        sessionId={props.sessionId}
        getMessageById={props.getMessageById}
        onLongPressCopy={props.onLongPressCopy}
      />;

    case 'agent-event':
      return (
        <AgentEventBlock
          event={props.message.event}
          metadata={props.metadata}
          messageId={props.message.id}
          sessionId={props.sessionId}
          failureAction={props.failureAction}
          failureResolutionId={props.failureResolutionId}
          failureSwitchTarget={props.failureSwitchTarget}
        />
      );


    default:
      // Exhaustive check - TypeScript will error if we miss a case
      const _exhaustive: never = props.message;
      throw new Error(`Unknown message kind: ${_exhaustive}`);
  }
}

function UserTextBlock(props: {
  message: UserTextMessage;
  sessionId: string;
  onLongPressCopy: (text: string, event: any) => void;
  queued?: boolean;
  outboxStatus?: 'sending' | 'delivered' | 'failed';
  sendError?: string;
  onRetry?: () => void;
}) {
  const { theme } = useUnistyles();
  const outbox = useOutboxEntry(props.message.localId);
  const onFilePress = useFilePress(props.sessionId);
  const mouseSelection = usesMouseTextSelection();
  const copyText = props.message.displayText || props.message.text || '';
  const [copied, setCopied] = React.useState(false);
  const copiedTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const bubbleRef = React.useRef<View>(null);
  const handleLongPress = React.useCallback((event: any) => {
    const node = bubbleRef.current;
    if (!node) {
      props.onLongPressCopy(copyText, event);
      return;
    }
    node.measureInWindow((x, y, width, height) => {
      props.onLongPressCopy(copyText, { x, y, width, height });
    });
  }, [copyText, props.onLongPressCopy]);
  const isSending = props.outboxStatus === 'sending' || outbox?.status === 'sending';
  const isAcked = outbox?.status === 'acked';
  const isDelivered = props.outboxStatus === 'delivered' || outbox?.status === 'delivered';
  const isFailed = props.outboxStatus === 'failed' || outbox?.status === 'failed';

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
    if (props.onRetry) {
      props.onRetry();
      return;
    }
    if (props.message.localId) {
      sync.retryMessage(props.message.localId);
    }
  }, [props.message.localId, props.onRetry]);

  const copyMessage = React.useCallback(async () => {
    if (!copyText) return;
    await Clipboard.setStringAsync(copyText);
    setCopied(true);
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(false), 1600);
  }, [copyText]);

  React.useEffect(() => () => {
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
  }, []);

  const isQueued = props.queued === true;
  const bubbleStyle = [styles.userMessageBubble, isSending && styles.userMessageBubbleSending, isQueued && styles.userMessageBubbleQueued];
  const bubbleBody = (
    <>
      {props.message.meta?.origin === 'peer' && (
        <Text style={styles.peerMessageLabel}>{t('session.peerMessage')}</Text>
      )}
      {props.message.files && props.message.files.length > 0 && (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginBottom: 4 }}>
          {props.message.files.map((file, i) => (
            isImageAttachment(file) ? (
              <Pressable
                key={i}
                testID={`user-attachment-image-${i}`}
                accessibilityRole="button"
                accessibilityLabel={file.name || t('files.file')}
                onPress={() => Modal.show({ component: AttachmentPreviewModal, props: { file } })}
                style={({ pressed }) => [{ borderRadius: 8, overflow: 'hidden', opacity: pressed ? 0.8 : 1 }]}
              >
                <Image
                  source={{ uri: `data:${file.mimeType};base64,${file.data}` }}
                  style={{ width: 120, height: 120, borderRadius: 8 }}
                  contentFit="cover"
                />
              </Pressable>
            ) : (
              <AttachmentFileCard
                key={i}
                testID={`user-attachment-file-${i}`}
                file={file}
                sessionId={props.sessionId}
                sending={isSending}
              />
            )
          ))}
        </View>
      )}
      <MarkdownView
        markdown={copyText}
        onOptionPress={handleOptionPress}
        onFilePress={onFilePress}
        selectable={mouseSelection}
        shrinkToContent
      />
      {/* Telegram's own-bubble foot: the clock, time and delivery mark
          stay inside the bubble, after the words. */}
      <View style={styles.userFoot}>
        <Text style={styles.userFootTime}>{formatMessageTime(props.message.createdAt, undefined, t('time.yesterday'))}</Text>
        {isFailed ? (
          <Pressable
            onPress={handleRetry}
            hitSlop={8}
            testID={`user-message-retry-${props.message.id}`}
            accessibilityRole="button"
            accessibilityLabel={t('message.sendFailed')}
            style={styles.userRetry}
          >
            <Ionicons name="alert-circle" size={13} color={theme.colors.textDestructive} />
            <Text style={styles.userRetryText} numberOfLines={1}>{t('message.sendFailed')}</Text>
          </Pressable>
        ) : isQueued ? (
          <View style={styles.userDeliveryMark}>
            <Ionicons name="time-outline" size={12} color={theme.colors.textSecondary} />
          </View>
        ) : isSending ? (
          <View style={styles.userDeliveryMark}>
            <Ionicons name="time-outline" size={12} color={theme.colors.textSecondary} />
          </View>
        ) : isAcked ? (
          <View style={styles.userDeliveryMark}>
            <Ionicons name="checkmark" size={13} color={theme.colors.textSecondary} />
          </View>
        ) : (
          <View style={styles.userDeliveryMark}>
            <Ionicons name="checkmark-done" size={15} color={theme.colors.textSecondary} />
          </View>
        )}
        {mouseSelection && (
          <Pressable
            testID={`user-message-copy-${props.message.id}`}
            onPress={() => { void copyMessage(); }}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={t('common.copy')}
            style={({ pressed }) => [styles.userDeliveryMark, { opacity: pressed ? 0.45 : 0.7 }]}
          >
            <Ionicons
              name={copied ? 'checkmark-outline' : 'copy-outline'}
              size={12}
              color={copied ? theme.colors.success : theme.colors.textSecondary}
            />
          </Pressable>
        )}
      </View>
    </>
  );
  return (
    <View style={[styles.userMessageContainer, isQueued && styles.userMessageContainerQueued]}>
      <View style={styles.userMessageRow}>
        {mouseSelection ? (
          <View
            ref={bubbleRef}
            testID={`user-message-bubble-${props.message.id}`}
            accessibilityState={{ busy: isQueued || undefined }}
            style={bubbleStyle}
          >
            {bubbleBody}
          </View>
        ) : (
          <Pressable
            ref={bubbleRef}
            testID={`user-message-bubble-${props.message.id}`}
            accessibilityState={{ busy: isQueued || undefined }}
            onLongPress={handleLongPress}
            delayLongPress={400}
            style={bubbleStyle}
          >
            {bubbleBody}
          </Pressable>
        )}
      </View>
      {isFailed && (props.sendError || outbox?.failReason) ? (
        <Text
          testID={`user-message-error-${props.message.id}`}
          selectable
          style={styles.userSendError}
        >
          {props.sendError || outbox?.failReason}
        </Text>
      ) : null}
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
  showTime: boolean;
  onLongPressCopy: (text: string, event: any) => void;
  /** Happy Agent's closing status row carries the copy action, as desktop and native do. */
  hideCopy?: boolean;
}) {
  const { theme } = useUnistyles();
  const onFilePress = useFilePress(props.sessionId);
  const mouseSelection = usesMouseTextSelection();
  const blockRef = React.useRef<View>(null);
  const handleOptionPress = React.useCallback((option: Option) => {
    sync.sendMessage(props.sessionId, option.title);
  }, [props.sessionId]);
  const handleLongPress = React.useCallback((event: any) => {
    const node = blockRef.current;
    if (!node) {
      props.onLongPressCopy(props.message.text, event);
      return;
    }
    node.measureInWindow((x, y, width, height) => {
      props.onLongPressCopy(props.message.text, { x, y, width, height });
    });
  }, [props.message.text, props.onLongPressCopy]);

  // Thinking is private model state. The desktop client does not draw it, and a mobile client
  // must not spend a reader's screen or bandwidth on it; the transcript's status line already
  // says the turn is thinking.
  if (props.message.isThinking || props.message.text.length === 0) {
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

  const blockStyle = [styles.agentMessageContainer, props.message.isThinking && { opacity: 0.3 }];
  const blockBody = (
    <>
      {/* The hold menu carries Copy and Select; Select opens the in-place
          selection card, not a pushed page. Desktop selects in place instead. */}
      <View style={props.hideCopy ? styles.happyClosingBody : undefined}>
        <MarkdownView
          markdown={props.message.text}
          onOptionPress={handleOptionPress}
          onFilePress={onFilePress}
          selectable={mouseSelection}
        />
      </View>
      {!props.hideCopy && (
        <View style={styles.agentMetaRow}>
          <Pressable
            onPress={() => { void Clipboard.setStringAsync(props.message.text); }}
            hitSlop={10}
            style={({ pressed }) => [styles.copyButton, { opacity: pressed ? 0.5 : 0.55 }]}
            accessibilityRole="button"
            accessibilityLabel={t('common.copy')}
          >
            <Ionicons name="copy-outline" size={16} color={theme.colors.text} />
          </Pressable>
          {Platform.OS === 'web' && props.showTime && (
            <Text style={styles.asideTime}>{formatMessageTime(props.message.createdAt, undefined, t('time.yesterday'))}</Text>
          )}
        </View>
      )}
    </>
  );
  return mouseSelection ? (
    <View
      ref={blockRef}
      testID={`agent-message-block-${props.message.id}`}
      style={blockStyle}
    >
      {blockBody}
    </View>
  ) : (
    <Pressable
      ref={blockRef}
      testID={`agent-message-block-${props.message.id}`}
      onLongPress={handleLongPress}
      delayLongPress={400}
      style={blockStyle}
    >
      {blockBody}
    </Pressable>
  );
}

function AgentEventBlock(props: {
  event: AgentEvent;
  metadata: Metadata | null;
  messageId: string;
  sessionId: string;
  failureAction?: FailureActionHandlers;
  failureResolutionId?: string;
  failureSwitchTarget?: FailureSwitchTarget | null;
}) {
  const { theme } = useUnistyles();
  const router = useRouter();
  const profiles = useSetting('profiles');
  const failureText = props.event.type === 'message' && isFailureMessageText(props.event.message)
    ? props.event.message
    : null;
  const switchTarget = props.failureSwitchTarget ?? null;
  const failure = props.event.type === 'message' ? props.event.failure : undefined;
  const resolutionId = props.failureResolutionId ?? props.messageId;
  const actionKind = failureText !== null
    ? failureActionForMessage(failureText, failure, switchTarget)
    : 'retry';
  const [resolution, setResolution] = React.useState<FailureResolution | undefined>(() =>
    failureText !== null ? getFailureResolution(props.sessionId, resolutionId) : undefined);
  const sharedResolution = failureText !== null
    ? failureResolutionFromMetadata(props.metadata?.failureResolutions?.[resolutionId])
    : undefined;
  const activeResolution = resolution ?? sharedResolution;
  const onFailureAction = failureText === null
    ? undefined
    : actionKind === 'retry'
      ? props.failureAction?.onRetry
      : actionKind === 'switch'
        ? props.failureAction?.onSwitch
        : props.failureAction?.onNewChat;
  const motionRef = React.useRef(false);
  const handleFailureAction = React.useCallback(async () => {
    if (motionRef.current || activeResolution !== undefined || onFailureAction === undefined) return;
    motionRef.current = true;
    try {
      await onFailureAction();
      const next: FailureResolution = actionKind === 'retry'
        ? 'retried'
        : actionKind === 'switch' && switchTarget
          ? { switchedTo: switchTarget.label }
          : 'handled';
      setFailureResolution(props.sessionId, resolutionId, next);
      setResolution(next);
    } catch (error) {
      Modal.alert(
        t('common.error'),
        error instanceof Error ? error.message : String(error),
        [{ text: t('common.ok') }],
      );
    } finally {
      motionRef.current = false;
    }
  }, [actionKind, activeResolution, onFailureAction, props.sessionId, resolutionId, switchTarget]);
  // Turn boundaries are grouping data, not rows of their own.
  if (props.event.type === 'ready' || props.event.type === 'turn-start' || props.event.type === 'queue' || props.event.type === 'prompt-state') {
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
    // Session service `Error:` events are the legacy failure card: keep them
    // distinct and always visible when their turn folds. Typed metadata from
    // Happy Harness picks Retry, Switch to the composer's model, or New chat;
    // legacy envelopes fall back to their text. A local persisted record keeps
    // what the reader did because no resolution envelope is sent back.
    if (failureText !== null) {
      const actionLabel = actionKind === 'retry'
        ? t('common.retry')
        : actionKind === 'switch' && switchTarget
          ? t('session.failureSwitchTo', { model: switchTarget.label })
          : t('sidebar.newChat');
      const resolutionText = activeResolution === undefined
        ? null
        : activeResolution === 'retried'
          ? t('session.failureRetried')
          : activeResolution === 'handled'
            ? t('session.failureHandled')
            : t('session.failureSwitched', { model: activeResolution.switchedTo });
      return (
        <View testID={`agent-failure-${props.messageId}`} style={styles.failureCard}>
          <View style={styles.failureHeader}>
            <Ionicons
              name="alert-circle-outline"
              size={16}
              color={theme.colors.box.error.text}
            />
            <Text style={styles.failureTitle}>{t('session.failureTitle')}</Text>
          </View>
          <Text selectable style={styles.failureText}>{props.event.message}</Text>
          {resolutionText !== null ? (
            <View testID={`agent-failure-resolution-${props.messageId}`} style={styles.failureResolution}>
              <Ionicons
                name={activeResolution === 'retried' || activeResolution === 'handled' ? 'refresh-outline' : 'swap-horizontal-outline'}
                size={14}
                color={theme.colors.textSecondary}
              />
              <Text style={styles.failureResolutionText}>{resolutionText}</Text>
            </View>
          ) : onFailureAction !== undefined ? (
            <Pressable
              testID={`agent-failure-action-${props.messageId}`}
              onPress={() => { void handleFailureAction(); }}
              accessibilityRole="button"
              hitSlop={8}
              style={({ pressed }) => [styles.failureAction, { opacity: pressed ? 0.5 : 1 }]}
            >
              <Text style={styles.failureActionText}>{actionLabel}</Text>
            </Pressable>
          ) : null}
        </View>
      );
    }
    return (
      <View style={styles.agentEventContainer}>
        <Text style={styles.agentEventText}>{props.event.message}</Text>
      </View>
    );
  }
  if (props.event.type === 'configuration') {
    const permissionModes = getAvailablePermissionModes(props.metadata?.flavor, props.metadata, t);
    const permissionLabel = (value: string) =>
      permissionModes.find((option) => option.key === value)?.name ?? value;
    const profileLabel = (value: string) => {
      if (!value) return t('agentInput.profile.none');
      const profile = profiles.find((candidate) => candidate.id === value) ?? getBuiltInProfile(value);
      return profile?.name ?? value;
    };
    const providerLabel = (value: string) => {
      if (!value) return '';
      if (value.startsWith('happy-profile:')) {
        return profileLabel(value.slice('happy-profile:'.length));
      }
      if (value.startsWith('happy-smart:')) {
        return t('agentInput.profile.smartProfile');
      }
      if (value === 'happy') {
        return t('agentInput.agent.happyAgent');
      }
      return value;
    };
    return (
      <View testID={`agent-configuration-${props.messageId}`} style={styles.agentEventContainer}>
        {props.event.changes.map((change, index) => {
          const before = change.before ?? '';
          const after = change.after ?? '';
          const text = change.field === 'model'
            ? t('session.configuration.model', { before, after })
            : change.field === 'effort'
              ? t('session.configuration.effort', { before, after })
              : change.field === 'permissions'
                ? t('session.configuration.permissions', {
                    before: permissionLabel(before),
                    after: permissionLabel(after),
                  })
                : change.field === 'profile'
                  ? t('session.configuration.profile', {
                      before: profileLabel(before),
                      after: profileLabel(after),
                    })
                  : change.field === 'provider'
                    ? t('session.configuration.provider', {
                        before: providerLabel(before),
                        after: providerLabel(after),
                      })
                    : `${before} → ${after}`;
          return (
            <Text
              key={`${change.field}-${index}`}
              testID={`agent-configuration-${props.messageId}-${change.field}`}
              style={styles.agentEventText}
            >
              {text}
            </Text>
          );
        })}
      </View>
    );
  }
  if (props.event.type === 'compaction') {
    const ev = props.event;
    const failed = ev.status === 'failed';
    const label = ev.status === 'running'
      ? t('session.compaction.running')
      : ev.status === 'completed'
        ? t('session.compaction.completed')
        : ev.status === 'cancelled'
          ? t('session.compaction.cancelled')
          : t('session.compaction.failed');
    const subject = compactionNoticeSubject(ev);
    const subjectText = subject === null
      ? null
      : subject.kind === 'range'
        ? t('session.compaction.tokenRange', { before: subject.before, after: subject.after })
        : subject.kind === 'from'
          ? t('session.compaction.fromTokens', { tokens: subject.before })
          : t('session.compaction.toTokens', { tokens: subject.after });
    const ink = failed ? theme.colors.box.error.text : theme.colors.textSecondary;
    return (
      <Pressable
        testID={`agent-compaction-${props.messageId}`}
        onPress={() => {
          router.push(`/session/${props.sessionId}/message/${props.messageId}`);
        }}
        accessibilityRole="button"
        style={({ pressed }) => [styles.compactionRow, pressed && { opacity: 0.7 }]}
      >
        <View testID={`agent-compaction-${props.messageId}-icon`} style={styles.compactionIcon}>
          <Ionicons
            name={failed ? 'alert-circle-outline' : 'funnel-outline'}
            size={16}
            color={ink}
          />
        </View>
        <View style={styles.compactionBody}>
          <View style={styles.compactionHeadline}>
            <Text testID={`agent-compaction-${props.messageId}-label`} style={[styles.compactionVerb, { color: ink }]}>
              {label}
            </Text>
            {subjectText !== null ? (
              <Text testID={`agent-compaction-${props.messageId}-subject`} style={[styles.compactionSubject, { color: ink }]}>
                {subjectText}
              </Text>
            ) : null}
          </View>
          {failed && ev.failureReason ? (
            <Text testID={`agent-compaction-${props.messageId}-failure`} style={styles.compactionFailure}>
              {ev.failureReason}
            </Text>
          ) : null}
        </View>
      </Pressable>
    );
  }
  if (props.event.type === 'safeguard') {
    const ev = props.event;
    const unknownModel = t('message.safeguardUnknownModel');
    const headline = ev.kind === 'fallback'
      ? t('message.safeguardFallback', {
          original: ev.originalModel ?? unknownModel,
          fallback: ev.fallbackModel ?? unknownModel,
        })
      : ev.originalModel
        ? t('message.safeguardStopped', { model: ev.originalModel })
        : ev.detail ?? t('message.safeguardStoppedUnknown');
    return (
      <View style={styles.agentEventContainer}>
        <Text style={styles.agentEventText}>{headline}</Text>
        {ev.explanation ? (
          <Text style={styles.agentEventDetail}>
            {t('message.safeguardReason', { reason: ev.explanation })}
          </Text>
        ) : null}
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
  onLongPressCopy?: (text: string, event: any) => void;
}) {
  if (!props.message.tool) {
    return null;
  }
  return (
    <View testID={`tool-message-${props.message.id}`} style={styles.toolContainer}>
      <ToolView
        tool={props.message.tool}
        metadata={props.metadata}
        messages={props.message.children}
        sessionId={props.sessionId}
        messageId={props.message.id}
        onLongPressCopy={props.onLongPressCopy}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  /** The native Copy card lifts the message it belongs to; the row stays in
      place for layout, but reads as raised while the card is open. */
  messageLifted: {
    transform: [{ scale: 1.02 }],
    zIndex: 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.12,
    shadowRadius: 16,
    elevation: 8,
  },
  messageContainer: {
    flexDirection: 'row',
    justifyContent: 'center',
  },
  messageContent: {
    flexDirection: 'column',
    flexGrow: 1,
    flexBasis: 0,
  },
  userMessageContainer: {
    maxWidth: '100%',
    alignItems: 'flex-end',
    paddingLeft: 16,
    // New iOS keeps the native compact gutter; only the desktop shell carries desktop's
    // wider user/assistant asymmetry.
    paddingRight: (Platform.OS === 'web' || Platform.OS === 'macos') ? 14 : 16,
    marginBottom: 14,
  },
  userMessageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    maxWidth: '100%',
    gap: 6,
    // Desktop's own bubble lives in the right-aligned 76% of the content column; its left
    // edge stays clear of the assistant prose's 30px start instead of running up against it.
    ...((Platform.OS === 'web' || Platform.OS === 'macos')
      ? { width: '100%', justifyContent: 'flex-end' }
      : {}),
  },
  userMessageBubble: {
    backgroundColor: theme.colors.userMessageBackground,
    maxWidth: (Platform.OS === 'web' || Platform.OS === 'macos') ? '76%' : '100%',
    paddingHorizontal: 12,
    paddingVertical: 4,
    borderRadius: 12,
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
  userMessageContainerQueued: {
    opacity: 0.62,
  },
  userMessageBubbleQueued: {
    borderWidth: 1,
    borderColor: theme.colors.box.warning.border,
    backgroundColor: theme.colors.box.warning.background,
  },
  userFoot: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-end',
    gap: 5,
    height: 14,
    marginTop: 1,
  },
  userFootTime: {
    fontSize: 11,
    lineHeight: 14,
    color: theme.colors.textSecondary,
    ...Typography.mono('regular'),
  },
  userDeliveryMark: {
    width: 14,
    height: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  userRetry: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  userRetryText: {
    fontSize: 11,
    lineHeight: 14,
    color: theme.colors.textDestructive,
    ...Typography.ui('regular'),
  },
  userSendError: {
    maxWidth: '100%',
    marginTop: 4,
    fontSize: 11,
    lineHeight: 15,
    color: theme.colors.textDestructive,
    textAlign: 'right',
    ...Typography.mono('regular'),
  },
  agentMessageContainer: {
    marginLeft: 16,
    // Desktop closes an assistant message 64px from the column edge; the user bubble only 28px.
    marginRight: (Platform.OS === 'web' || Platform.OS === 'macos') ? 50 : 16,
    marginBottom: 10,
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
  agentMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 4,
  },
  /** Desktop's closing message has no gap between its author line and prose; the
      markdown block's own 8px top margin is what the identity row already accounts for.
      New iOS draws no identity row above normal turns, so it keeps its own spacing. */
  happyClosingBody: {
    marginTop: (Platform.OS === 'web' || Platform.OS === 'macos') ? -8 : 0,
  },
  copyButton: {
    width: 20,
    height: 20,
    alignItems: 'flex-start',
    justifyContent: 'center',
  },
  asideTime: {
    fontSize: 11,
    lineHeight: 22,
    color: theme.colors.textSecondary,
    ...Typography.mono('regular'),
  },
  agentEventContainer: {
    marginHorizontal: 8,
    alignItems: 'center',
    paddingVertical: 8,
  },
  failureCard: {
    marginLeft: 16,
    marginRight: (Platform.OS === 'web' || Platform.OS === 'macos') ? 50 : 16,
    marginVertical: 4,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.colors.box.error.border,
    backgroundColor: theme.colors.box.error.background,
  },
  failureHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  failureTitle: {
    fontSize: 14,
    lineHeight: 20,
    color: theme.colors.box.error.text,
    ...Typography.ui('semiBold'),
  },
  failureText: {
    marginTop: 4,
    fontSize: 14,
    lineHeight: 20,
    color: theme.colors.box.error.text,
    ...Typography.ui('regular'),
  },
  failureResolution: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 8,
  },
  failureResolutionText: {
    fontSize: 14,
    lineHeight: 20,
    color: theme.colors.textSecondary,
    ...Typography.ui('regular'),
  },
  failureAction: {
    alignSelf: 'flex-start',
    marginTop: 8,
    paddingVertical: 2,
  },
  failureActionText: {
    fontSize: 14,
    lineHeight: 20,
    color: theme.colors.textLink,
    ...Typography.ui('medium'),
  },
  agentEventText: {
    color: theme.colors.agentEventText,
    fontSize: 14,
    textAlign: 'center',
  },
  agentEventDetail: {
    color: theme.colors.agentEventText,
    fontSize: 12,
    marginTop: 4,
    textAlign: 'center',
    opacity: 0.75,
  },
  compactionRow: {
    marginLeft: 16,
    marginRight: (Platform.OS === 'web' || Platform.OS === 'macos') ? 50 : 16,
    marginVertical: 4,
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  compactionIcon: {
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  compactionBody: {
    flex: 1,
    minHeight: 20,
    justifyContent: 'center',
  },
  compactionHeadline: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: 6,
  },
  compactionVerb: {
    fontSize: 14,
    lineHeight: 20,
    ...Typography.ui('medium'),
  },
  compactionSubject: {
    fontSize: 14,
    lineHeight: 20,
    flexShrink: 1,
    ...Typography.ui('regular'),
  },
  compactionFailure: {
    color: theme.colors.box.error.text,
    fontSize: 12,
    lineHeight: 17,
    marginTop: 2,
    ...Typography.ui('regular'),
  },
  toolContainer: {
    marginLeft: 8,
    // Cards attend the assistant lane: 12px past the prose edge, like desktop code blocks.
    marginRight: (Platform.OS === 'web' || Platform.OS === 'macos') ? 38 : 8,
  },
  debugText: {
    color: theme.colors.agentEventText,
    fontSize: 12,
  },
}));
