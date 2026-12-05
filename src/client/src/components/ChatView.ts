import { LocalizationController, localization } from "../localization/browser";
import { chatTranscriptMessages } from "../chatTranscriptMessages";
import { chatChromeMessages as chrome } from "../chatChromeMessages";
import { stylesheetIntegrationCapability } from "../plugins/styles";
import { LitElement, html, nothing, type TemplateResult } from "lit";
import { customElement, property, query, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { keyed } from "lit/directives/keyed.js";
import { ChatMessageActionController } from "./ChatMessageActionController";
import * as transcript from "./chatTranscriptTemplates";
import type { TranscriptRenderContext } from "./chatTranscriptTemplates";
import type { QuestionActionsCallback } from "./questionActions";
import { ChatDisclosureController } from "../chatDisclosure";
import { writeClipboardText } from "../clipboard";
import { type QueuedMessageAction, type QueuedMessageActionTarget } from "../queuedMessageActions";
import { chatQueuedMessageSections, renderQueuedMessageSection, type QueuedMessageSection } from "./chat/QueuedMessages";
export { chatQueuedMessageSections, chatQueuedSectionShowsClearAction, type QueuedMessageSection } from "./chat/QueuedMessages";
import type { DisplayedMessageActionAvailabilityContext, MessageActionAvailabilityContext, MessageActionResult } from "../../../plugin-api";
import type { RegisteredMessageAction } from "../plugins/messageActions";
import { selectTranscriptToolRenderer, type RegisteredTranscriptRenderer, type TranscriptToolRendererSelection } from "../plugins/transcriptRenderers";
import type { TranscriptRendererScope, TranscriptToolEntry } from "../../../plugin-api";
import { machineSessionKey } from "../machineKeys";
import { canonicalEntryActionHeaders, groupChatMessages, groupConsecutiveImageOutputs, type ChatDisplayGroup, type ChatGroup } from "../chatGroups";
import { openTranscriptQuestion, transcriptQuestionOutcomes } from "../chatQuestions";
import { ChatScrollFlows } from "../ChatScrollFlows";
import { chatScrollScopeKey } from "../chatScrollPosition";
import { ChatRenderKeys } from "../chatRenderKeys";
import { DEFAULT_CHAT_BEHAVIORS, type ChatBehaviors } from "../chatBehaviors";
import type { AskUserSubmission, PendingExtensionDialog, QueuedSessionMessage, SessionActivity, SessionRef, SessionStatus } from "../api";
import type { ClosedExtensionDialog } from "../appState";
import type { ChatLine, ChatPart } from "../chatTypes";
import { chatStyles } from "./chat/chatStyles";
import "./AskUserCard";
import "./ExtensionDialogCard";
import type { ExtensionDialogAnswerCallback, ExtensionDialogCancelCallback, ExtensionDialogDismissCallback } from "./ExtensionDialogCard";
import "./ImageGalleryDialog";
import type { ImageGalleryDialog } from "./ImageGalleryDialog";
import "./FormattedText";
import type { MarkdownWorkspaceContext } from "../formatting/workspaceLinks";
import "./ToolExecutionView";
import "./TranscriptRendererHost";
import { transcriptImageSource } from "./TranscriptImage";
import type { ImageOpenDetail } from "./ImagePresentation";

export type ChatImagePart = Extract<ChatPart, { type: "image" }>;

/** Derive the `<img>` source URL and alt text for a rendered image part. */
export function chatImagePartSource(part: ChatImagePart, session?: SessionRef, machineId = "local"): { src: string; alt: string } | undefined {
  return transcriptImageSource(part, session, machineId);
}

export { chatToolOutputLabel } from "./chat/transcriptLabels";

function chatLineIdentity(index: number, message?: ChatLine): string {
  return chatLineScrollIdentity(message) ?? String(index);
}

function chatLineScrollIdentity(message?: ChatLine): string | undefined {
  if (message?.entryId === undefined || message.entryId === "") return undefined;
  // Page offsets count raw entries, whereas display indexes count normalized
  // lines. Only durable entry identity survives coalescing during a prepend.
  // Skill invocations can also produce a user-text line from the same entry.
  const slice = message.parts.some((part) => part.type === "skillInvocation") ? "skill-invocation" : "message";
  return JSON.stringify([message.entryId, message.role, slice]);
}

/** Scroll identities never fall back to normalized display indexes. */
export function chatMessageAnchorKey(_index: number, message?: ChatLine): string | undefined {
  const identity = chatLineScrollIdentity(message);
  return identity === undefined ? undefined : `m:${identity}`;
}

export function chatGroupAnchorKey(_startIndex: number, message?: ChatLine): string | undefined {
  const identity = chatLineScrollIdentity(message);
  return identity === undefined ? undefined : `g:${identity}`;
}

/** Event identity is separate from the readable slice of the same entry. */
export function chatEventAnchorKey(_index: number, message?: ChatLine): string | undefined {
  const identity = chatLineScrollIdentity(message);
  return identity === undefined ? undefined : `e:${identity}`;
}

export function chatMessageMetadataLabel(message: ChatLine): string {
  const timestamp = message.meta?.timestamp;
  const time = timestamp === undefined ? undefined : formatMessageTimestamp(timestamp);
  const model = chatMessageModelLabel(message);
  const parts = [time, model, message.meta?.thinkingLevel].filter((part): part is string => part !== undefined && part !== "");
  return parts.length === 0 ? chatTranscriptMessages.t("noMetadata") : parts.join(" · ");
}

function formatMessageTimestamp(timestamp: string): string | undefined {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return undefined;
  return localization.date(date, { dateStyle: "medium", timeStyle: "medium" });
}

function chatMessageModelLabel(message: ChatLine): string | undefined {
  const model = message.meta?.model;
  if (model === undefined) return undefined;
  const id = model.responseId ?? model.id;
  if (id === undefined || id === "") return model.provider;
  return model.provider !== undefined && model.provider !== "" ? `${model.provider}/${id}` : id;
}

@customElement("chat-view")
export class ChatView extends LitElement {
  constructor() {
    super();
    stylesheetIntegrationCapability.createController(this);
    new LocalizationController(this, localization, () => {
      this.messageMetaCache = new WeakMap();
      this.messageActionController.localizationChanged();
      this.navigationLocalizationChanged = true;
    });
  }

  @property({ attribute: false }) messages: ChatLine[] = [];
  @property() sessionId = "";
  @property({ attribute: false }) onNavigationChange?: (controls: TemplateResult) => void;
  @property() sessionCwd = "";
  @property({ attribute: false }) workspaceContext: MarkdownWorkspaceContext | undefined;
  @property({ attribute: false }) contentRendering: import("../formatting/contentRendering").ChatContentRendering | undefined;
  @property({ attribute: false }) transcriptRenderers: readonly RegisteredTranscriptRenderer[] = [];
  private rendererScope: TranscriptRendererScope | undefined;
  @property() machineId = "local";
  @property({ attribute: false }) messageActions: readonly RegisteredMessageAction[] = [];
  @property({ attribute: false }) messageActionContext?: Omit<MessageActionAvailabilityContext, "message">;
  @property({ attribute: false }) onMessageAction?: (input: MessageActionAvailabilityContext, actionId: string) => Promise<MessageActionResult>;
  @property({ attribute: false }) onDisplayedMessageAction?: (input: DisplayedMessageActionAvailabilityContext, actionId: string) => Promise<MessageActionResult>;
  private readonly messageActionController = new ChatMessageActionController(() => ({
    machineId: this.machineId,
    sessionId: this.sessionId,
    connected: this.isConnected,
    actions: this.messageActions,
    availability: this.messageActionContext,
    onEntry: this.onMessageAction,
    onDisplay: this.onDisplayedMessageAction,
  }), () => { this.requestUpdate(); });
  @property({ type: Number }) messageStart = 0;
  @property({ type: Number }) messageEnd = 0;
  @property({ type: Number }) messageTotal = 0;
  @property({ type: Boolean }) hasMore = false;
  @property({ type: Boolean }) historyReady = true;
  @property({ type: Boolean }) loadingMore = false;
  @property({ type: Boolean }) isSendingPrompt = false;
  @property({ type: Boolean }) isCompacting = false;
  @property({ type: Number }) pendingMessageCount = 0;
  @property({ attribute: false }) clientQueuedMessages: QueuedSessionMessage[] = [];
  @property({ attribute: false }) status?: SessionStatus;
  @property({ attribute: false }) activity?: SessionActivity;
  @property({ attribute: false }) askDraftSessionId = "";
  @property({ attribute: false }) onQuestionActionsChange: QuestionActionsCallback | undefined;
  private readonly handleQuestionActionsChange: QuestionActionsCallback = (actions) => {
    if (actions?.key === JSON.stringify([this.askDraftSessionId, this.openQuestion()?.askId])) {
      this.onQuestionActionsChange?.(actions);
    }
  };
  @property({ attribute: false }) onSubmitAsk: ((askId: string, submission: AskUserSubmission) => void | Promise<void>) | undefined;
  @property({ attribute: false }) pendingDialogs: PendingExtensionDialog[] = [];
  @property({ attribute: false }) closedDialogs: ClosedExtensionDialog[] = [];
  @property({ attribute: false }) onAnswerDialog?: ExtensionDialogAnswerCallback;
  @property({ attribute: false }) onCancelDialog?: ExtensionDialogCancelCallback;
  @property({ attribute: false }) onDismissClosedDialog?: ExtensionDialogDismissCallback;
  @property({ attribute: false }) onClearServerQueue?: () => void;
  @property({ attribute: false }) onQueuedMessageAction?: (target: QueuedMessageActionTarget) => Promise<void>;
  @property({ type: Boolean }) queuedMessageActionPending = false;
  @state() private queuedCopyFailed = false;
  @property({ attribute: false }) onLoadMore?: () => void;
  @property({ attribute: false }) behaviors: ChatBehaviors = DEFAULT_CHAT_BEHAVIORS;
  /**
   * Start every event group collapsed, including the growing live group. The
   * groups stay in the transcript and remain expandable; only their default
   * disclosure changes.
   */
  @property({ type: Boolean }) quietMode = false;
  @query(".chat") private chat?: HTMLDivElement;
  @query("pi-web-image-gallery-dialog") private imageGalleryDialog?: ImageGalleryDialog;
  @state() private followingLive = false;
  private readonly disclosures = new ChatDisclosureController();
  private readonly transientDisclosures = new Map<string, boolean>();
  // Fork-local carry-over: the live tail group's effective open state when the
  // session goes idle, keyed by the group's completed-state disclosure key. The
  // completed key is brand-new at turn end and would default to collapsed,
  // snapping shut the group the user was watching. Explicit toggles supersede a
  // carried entry (deleted in onDisclosureToggle); a new live turn clears the
  // map so finished tails revert to the collapsed historical default.
  private readonly carriedGroupOpen = new Map<string, boolean>();
  // Fork-local: the last live-tail group's commit-stable identity (startIndex +
  // first message's streamId/entryId — streamId survives finalization, entryId
  // appears at commit) and its effective open state, so the group keeps its state
  // when a later message commits and it stops being the tail mid-turn.
  private lastLiveTail: { startIndex: number; firstIdentity: string; open: boolean } | undefined;
  // Fork-local: streamIds whose disclosure-key basis already migrated to the
  // entryId (commit) — the migration runs once per live message.
  private readonly migratedIdentities = new Set<string>();
  // Fork-local: marker for DOM-owned disclosure seeding — an element is seeded
  // from the records once per disclosure key, then owns its open state.
  private static readonly DISCLOSURE_SEED = Symbol("pi-web-disclosure-seed");
  // Fork-local: message position -> live streamId basis, so a history-first
  // commit (snapshot merge delivers entryId without streamId) can still migrate
  // the records recorded under the live-phase basis.
  private readonly liveBasisByIndex = new Map<number, string>();
  private prevSessionLive = false;
  private readonly scrollFlows = new ChatScrollFlows({
    getScroller: () => this.chat ?? undefined,
    onFollowingChange: (following) => { this.followingLive = following; },
    getAnchors: () => this.scrollAnchorElements(),
    getScopeKey: () => chatScrollScopeKey(this.machineId, this.sessionId),
    getBehaviors: () => this.behaviors,
    hasMore: () => this.hasMore,
    isHistoryReady: () => this.historyReady,
    isLoadingMore: () => this.loadingMore || this.loadMoreRequested,
    canRequestEarlier: () => this.onLoadMore !== undefined,
    requestEarlier: () => { this.requestLoadMore(); },
    getOpenForm: (kind) => {
      const ask = ".chat .ask-user-request:has(> ask-user-card.open-question-card)";
      const dialog = ".chat > extension-dialog-card.open-dialog-card";
      return this.renderRoot.querySelector<HTMLElement>(kind === "dialog" ? dialog : kind === "ask" ? ask : `${ask}, ${dialog}`) ?? undefined;
    },
  });
  private lastOpenQuestionId: string | undefined;
  private questionOutcomes = transcriptQuestionOutcomes([]);
  private questionIds: ReadonlySet<string> = new Set();
  private groupedMessagesInput: ChatLine[] | undefined;
  private groupedMessagesStart = 0;
  private groupedRenderers: readonly RegisteredTranscriptRenderer[] | undefined;
  private toolRendererSelections = new WeakMap<TranscriptToolEntry, TranscriptToolRendererSelection>();
  private groupedMessagesCache: ChatGroup[] = [];
  private messageMetaCache = new WeakMap<ChatLine, string>();
  private navigationLocalizationChanged = false;
  private imageSession: SessionRef | undefined;
  private touchY: number | undefined;
  private loadMoreRequested = false;
  private readonly onViewportResize = () => { this.scrollFlows.onViewportResize(); };
  // Formatting completes independently of message updates. Reuse the existing
  // layout/restore flow without making content loading wait for enhancement.
  private readonly onContentLayoutChanging = (event: CustomEvent<HTMLElement>) => {
    this.scrollFlows.onContentLayoutChanging(event.detail);
  };
  private readonly onContentLayoutChanged = () => { this.scrollFlows.onViewportResize(); };
  private readonly handleScroll = () => { this.scrollFlows.onScroll(); };
  // Native details toggles do not bubble; capture layout changes independently
  // of the listener that remembers a group's disclosure choice.
  private readonly handleDisclosureToggle = {
    capture: true,
    handleEvent: (event: Event): void => {
      if (event.target instanceof HTMLDetailsElement) this.scrollFlows.onContentLayoutChanged();
    },
  };
  private readonly handleWheel = (event: WheelEvent) => {
    if (event.deltaY !== 0) this.scrollFlows.onInteraction();
    if (event.deltaY < 0) this.scrollFlows.onUpIntent();
  };
  private readonly handleTouchStart = (event: TouchEvent) => {
    this.touchY = event.touches[0]?.clientY;
    this.scrollFlows.onInteraction();
  };
  private readonly handleTouchMove = (event: TouchEvent) => {
    const y = event.touches[0]?.clientY;
    if (this.touchY !== undefined && y !== undefined && y > this.touchY) this.scrollFlows.onUpIntent();
    this.touchY = y;
  };
  private readonly handleTouchEnd = () => { this.touchY = undefined; };
  private readonly handlePointerDown = () => { this.scrollFlows.onInteraction(); };
  private readonly handleScrollKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const space = event.key === " ";
    const upward = ["ArrowUp", "PageUp", "Home"].includes(event.key) || (space && event.shiftKey);
    if (!upward && !space && !["ArrowDown", "PageDown", "End"].includes(event.key)) return;
    // Let editors and native controls own caret/selection and activation keys.
    if (event.composedPath().some((node) => node instanceof HTMLElement && (
      node.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(node.tagName)
      || (space && (node.matches("button, a, summary, [role=button]")))
    ))) return;
    if (upward) this.scrollFlows.onUpIntent();
    else this.scrollFlows.onInteraction();
  };
  readonly jumpToTop = (): void => { this.scrollFlows.jumpToTop(); };
  readonly jumpToEnd = (): void => { this.scrollFlows.jumpToEnd(); };
  private readonly openImageZoom = (image: ImageOpenDetail): void => {
    if (this.behaviors.loadImages) this.imageGalleryDialog?.show([image]);
  };
  private openToolImageGallery(images: readonly { part: ChatImagePart; description: () => string }[], selectedIndex: number): void {
    if (!this.behaviors.loadImages) return;
    const entries = images.flatMap((image, index) => {
      const source = transcriptImageSource(image.part, this.transcriptSession(), this.machineId);
      return source === undefined ? [] : [{ src: source.src, get alt() { return image.description(); }, partIndex: index }];
    });
    const index = entries.findIndex((entry) => entry.partIndex === selectedIndex);
    if (index >= 0) this.imageGalleryDialog?.show(entries, index);
  }
  private readonly onPageHide = () => {
    this.saveScrollPosition();
  };
  private readonly handleClearServerQueue = (): void => {
    this.onClearServerQueue?.();
  };
  override connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener("resize", this.onViewportResize);
    window.addEventListener("pagehide", this.onPageHide);
    window.visualViewport?.addEventListener("resize", this.onViewportResize);
  }

  override disconnectedCallback(): void {
    this.scrollFlows.dispose();
    this.messageActionController.reset();
    window.removeEventListener("resize", this.onViewportResize);
    window.removeEventListener("pagehide", this.onPageHide);
    window.visualViewport?.removeEventListener("resize", this.onViewportResize);
    super.disconnectedCallback();
  }

  private prepareSessionUiState(): void {
    if (this.behaviors.rememberDisclosures) this.disclosures.syncSession(this.sessionId, this.machineId);
    this.loadMoreRequested = false;
  }

  protected override willUpdate(changed: Map<string, unknown>): void {
    // Fork-local: carry explicit-open records across the disclosure-key basis
    // migration (streamId during the live phase -> entryId at commit) before any
    // render resolves those keys; see migrateDisclosureIdentities().
    this.migrateDisclosureIdentities();
    if (changed.has("messageStart")) this.liveBasisByIndex.clear();
    if (changed.has("transcriptRenderers") || changed.has("machineId") || changed.has("sessionId") || changed.has("workspaceContext")) {
      this.toolRendererSelections = new WeakMap();
      this.groupedMessagesInput = undefined;
    }
    if (changed.has("messages")) {
      this.questionOutcomes = transcriptQuestionOutcomes(this.messages);
      this.questionIds = new Set(this.messages.flatMap((line) => line.parts.flatMap((part) => part.type === "askUserQuestion" ? [part.ask.askId] : [])));
    }
    if (changed.has("sessionId") || changed.has("machineId") || (changed.has("behaviors") && !this.behaviors.loadImages)) this.imageGalleryDialog?.close();
    if (changed.has("sessionId") || changed.has("machineId")) {
      this.transientDisclosures.clear();
      this.carriedGroupOpen.clear();
      this.lastLiveTail = undefined;
      this.migratedIdentities.clear();
      this.liveBasisByIndex.clear();
      // Sync without carrying over: switching sessions must not fire the
      // live->idle transition logic for the previous session's state.
      this.prevSessionLive = this.isSessionLive();
      this.lastOpenQuestionId = undefined;
      this.queuedCopyFailed = false;
    }
    if (changed.has("sessionId") || changed.has("machineId")) {
      this.messageActionController.reset();
    }
    if (changed.has("sessionId") || changed.has("machineId")) {
      this.prepareSessionUiState();
    }
    if (changed.has("behaviors")) {
      this.scrollFlows.configure();
      if (this.behaviors.rememberDisclosures) this.disclosures.syncSession(this.sessionId, this.machineId);
    }
    // Fork-local: carry the live tail group's effective open state across the
    // live->completed transition; clear it when a new live turn starts.
    const sessionLive = this.isSessionLive();
    if (sessionLive !== this.prevSessionLive) {
      if (sessionLive) {
        this.carriedGroupOpen.clear();
        this.lastLiveTail = undefined;
        // Fork-local: DOM-owned disclosures are seeded once per key, so a new
        // turn start must re-arm them: a finished tail reverts to its completed
        // default (carried states are cleared above) on the next render.
        for (const group of this.renderRoot.querySelectorAll<HTMLElement>(".event-group")) {
          delete (group as HTMLElement & { [seed: symbol]: string | undefined })[ChatView.DISCLOSURE_SEED];
        }
      } else {
        this.carryOverLiveTailDisclosure();
      }
      this.prevSessionLive = sessionLive;
    }
  }

  protected override update(changed: Map<string, unknown>): void {
    const previousStart = changed.get("messageStart");
    const previousSessionId = changed.has("sessionId") ? changed.get("sessionId") : this.sessionId;
    const previousMachineId = changed.has("machineId") ? changed.get("machineId") : this.machineId;
    this.scrollFlows.beforeRender({
      sessionChanged: changed.has("sessionId") || changed.has("machineId"),
      previousScopeKey: typeof previousSessionId === "string" && typeof previousMachineId === "string"
        ? chatScrollScopeKey(previousMachineId, previousSessionId) : undefined,
      prepend: typeof previousStart === "number" && this.messageStart < previousStart,
    });
    super.update(changed);
  }

  protected override updated(changed: Map<string, unknown>): void {
    if (changed.has("loadingMore") && !this.loadingMore) this.loadMoreRequested = false;
    if (changed.has("hasMore") && !this.hasMore) this.loadMoreRequested = false;
    const openQuestionId = this.openQuestion()?.askId;
    if (openQuestionId === undefined || openQuestionId !== this.lastOpenQuestionId || changed.has("askDraftSessionId")) {
      this.onQuestionActionsChange?.(undefined);
    }
    this.scrollFlows.afterRender({
      sessionChanged: changed.has("sessionId") || changed.has("machineId"),
      contentChanged: this.scrollContentChanged(changed),
      historyChanged: changed.has("messages") || changed.has("messageStart") || changed.has("hasMore") || changed.has("loadingMore") || changed.has("historyReady"),
      openedForm: changed.has("pendingDialogs") && this.isNewOpenDialog(changed.get("pendingDialogs")) ? "dialog"
        : openQuestionId !== undefined && openQuestionId !== this.lastOpenQuestionId ? "ask" : false,
    });
    this.lastOpenQuestionId = openQuestionId;
    if (this.navigationLocalizationChanged || changed.has("followingLive") || changed.has("behaviors") || changed.has("onNavigationChange")) {
      this.navigationLocalizationChanged = false;
      this.onNavigationChange?.(this.renderNavigation());
    }
  }

  private readonly renderKeys = new ChatRenderKeys();

  override render() {
    const sourceGroups = this.groupedMessages();
    const entryActionHeaders = canonicalEntryActionHeaders(sourceGroups);
    const groups = groupConsecutiveImageOutputs(sourceGroups);
    // Keep incremental updates within one transcript, but dispose the whole
    // repeat part when the transcript changes. Besides preventing cross-session
    // DOM reuse, clearing the part reclaims the end markers that the current Lit
    // build retains when repeat items are removed.
    const transcriptIdentity = machineSessionKey(this.machineId, this.sessionId);
    const keys = this.renderKeys.reconcile(transcriptIdentity, groups.map((group) => {
      const source = group.kind === "tool-images" ? group.outputs[0] : group;
      const index = source.kind === "group" ? source.startIndex : source.index;
      const message = source.kind === "group" ? source.messages[0]?.message : source.message;
      const identity = chatLineScrollIdentity(message);
      return {
        slot: JSON.stringify([group.kind, index, message?.role]),
        ...(identity === undefined ? {} : { identity: JSON.stringify([group.kind, identity]) }),
      };
    }));
    return html`
      <div class=${this.behaviors.visualEffects ? "chat-wrap" : "chat-wrap plain"}>
        <div class="chat" @image-open=${(event: CustomEvent<ImageOpenDetail>) => { this.openImageZoom(event.detail); }}
          @scroll=${this.behaviors.rememberPosition || this.behaviors.followTail || this.behaviors.automaticHistory ? this.handleScroll : undefined}
          @toggle=${this.behaviors.followTail ? this.handleDisclosureToggle : undefined}
          @content-layout-changing=${this.onContentLayoutChanging}
          @content-layout-changed=${this.onContentLayoutChanged}
          @wheel=${this.handlesScrollIntent ? this.handleWheel : undefined}
          @pointerdown=${this.handlesScrollIntent ? this.handlePointerDown : undefined}
          @keydown=${this.handlesScrollIntent ? this.handleScrollKeyDown : undefined}
          @touchstart=${this.handlesScrollIntent ? this.handleTouchStart : undefined}
          @touchmove=${this.handlesScrollIntent ? this.handleTouchMove : undefined}
          @touchend=${this.handlesScrollIntent ? this.handleTouchEnd : undefined}
          @touchcancel=${this.handlesScrollIntent ? this.handleTouchEnd : undefined}>
          ${this.renderHistoryBoundary()}
          ${keyed(transcriptIdentity, repeat(
            groups,
            (_group, index) => keys[index],
            (group, index) => {
              if (group.kind === "group") return this.renderMessageGroup(group, this.isLiveTailGroup(groups, index), entryActionHeaders);
              if (group.kind === "tool-images") return this.renderToolImageOutputs(group, entryActionHeaders);
              return this.renderMessage(group.message, group.index, entryActionHeaders);
            },
          ))}
          ${this.renderQueuedMessages()}
          ${this.renderSessionActivity()}
          ${this.renderExtensionDialogs()}
        </div>
        ${this.onNavigationChange === undefined ? this.renderNavigation() : nothing}
      </div>
      <pi-web-image-gallery-dialog></pi-web-image-gallery-dialog>
    `;
  }

  private renderNavigation() {
    const following = this.behaviors.followTail && this.followingLive;
    const state = !this.behaviors.followTail ? "disabled" : following ? "following" : "paused";
    return html`<nav class="chat-jumps" aria-label=${chrome.t("navigation")}>
      <button type="button" title=${chrome.t("jumpTop")} aria-label=${chrome.t("jumpTop")} @click=${this.jumpToTop}>↑</button>
      <button type="button" class=${following ? "following" : ""}
        title=${chrome.t("endTitle", { state })}
        aria-label=${chrome.t("jumpEnd")} aria-describedby="chat-follow-state" @click=${this.jumpToEnd}>↓</button>
      <span id="chat-follow-state" class="chat-follow-state">${chrome.t("followState", { state })}</span>
    </nav>`;
  }

  private groupedMessages(): ChatGroup[] {
    if (this.groupedMessagesInput === this.messages && this.groupedMessagesStart === this.messageStart && this.groupedRenderers === this.transcriptRenderers) return this.groupedMessagesCache;
    this.groupedMessagesInput = this.messages;
    this.groupedMessagesStart = this.messageStart;
    this.groupedRenderers = this.transcriptRenderers;
    this.groupedMessagesCache = groupChatMessages(this.messages, this.messageStart,
      (customType) => customType === "session.message"
        || this.transcriptRenderers.some((renderer) => renderer.target === "custom-message" && renderer.customType === customType),
      (part) => this.toolRendererSelection(part).renderer?.placement === "standalone");
    return this.groupedMessagesCache;
  }

  private toolRendererSelection(entry: TranscriptToolEntry): TranscriptToolRendererSelection {
    let selection = this.toolRendererSelections.get(entry);
    if (selection === undefined) {
      selection = selectTranscriptToolRenderer(entry.toolName, this.transcriptRenderers, this.transcriptRendererScope());
      this.toolRendererSelections.set(entry, selection);
    }
    return selection;
  }

  private isLiveTailGroup(groups: readonly ChatDisplayGroup[], index: number): boolean {
    return index === groups.length - 1 && this.isSessionLive();
  }

  private isSessionLive(): boolean {
    return this.isSendingPrompt
      || this.status?.isStreaming === true
      || this.status?.isCompacting === true
      || this.status?.isBashRunning === true
      || this.activity?.phase === "active";
  }

  private renderQueuedMessages() {
    const serverQueued = this.status?.queuedMessages ?? [];
    return html`${chatQueuedMessageSections(this.clientQueuedMessages, serverQueued, (source, count) => ({
      heading: chrome.t(source === "client" ? "clientHeading" : "serverHeading"),
      detail: source === "client" ? chrome.t("clientDetail") : chrome.t("pending", { count }),
    })).map((section) => this.renderQueuedMessageList(section))}
      ${this.queuedCopyFailed ? html`<small role="status">${chrome.t("copyFailed")}</small>` : nothing}`;
  }

  private renderQueuedMessageList(section: QueuedMessageSection) {
    return renderQueuedMessageSection(section, {
      machineId: this.machineId,
      sessionId: this.sessionId,
      behaviors: this.behaviors,
      contentRendering: this.contentRendering,
      callbackTarget: this.transcriptRendererScope(),
      workspaceContext: this.workspaceContext,
      pending: this.queuedMessageActionPending,
      unavailable: this.status?.queueMessageActionsUnavailable,
      onClear: this.onClearServerQueue === undefined ? undefined : this.handleClearServerQueue,
      onCopy: (text) => { void this.copyQueuedMessage(text); },
      onAction: this.onQueuedMessageAction === undefined ? undefined : (action, index, messages) => { this.actOnQueuedMessage(action, index, messages); },
    });
  }

  private async copyQueuedMessage(text: string): Promise<void> {
    const identity = machineSessionKey(this.machineId, this.sessionId);
    const copied = await writeClipboardText(text);
    if (this.isConnected && identity === machineSessionKey(this.machineId, this.sessionId)) {
      this.queuedCopyFailed = !copied;
    }
  }

  private actOnQueuedMessage(action: QueuedMessageAction, index: number, messages: QueuedSessionMessage[]): void {
    if (this.queuedMessageActionPending || this.status?.queueMessageActionsUnavailable !== undefined) return;
    void this.onQueuedMessageAction?.({ machineId: this.machineId, sessionId: this.sessionId, action, index, expectedQueue: messages.map((message) => ({ ...message })) });
  }

  private renderExtensionDialogs() {
    const open = this.pendingDialogs[0];
    if (open === undefined && this.closedDialogs.length === 0) return null;
    const queuedCount = this.pendingDialogs.length - 1;
    return html`
      ${repeat(
        this.closedDialogs,
        (closed) => closed.dialog.dialogId,
        (closed) => html`
          <extension-dialog-card
            class="closed-dialog-card"
            .outcome=${closed}
            .onDismiss=${this.onDismissClosedDialog}
          ></extension-dialog-card>
        `,
      )}
      ${open === undefined ? null : html`
        <extension-dialog-card
          class="open-dialog-card"
          .dialog=${open}
          .onAnswer=${this.onAnswerDialog}
          .onCancel=${this.onCancelDialog}
        ></extension-dialog-card>
        ${queuedCount > 0
          ? html`<p class="queued-dialogs" role="status">${chrome.t("queuedDialogs", { count: queuedCount })}</p>`
          : null}
      `}
    `;
  }

  private renderSessionActivity() {
    if (!this.isCompacting) return null;
    return html`
      <aside class="session-activity compacting ui-transcript-surface" aria-live="polite">
        <strong>${chrome.t("compacting")}</strong>
        <span>${chrome.t("compactionDetail")}</span>
        ${this.pendingMessageCount > 0 ? html`<small>${chrome.t("queuedCount", { count: this.pendingMessageCount })}</small>` : null}
      </aside>
    `;
  }

  private renderHistoryBoundary() {
    const range = this.historyRangeLabel();
    if (this.loadingMore) return html`<div class="history-boundary"><span>${chrome.t("loadingHistory")}</span>${range}</div>`;
    if (this.hasMore) return html`
      <div class="history-boundary">
        <button type="button" class="history-load-button ui-button ui-button--compact" ?disabled=${this.loadMoreRequested} @click=${() => { this.requestLoadMore(); }}>${chrome.t("loadHistory")}</button>
        ${this.behaviors.automaticHistory ? html`<span>${chrome.t("scrollHistory")}</span>` : null}
        ${range}
      </div>
    `;
    if (this.messages.length) return html`<div class="history-boundary"><span>${chrome.t("beginning")}</span>${range}</div>`;
    return null;
  }

  private historyRangeLabel() {
    if (!this.messages.length || this.messageTotal <= 0) return null;
    const from = this.messageStart + 1;
    const to = this.loadedRawMessageEnd();
    const total = Math.max(this.messageTotal, to);
    return html`<small>${chrome.t("range", { from, to, total })}</small>`;
  }

  private loadedRawMessageEnd(): number {
    return Math.max(this.messageEnd, this.messageStart + this.messages.length);
  }

  private transcriptRendererScope(): TranscriptRendererScope {
    const workspace = this.workspaceContext?.machineId === this.machineId ? this.workspaceContext : undefined;
    if (this.rendererScope?.machineId !== this.machineId || this.rendererScope.sessionId !== this.sessionId
      || this.rendererScope.projectId !== workspace?.projectId || this.rendererScope.workspaceId !== workspace?.workspaceId) {
      this.rendererScope = Object.freeze({ machineId: this.machineId, sessionId: this.sessionId,
        ...(workspace === undefined ? {} : { projectId: workspace.projectId, workspaceId: workspace.workspaceId }) });
    }
    return this.rendererScope;
  }

  private transcriptRenderContext(): TranscriptRenderContext {
    return {
      machineId: this.machineId,
      sessionId: this.sessionId,
      session: this.transcriptSession(),
      messages: this.messages,
      messageStart: this.messageStart,
      behaviors: this.behaviors,
      contentRendering: this.contentRendering,
      transcriptRenderers: this.transcriptRenderers,
      toolRendererSelection: (entry) => this.toolRendererSelection(entry),
      rendererScope: this.transcriptRendererScope(),
      workspaceContext: this.workspaceContext,
      anchors: { message: chatMessageAnchorKey, event: chatEventAnchorKey },
      disclosure: {
        isOpen: (key, defaultOpen) => this.isDisclosureOpen(key, defaultOpen),
        toggle: (key, event, defaultOpen) => { this.onDisclosureToggle(key, event, defaultOpen); },
        seed: (element, key, fallbackOpen) => { this.seedDisclosure(element, key, fallbackOpen); },
      },
      metadataLabel: (message) => this.messageMetaLabel(message),
      actions: this.messageActionController,
      openQuestionId: () => this.openQuestion()?.askId,
      questionOutcomes: this.questionOutcomes,
      questionIds: this.questionIds,
      askDraftSessionId: this.askDraftSessionId,
      onSubmitAsk: this.onSubmitAsk,
      onQuestionActionsChange: this.onQuestionActionsChange === undefined ? undefined : this.handleQuestionActionsChange,
      openImageGallery: (images, index) => { this.openToolImageGallery(images, index); },
    };
  }

  private renderMessage(message: ChatLine, index: number, entryActionHeaders: ReadonlySet<ChatLine>) {
    return transcript.renderMessage(this.transcriptRenderContext(), message, index, entryActionHeaders);
  }

  private renderToolImageOutputs(group: Extract<ChatDisplayGroup, { kind: "tool-images" }>, entryActionHeaders: ReadonlySet<ChatLine>) {
    return transcript.renderToolImageOutputs(this.transcriptRenderContext(), group, entryActionHeaders);
  }

  private renderMessageGroup(group: Extract<ChatGroup, { kind: "group" }>, liveTail: boolean, entryActionHeaders: ReadonlySet<ChatLine> = new Set()) {
    // Quiet mode keeps the live group expanded-on-demand: it is the one group a
    // reader opens while work is running, so its identity must not change as it grows.
    const defaultOpen = liveTail && !this.quietMode;
    const disclosureKey = this.groupDisclosureKey(group, liveTail);
    if (liveTail) {
      const liveOpen = this.carriedGroupOpen.get(disclosureKey) ?? this.isDisclosureOpen(disclosureKey, defaultOpen);
      const identity = this.liveTailIdentity(group);
      if (identity !== undefined) this.lastLiveTail = { ...identity, open: liveOpen };
    } else {
      const identity = this.liveTailIdentity(group);
      if (identity !== undefined && this.matchesLiveTail(identity)) {
        // Fork-local: the group just stopped being the live tail (a later message
        // committed mid-turn). Carry its tail-phase state across the key switch so
        // open stays open and closed stays closed.
        if (this.lastLiveTail?.open) this.carriedGroupOpen.set(disclosureKey, true);
        else this.carriedGroupOpen.delete(disclosureKey);
      }
    }
    // Fork-local: a carried open state (from the live->completed transition) wins
    // over the historical default; an explicit toggle deletes the carry-over.
    const open = this.carriedGroupOpen.get(disclosureKey) ?? this.isDisclosureOpen(disclosureKey, defaultOpen);
    return transcript.renderMessageGroup(this.transcriptRenderContext(), group, liveTail, entryActionHeaders, {
      open,
      anchor: this.groupAnchorKey(group, liveTail),
      toggle: (event) => { this.onDisclosureToggle(disclosureKey, event, defaultOpen); },
      key: disclosureKey,
    });
  }

  /**
   * Fork-local: seed an element's open state from the disclosure records on its
   * FIRST render for a given key, then leave the native <details> in charge of
   * its own open state. Live-turn re-renders therefore never re-bind ?open and
   * can never snap a panel the user opened shut mid-turn; records still update
   * on every toggle (reload persistence + seeding newly created elements).
   */
  private seedDisclosure(element: HTMLElement | undefined, key: string, fallbackOpen: boolean): void {
    if (element === undefined || element === null) return;
    const marker = element as HTMLElement & { [seed: symbol]: string | undefined };
    if (marker[ChatView.DISCLOSURE_SEED] === key) return;
    marker[ChatView.DISCLOSURE_SEED] = key;
    const carried = this.carriedGroupOpen.get(key);
    const open = carried ?? this.isDisclosureOpen(key, fallbackOpen);
    const details = element as HTMLDetailsElement;
    if (open !== details.open) details.open = open;
  }

  /**
   * Fork-local: carry explicit-open records across the disclosure-key basis
   * migration (streamId during the live phase -> entryId at commit). Two
   * triggers: a message rendered with both ids (event-path commit), or a
   * position that streamed under a streamId but now shows an entryId without
   * one (history-first commit via snapshot merge — history never carries
   * streamId, so without the position fallback those commits never migrated).
   */
  private migrateDisclosureIdentities(): void {
    this.messages.forEach((message, index) => {
      const streamId = message.streamId;
      const entryId = message.entryId;
      if (streamId !== undefined && entryId !== undefined) {
        this.migrateStreamIdToEntry(streamId, entryId, message.parts.length);
        this.liveBasisByIndex.delete(index);
        return;
      }
      if (streamId !== undefined) {
        this.liveBasisByIndex.set(index, streamId);
        return;
      }
      if (entryId !== undefined) {
        const live = this.liveBasisByIndex.get(index);
        if (live !== undefined && !this.migratedIdentities.has(live)) {
          this.migrateStreamIdToEntry(live, entryId, message.parts.length);
        }
        this.liveBasisByIndex.delete(index);
        return;
      }
      this.liveBasisByIndex.delete(index);
    });
  }

  private migrateStreamIdToEntry(streamId: string, entryId: string, partCount: number): void {
    if (this.migratedIdentities.has(streamId)) return;
    this.migratedIdentities.add(streamId);
    for (let partIndex = 0; partIndex < partCount; partIndex++) {
      const oldBase = transcript.partIntentKey(this.machineId, this.sessionId, streamId, partIndex);
      const newBase = transcript.partIntentKey(this.machineId, this.sessionId, entryId, partIndex);
      this.disclosures.migrateExplicitOpen(`thinking:${oldBase}`, `thinking:${newBase}`);
      this.disclosures.migrateExplicitOpen(`skill:${oldBase}`, `skill:${newBase}`);
      if (!this.behaviors.rememberDisclosures) {
        for (const prefix of ["thinking:", "skill:"]) {
          const value = this.transientDisclosures.get(prefix + oldBase);
          if (value === undefined) continue;
          this.transientDisclosures.delete(prefix + oldBase);
          this.transientDisclosures.set(prefix + newBase, value);
        }
      }
    }
  }

  /**
   * Fork-local: record the live tail group's effective open state under its
   * completed-state disclosure key when the session goes idle. Only OPEN is
   * recorded — closed is already the completed default — so "open stays open,
   * closed stays closed" across the turn-end transition.
   */
  private carryOverLiveTailDisclosure(): void {
    const groups = this.groupedMessages();
    const last = groups.at(-1);
    if (last === undefined || last.kind !== "group") return;
    const completedKey = this.groupDisclosureKey(last, false);
    const identity = this.liveTailIdentity(last);
    if (identity !== undefined && this.matchesLiveTail(identity)) {
      // Trust the recorded tail-phase state: re-reading the live key here would
      // see a post-commit identity that never carried the user's choices.
      if (this.lastLiveTail?.open) this.carriedGroupOpen.set(completedKey, true);
      else this.carriedGroupOpen.delete(completedKey);
      return;
    }
    const liveKey = this.groupDisclosureKey(last, true);
    if (!this.isDisclosureOpen(liveKey, !this.quietMode)) return;
    this.carriedGroupOpen.set(completedKey, true);
  }

  /** Commit-stable identity of a group: start index + first message's durable id. */
  private liveTailIdentity(group: Extract<ChatGroup, { kind: "group" }>): { startIndex: number; firstIdentity: string } | undefined {
    const first = group.messages[0]?.message;
    if (first === undefined) return undefined;
    return { startIndex: group.startIndex, firstIdentity: first.streamId ?? first.entryId ?? String(group.startIndex) };
  }

  private matchesLiveTail(identity: { startIndex: number; firstIdentity: string }): boolean {
    return this.lastLiveTail !== undefined
      && this.lastLiveTail.startIndex === identity.startIndex
      && this.lastLiveTail.firstIdentity === identity.firstIdentity;
  }

  private messageMetaLabel(message: ChatLine): string {
    const cached = this.messageMetaCache.get(message);
    if (cached !== undefined) return cached;
    const label = chatMessageMetadataLabel(message);
    this.messageMetaCache.set(message, label);
    return label;
  }

  private transcriptSession(): SessionRef {
    if (this.imageSession?.id !== this.sessionId || this.imageSession.cwd !== this.sessionCwd) {
      this.imageSession = { id: this.sessionId, cwd: this.sessionCwd };
    }
    return this.imageSession;
  }

  private isDisclosureOpen(key: string, defaultOpen: boolean): boolean {
    return this.behaviors.rememberDisclosures
      ? this.disclosures.isOpen(key, defaultOpen)
      : this.transientDisclosures.get(key) ?? defaultOpen;
  }

  private onDisclosureToggle(key: string, event: Event, defaultOpen: boolean) {
    const details = event.currentTarget;
    if (!(details instanceof HTMLDetailsElement)) return;
    const changed = this.isDisclosureOpen(key, defaultOpen) !== details.open;
    // Fork-local: an explicit choice supersedes any carried live-tail state.
    const carried = this.carriedGroupOpen.delete(key);
    this.lastLiveTail = undefined;
    if (this.behaviors.rememberDisclosures) this.disclosures.applyToggle(key, details.open, defaultOpen);
    else this.transientDisclosures.set(key, details.open);
    if (changed || carried) this.requestUpdate();
  }

  private get handlesScrollIntent(): boolean {
    return this.behaviors.followTail || this.behaviors.rememberPosition || this.behaviors.anchorPrepends || this.behaviors.anchorEnhancements;
  }

  private scrollContentChanged(changed: Map<string, unknown>): boolean {
    return changed.has("messages") || changed.has("transcriptRenderers") || changed.has("historyReady") || changed.has("messageEnd") || changed.has("messageTotal") || changed.has("onSubmitAsk") || changed.has("pendingDialogs") || changed.has("closedDialogs");
  }

  private requestLoadMore(): void {
    if (this.loadMoreRequested || !this.hasMore || this.loadingMore || this.onLoadMore === undefined) return;
    this.loadMoreRequested = true;
    this.onLoadMore();
  }

  private openQuestion() {
    return openTranscriptQuestion(this.messages, {
      historyReady: this.historyReady,
      messageEnd: this.messageEnd,
      messageTotal: this.messageTotal,
      writable: this.onSubmitAsk !== undefined,
    });
  }

  private isNewOpenDialog(previous: unknown): boolean {
    const oldest = this.pendingDialogs[0];
    if (oldest === undefined) return false;
    if (!Array.isArray(previous)) return true;
    const previousOldest: unknown = previous[0];
    return typeof previousOldest !== "object" || previousOldest === null || Reflect.get(previousOldest, "dialogId") !== oldest.dialogId;
  }

  /** Public navigation hooks delegate to the viewport owner. */
  restoreScrollPosition(): void {
    this.scrollFlows.restorePosition();
  }

  saveScrollPosition(sessionId = this.sessionId): void {
    this.scrollFlows.savePosition(chatScrollScopeKey(this.machineId, sessionId));
  }

  private scrollAnchorElements(): HTMLElement[] {
    return Array.from(this.renderRoot.querySelectorAll<HTMLElement>("[data-scroll-anchor-id]"));
  }

  private groupDisclosureKey(group: Extract<ChatGroup, { kind: "group" }>, liveTail: boolean): string {
    return liveTail
      ? `${this.sessionId}:live:${chatLineIdentity(group.startIndex, group.messages[0]?.message)}`
      : `${this.sessionId}:${chatLineIdentity(group.endIndex, group.messages.at(-1)?.message)}`;
  }


  private groupAnchorKey(group: Extract<ChatGroup, { kind: "group" }>, live: boolean): string | undefined {
    // Historical groups can absorb earlier events; live groups grow at the end.
    // Skip transient members rather than persisting their display indexes.
    const durableIdentities = group.messages
      .map(({ message }) => chatLineScrollIdentity(message))
      .filter((identity): identity is string => identity !== undefined);
    const identity = live ? durableIdentities[0] : durableIdentities.at(-1);
    if (identity === undefined) return undefined;
    return live ? `g:${identity}` : `g-end:${identity}`;
  }

  static override styles = chatStyles;
}
