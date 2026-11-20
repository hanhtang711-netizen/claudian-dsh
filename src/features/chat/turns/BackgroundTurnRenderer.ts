import type { ProviderBackgroundEventScope, ProviderBackgroundOutputEvent, ProviderRequestedEventScope } from '@/core/execution';
import { TOOL_AGENT_OUTPUT } from '@/core/tools/toolNames';
import type { ChatMessage, StreamChunk } from '@/core/types';
import type { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { recordNotificationPredecessors, recordResponseContinuation } from '@/features/chat/rendering/NotificationBoundaries';
import { providerOutputEventToStreamChunk } from '@/features/chat/rendering/providerOutputChunks';
import { getAutomaticNotificationPredecessor, hasResponseOutput, isStandaloneTaskNotification } from '@/features/chat/rendering/ResponseLayout';
import { ChatState } from '@/features/chat/state/ChatState';
import {
  continueResponseAfterNotification,
  getTrailingNotificationsEnd,
  getTurnIdentity,
  markStoppedTurn,
  type StoppedTurnEvents,
} from '@/features/chat/turns/ResponseContinuation';
import type { StreamController } from '@/features/chat/turns/StreamController';

export interface BackgroundTurnRenderHost {
  readonly state: ChatState;
  readonly renderer: MessageRenderer | null;
  readonly stream: StreamController;
  createMessageId(): string;
}

interface BackgroundTurnRenderResult {
  spans: readonly BackgroundTurnRenderSpan[];
  metadata: { assistantMessageId?: string };
  /** The terminal event of a stopped native turn; its last reply shows the interrupt as a live Stop does. */
  interruptedAt?: ProviderBackgroundEventScope;
}

export interface BackgroundTurnRenderSpan {
  events: ProviderBackgroundOutputEvent[];
  target?: BackgroundTurnRenderTarget;
}

export interface BackgroundTurnRenderTarget {
  readonly message: ChatMessage;
}

/** Inserts a reply mid-transcript instead of appending an automatic response. */
export interface BackgroundTurnPlacement {
  readonly index: number;
  /** The message whose rendering the reply follows. */
  readonly after?: string;
  readonly automatic: boolean;
}

/** Reserve transcript order before asynchronous rendering or later input. */
export function reserveBackgroundTurn(
  host: Pick<BackgroundTurnRenderHost, 'state' | 'renderer' | 'createMessageId'>,
  placement?: BackgroundTurnPlacement,
): BackgroundTurnRenderTarget {
  const message: ChatMessage = {
    id: host.createMessageId(), role: 'assistant', isAutomaticResponse: placement?.automatic ?? true,
    content: '', timestamp: Date.now(), toolCalls: [], contentBlocks: [],
  };
  const messages = host.state.messages;
  const index = placement?.index ?? messages.length;
  const previous = messages[index - 1];
  if (isStandaloneTaskNotification(previous)) recordResponseContinuation(message, previous);
  if (placement) {
    messages.splice(index, 0, message);
    host.state.messages = messages;
  } else {
    host.state.addMessage(message);
  }
  const element = host.renderer?.addMessage(message, placement?.after) ?? null;
  if (element) element.hidden = true;
  return { message };
}

export function discardBackgroundTurn(host: Pick<BackgroundTurnRenderHost, 'state' | 'renderer'>, target: BackgroundTurnRenderTarget): void {
  const { state } = host;
  host.renderer?.removeMessage(target.message.id);
  if (state.messages.includes(target.message)) {
    state.messages = state.messages.filter(message => message !== target.message);
  }
}

/** The caller admits live session events; detaching the transcript must not drop a notification. */
export function renderSessionTaskNotification(
  host: Pick<BackgroundTurnRenderHost, 'state' | 'renderer' | 'createMessageId'>,
  content: string,
  afterRequestedEvent?: ProviderRequestedEventScope,
  afterBackgroundEvent?: ProviderBackgroundEventScope,
): void {
  const message: ChatMessage = {
    id: host.createMessageId(), role: 'assistant', isAutomaticResponse: true,
    content: '', timestamp: Date.now(),
    contentBlocks: [{ type: 'task_notification', content }],
  };
  recordNotificationPredecessors(message, afterRequestedEvent, afterBackgroundEvent);
  host.state.addMessage(message);
  const followArrival = host.renderer?.follow.holdArrival();
  const element = host.renderer?.addMessage(message) ?? null;
  const contentEl = element?.querySelector<HTMLElement>('.claudian-message-content');
  if (contentEl) host.renderer?.renderTaskNotification(contentEl, content);
  followArrival?.();
}

function isVisibleAutoTurnChunk(chunk: StreamChunk, hiddenToolIds: Set<string>): boolean {
  switch (chunk.type) {
    case 'text':
      return chunk.content.trim().length > 0;
    case 'thinking':
    case 'citations':
    case 'notice':
    case 'error':
    case 'tool_output':
    case 'context_compacted':
    case 'stop_hook':
    case 'task_notification':
    case 'subagent_tool_use':
    case 'subagent_tool_result':
      return true;
    case 'tool_use':
      return chunk.name !== TOOL_AGENT_OUTPUT;
    case 'tool_result':
      return !hiddenToolIds.has(chunk.id);
    default:
      return false;
  }
}

/**
 * The stopped input span's last message carries the interrupt: its last reply, or a
 * notification that trailed it; a span without output keeps a bare marker after its
 * reserved position and trailing notifications, as replay records it. Returns the
 * message whose finalization folds the turn.
 */
function markInterruptedTurn(
  host: BackgroundTurnRenderHost,
  stopped: readonly ChatMessage[],
  anchor: ChatMessage | undefined,
  terminal: ProviderBackgroundEventScope,
): ChatMessage | undefined {
  const messages = host.state.messages;
  // Only notifications the turn received before it ended belong to it.
  const turn: StoppedTurnEvents = { scope: terminal, through: terminal.sequence - 1 };
  const reply = stopped.at(-1);
  if (!reply) {
    const marker: ChatMessage = {
      id: host.createMessageId(), role: 'assistant', content: '', timestamp: Date.now(), isInterrupt: true,
      turnId: getTurnIdentity(terminal),
    };
    const index = getTrailingNotificationsEnd(messages, anchor ? messages.indexOf(anchor) : -1, turn);
    messages.splice(index + 1, 0, marker);
    host.state.messages = messages;
    const contentEl = host.renderer?.addMessage(marker, messages[index]?.id).querySelector<HTMLElement>('.claudian-message-content');
    if (contentEl) host.renderer?.appendInterruptIndicator(contentEl);
    return undefined;
  }
  // The span is one native turn with no completion, like a stopped requested reply.
  for (const segment of stopped) {
    segment.turnId = getTurnIdentity(terminal);
    segment.completedAt = undefined;
  }
  return markStoppedTurn(host.renderer, reply, host.renderer?.getMessageContentEl(reply.id) ?? null, messages, turn);
}

/** One automatic turn's live render buffers, isolated from requested and other background turns. */
export class BackgroundTurnRenderer {
  private readonly state: ChatState;
  private readonly stream: StreamController;
  private readonly segments: ChatMessage[] = [];
  private readonly hiddenToolIds = new Set<string>();
  private active?: { span: BackgroundTurnRenderSpan; message: ChatMessage; visible: boolean; start: number };
  private checkpointMessage?: ChatMessage;
  private finalSpanStart = 0;
  private finalSpanAnchor?: ChatMessage;
  private isCurrent: () => boolean = () => true;
  private disposed = false;

  constructor(private readonly host: BackgroundTurnRenderHost) {
    this.state = new ChatState({
      onUsageChanged: usage => {
        if (!this.disposed && this.isCurrent() && !host.state.isStreaming) {
          if (usage) host.state.reportUsage(usage);
          else host.state.usage = null;
        }
      },
    });
    this.state.currentConversationId = host.state.currentConversationId;
    this.stream = host.stream.createBackgroundStream(this.state);
  }

  async append(span: BackgroundTurnRenderSpan, event: ProviderBackgroundOutputEvent, isCurrent: () => boolean): Promise<void> {
    this.isCurrent = isCurrent;
    if (this.disposed || !isCurrent()) { this.discard(); return; }
    const chunk = providerOutputEventToStreamChunk(event);
    if (!chunk) return;
    await this.start(span, isCurrent);
    if (this.disposed || !isCurrent()) { this.discard(); return; }
    const followArrival = this.host.renderer?.follow.holdArrival();
    try {
      const active = this.active!;
      if (chunk.type === 'tool_use' && chunk.name === TOOL_AGENT_OUTPUT) this.hiddenToolIds.add(chunk.id);
      const visible = isVisibleAutoTurnChunk(chunk, this.hiddenToolIds);
      active.visible ||= visible;
      this.state.currentContentEl = active.visible ? this.host.renderer?.getMessageContentEl(active.message.id) ?? null : null;
      if (this.state.currentContentEl?.parentElement) this.state.currentContentEl.parentElement.hidden = false;
      if (visible) {
        const continuation = await continueResponseAfterNotification({
          state: this.host.state, streamState: this.state, renderer: this.host.renderer, stream: this.stream,
          createMessageId: () => this.host.createMessageId(), isCurrent,
        }, active.message, chunk, event.scope);
        if (this.disposed || !isCurrent()) { this.discard(); return; }
        if (continuation !== active.message) {
          active.message = continuation;
          this.segments.push(continuation);
        }
      }
      this.state.messages = this.host.state.messages;
      await this.stream.handleStreamChunk(chunk, active.message);
      if (this.disposed || !isCurrent()) { this.discard(); return; }
      // Tool headers must be visible while a long-running call waits, not only after its result.
      if (chunk.type === 'tool_use') await this.stream.handleStreamChunk({ type: 'done' }, active.message);
      if (this.disposed || !isCurrent()) this.discard();
    } finally {
      followArrival?.();
    }
  }

  /** Even an empty final span owns its checkpoint; do not put it on an earlier automatic prefix. */
  async start(span: BackgroundTurnRenderSpan, isCurrent: () => boolean): Promise<void> {
    this.isCurrent = isCurrent;
    if (this.disposed || !isCurrent() || this.active?.span === span) return;
    await this.closeCurrent(isCurrent);
    if (this.disposed || !isCurrent()) return;
    const target = span.target ??= reserveBackgroundTurn(this.host);
    const start = this.segments.length;
    const index = this.host.state.messages.indexOf(target.message);
    this.finalSpanStart = start;
    this.finalSpanAnchor = index > 0 ? this.host.state.messages[index - 1] : undefined;
    this.segments.push(target.message);
    this.active = { span, message: target.message, visible: false, start };
    this.state.response.messageId = target.message.id;
    this.state.currentContentEl = null;
  }

  async finish(assistantMessageId: string | undefined, isCurrent: () => boolean, interruptedAt?: ProviderBackgroundEventScope): Promise<boolean> {
    this.isCurrent = isCurrent;
    try {
      await this.closeCurrent(isCurrent);
      if (this.disposed || !isCurrent()) return false;
      if (interruptedAt) {
        // A stopped span ends at its output, including any notification delimited segments.
        for (const segment of this.segments.slice(this.finalSpanStart)) {
          if (!hasResponseOutput(segment)) discardBackgroundTurn(this.host, { message: segment });
        }
        this.checkpointMessage = this.segments.slice(this.finalSpanStart).reverse()
          .find(segment => this.host.state.messages.includes(segment));
      }
      const visible = this.segments.filter(segment => this.host.state.messages.includes(segment));
      if (this.checkpointMessage && assistantMessageId) this.checkpointMessage.assistantMessageId = assistantMessageId;
      const stopped = interruptedAt ? this.segments.slice(this.finalSpanStart).filter(segment => visible.includes(segment)) : [];
      const owner = interruptedAt ? markInterruptedTurn(this.host, stopped, this.finalSpanAnchor, interruptedAt) : undefined;
      for (const segment of visible) {
        if (stopped.includes(segment)) continue;
        const previous = getAutomaticNotificationPredecessor(segment, this.host.state.messages);
        this.host.renderer?.finalizeResponse(segment, previous ? [previous, segment] : [segment]);
      }
      if (owner) this.host.renderer?.finalizeResponse(owner, this.host.state.messages);
      return visible.length > 0 || interruptedAt !== undefined;
    } finally {
      if (!isCurrent()) this.discard();
      else this.dispose();
    }
  }

  discard(): void {
    this.dispose();
    for (const message of this.segments) discardBackgroundTurn(this.host, { message });
  }

  dispose(): void {
    this.disposed = true;
    this.stream.dispose();
  }

  private async closeCurrent(isCurrent: () => boolean): Promise<void> {
    const active = this.active;
    if (!active || this.disposed || !isCurrent()) return;
    const message = active.message;
    await this.stream.handleStreamChunk({ type: 'done' }, message);
    await this.stream.finalizeCurrentThinkingBlock(message);
    if (this.disposed || !isCurrent()) return;
    await this.stream.finalizeCurrentTextBlock(message);
    if (this.disposed || !isCurrent()) return;
    this.stream.thinkingIndicator.hide();
    message.completedAt = Date.now();
    if (!active.visible || !hasResponseOutput(message)) discardBackgroundTurn(this.host, { message });
    this.checkpointMessage = this.segments.slice(active.start).reverse().find(segment => this.host.state.messages.includes(segment));
    this.active = undefined;
  }
}

/** Replay a settled turn through the same renderer used for live automatic progress. */
export async function renderAutoTriggeredTurn(
  host: BackgroundTurnRenderHost,
  result: BackgroundTurnRenderResult,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!isCurrent()) return false;
  const renderer = new BackgroundTurnRenderer(host);
  try {
    for (const span of result.spans) {
      await renderer.start(span, isCurrent);
      for (const event of span.events) {
        await renderer.append(span, event, isCurrent);
        if (!isCurrent()) return false;
      }
    }
    return await renderer.finish(result.metadata.assistantMessageId, isCurrent, result.interruptedAt);
  } finally {
    if (!isCurrent()) renderer.discard();
    else renderer.dispose();
  }
}
