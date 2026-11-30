import { reservationProbe } from './weixin-chief-guard';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { CodexRpc, RpcError } from './rpc';
import { Conversation } from './conversation';
import type { RpcId, RpcMessage } from './protocol';
import type { Thread } from './generated/v2/Thread';
import type { ReasoningEffort } from './generated/ReasoningEffort';
import type { Turn } from './generated/v2/Turn';
import { RecoveryStore, type SavedDraft } from './recovery';
import { SessionTitles } from './session-titles';
import { AuxiliaryAgent } from './auxiliary-agent';
import { SessionOutlines } from './session-outlines';
import { outlineTurns } from './session-outline';
import { Preferences } from './preferences';
import { Skills, skillNames, type SkillInput } from './skills';
import { PromptTreeService } from './prompt-tree-service';
import { OmpProject, type OmpConversation } from './omp-session';
export type { DisplayItem, PendingRequest, QueuedInput, Notice } from './conversation';
export interface Completion { threadId: string; turnId: string; title: string; status: 'completed' | 'failed' }

/** One project runtime; changing the selected conversation never stops its work. */
export class Controller extends EventEmitter {
  private selected: Conversation;
  private omp?: OmpConversation;
  private openingOmp = false;
  private readonly ompProjects = new Map<string, OmpProject>();
  private get active() { return this.omp ?? this.selected; }
  get engine() { return this.omp ? 'omp' as const : 'codex' as const; }
  get sessionId() { return this.omp?.id ?? this.selected.thread?.id; }
  get sessionKey() { return this.omp ? 'omp:' + this.omp.id : this.selected.thread?.id; }
  get codexThread() { return this.selected.thread; }
  get codexConnection() { return this.selected.connection; }
  get ompThinking() { return this.omp?.thinking; }
  get ompSession() { return this.omp; }
  get commandTarget() { return this.active; }
  private readonly conversations = new Map<string, Conversation>();
  private readonly archived = new Set<string>();
  private navigation = '';
  private globalDiagnostics: string[] = [];
  sessionsVersion = 0;
  private recovery?: RecoveryStore;
  private recoveryError = '';
  private reconnecting?: Promise<void>;
  private metadataVersion = 0;
  private ownerEpoch = 0;
  private readonly unread = new Map<string, Completion>();
  private readonly results = new Map<string, Completion>();
  private readonly titles: SessionTitles;
  private readonly auxiliary: AuxiliaryAgent;
  private outlines?: SessionOutlines;
  private readonly titleJobs = new Map<string, { abort: AbortController; name?: string }>();
  private readonly titleChanges = new Map<string, { name: string; revision: string }>();
  private readonly nameWrites = new Map<string, Promise<void>>();
  notifications = true;
  readonly skills: Skills;
  readonly promptTree: PromptTreeService;

  constructor(readonly rpc: CodexRpc, cwd: string, readonly preferences = new Preferences()) {
    super();
    this.promptTree = new PromptTreeService(rpc.options);
    this.skills = new Skills(rpc, () => this.selected.cwd, () => this.changed());
    rpc.on('notification', (message: RpcMessage) => {
      if (['thread/settings/updated', 'thread/goal/updated', 'thread/goal/cleared', 'thread/reverted'].includes(message.method ?? '')) this.ownerEpoch++;
      if (message.method === 'skills/changed') { this.skills.invalidate(); this.changed(); }
    });
    this.auxiliary = new AuxiliaryAgent(() => rpc.createPeer());
    this.titles = new SessionTitles(this.auxiliary);
    this.selected = this.create(cwd);
    rpc.on('notification', (message: RpcMessage) => {
      if (message.method === 'turn/completed') this.sessionsVersion++;
      if (message.method === 'serverRequest/resolved' && !message.params?.threadId) {
        for (const conversation of this.all()) conversation.onNotification(message);
        return;
      }
      const id = message.params?.threadId ?? message.params?.thread?.id;
      if (id && message.method === 'thread/name/updated') {
        this.updateThreadName(id, message.params.threadName); return;
      }
      const target = id ? this.conversation(id) : this.selected;
      if (target && message.method === 'thread/closed') target.hydrated = false;
      target?.onNotification(message);
      if (id && (['turn/completed', 'thread/started', 'thread/archived', 'thread/deleted'].includes(message.method ?? '')
        || (message.method === 'item/completed' && message.params.item.type === 'userMessage')))
        this.promptTree.invalidate(id);
    });
    rpc.on('request', (message: RpcMessage) => {
      const id = message.params?.threadId;
      const target = id ? this.conversation(id) : this.selected;
      target?.onRequest(message);
    });
    rpc.on('diagnostic', (text: string) => {
      this.globalDiagnostics.push(text); this.globalDiagnostics = this.globalDiagnostics.slice(-30);
    });
    rpc.on('disconnected', (text: string) => {
      this.ownerEpoch++;
      this.metadataVersion++;
      this.cancelTitles();
      this.outlines?.cancelAll();
      for (const conversation of this.all()) {
        conversation.turnUsage.disconnect();
        conversation.connection = 'disconnected'; conversation.activeTurn = null;
        conversation.hydrated = false;
        conversation.invalidateRequests(); conversation.queuePaused = true; conversation.notice(text, true);
      }
    });
    rpc.on('closing', () => { this.ownerEpoch++; this.metadataVersion++; this.cancelTitles(); this.outlines?.cancelAll(); });
  }

  private all() { return new Set([this.selected, ...this.conversations.values()]); }
  get ownerGeneration() { return this.ownerEpoch; }
  controlledConversations() {
    return [...this.all()].filter(c => c.thread && c.hydrated && c.connection === 'ready'
      && !this.isArchived(c.thread.id) && this.rpc.ownsThread?.(c.thread.id));
  }
  private find(id: string) { return this.conversations.get(id) ?? (this.codexThread?.id === id ? this.selected : undefined); }
  /** Register before any await. Requests and replies always reach the same owner. */
  private conversation(id: string) {
    const existing = this.find(id);
    if (existing) return existing;
    const next = this.create(this.cwd);
    next.thread = { id, cwd: this.cwd } as Thread;
    this.conversations.set(id, next);
    return next;
  }
  private emptyRecoverySession(id: string) {
    const saved = this.recovery?.session(id), conversation = this.find(id);
    return !!saved && !saved.name?.trim() && !saved.preview?.trim()
      && !saved.draft.text && !saved.draft.images.length && !saved.queue.length
      && !saved.unconfirmed.length && !saved.inflight
      && !conversation?.items.length && !conversation?.turns.size && !conversation?.activeTurn
      && !conversation?.requests.length && !conversation?.queue.length
      && !conversation?.unconfirmed.length && !conversation?.inflight;
  }
  private async prepareSession(id: string, recoverEmpty = false, refreshOutline = true) {
    const next = this.conversation(id);
    if (!next.hydrated) {
      try { await next.resume(id); }
      catch (error) {
        // A blank local selection can outlive its backend record. Only automatic
        // recovery may replace it, and only after an explicit missing-rollout reply.
        if (!recoverEmpty || !this.emptyRecoverySession(id) || !(error instanceof RpcError)
          || error.message !== `no rollout found for thread id ${id}`) throw error;
        const replacement = await this.prepareNew(next.cwd);
        // Typing can continue while creation is pending. Keep any new input
        // attached to the original selection instead of discarding it.
        if (!this.emptyRecoverySession(id)) throw error;
        this.recovery?.remove(id);
        this.conversations.delete(id);
        return replacement;
      }
      next.hydrated = true;
      await this.outlines?.load(id);
      if (refreshOutline) void this.outlines?.resume(id, this.auxiliaryModel(next), outlineTurns(next.items, next.turns));
    }
    return next;
  }
  private async prepareNew(cwd: string) {
    const path = resolve(this.cwd, cwd);
    if (!(await stat(path)).isDirectory()) throw new Error('The workspace path must be a directory');
    await this.preferences.load();
    const model = this.preferences.model;
    if (model && this.selected.models.length && !this.selected.models.some(m => m.model === model && !m.hidden))
      throw new Error(`The saved model ${model} is unavailable. Choose another in New session model.`);
    const result = await this.rpc.request('thread/start', { cwd: path, ...(model ? { model } : {}) });
    // A notification may already have registered this id while the RPC was pending.
    const next = this.conversation(result.thread.id);
    next.adopt(result); next.hydrated = true;
    await this.outlines?.enableNew(result.thread.id);
    return next;
  }
  private create(cwd: string) {
    const conversation = new Conversation(this.rpc, cwd);
    if (this.recovery) conversation.checkpoint = () => this.flushRecovery();
    if (this.selected) {
      conversation.connection = this.codexConnection;
      conversation.models = this.selected.models; conversation.account = this.selected.account;
    }
    let previous = '';
    conversation.on('activity', () => { this.sessionsVersion++; });
    conversation.on('terminal', ({ turn, at }: { turn: Turn; at: string }) => {
      if (conversation.thread && this.controlledConversations().includes(conversation))
        this.emit('ownerTerminal', { session: conversation.thread.id, turn: turn.id, kind: turn.status, at });
    });
    conversation.on('firstInput', (text: string, previousName: string | null) => { void this.generateTitle(conversation, text, previousName); });
    conversation.on('outlineChanged', () => {
      if (conversation.thread && this.codexConnection === 'ready' && !this.isArchived(conversation.thread.id))
        void this.outlines?.update(conversation.thread.id, this.auxiliaryModel(conversation), outlineTurns(conversation.items, conversation.turns));
    });
    conversation.on('completed', (turn: Turn) => {
      if (!conversation.thread || !['completed', 'failed'].includes(turn.status)) return;
      // A queue is one stretch of work. Report success when its last turn ends.
      if (turn.status === 'completed' && conversation.queue.length && !conversation.queuePaused) return;
      const event: Completion = { threadId: conversation.thread.id, turnId: turn.id,
        title: conversation.thread.name || conversation.thread.preview || 'Codex', status: turn.status as Completion['status'] };
      this.unread.set(event.threadId, event);
      this.results.set(event.threadId, event);
      this.emit('completion', event);
    });
    conversation.on('change', () => {
      if (conversation.activeTurn && conversation.thread) {
        this.unread.delete(conversation.thread.id);
        this.results.delete(conversation.thread.id);
      }
      this.saveConversation(conversation);
      const status = JSON.stringify([conversation.thread?.name, conversation.activeTurn, conversation.operation,
        conversation.requests.length, conversation.queue.length, conversation.unconfirmed.length, conversation.endedTurns.size, conversation.thread?.recencyAt]);
      // Background deltas stay in memory; only status changes redraw the rail.
      if (conversation === this.selected || status !== previous) this.changed();
      previous = status;
    });
    return conversation;
  }
  private remember(conversation: Conversation) {
    if (conversation.thread) this.conversations.set(conversation.thread.id, conversation);
  }
  private ensureSelection() {
    if (this.codexConnection !== 'ready') throw new Error('Codex is not connected yet');
    if (this.selecting) throw new Error('Wait for the session to finish opening');
    this.remember(this.selected);
  }


  private projectForOmp(path = this.cwd) {
    const cwd = realpathSync(path);
    let project = this.ompProjects.get(cwd);
    if (!project) {
      project = new OmpProject(cwd, this.rpc, () => this.changed());
      this.ompProjects.set(cwd, project);
    }
    return project;
  }

  private ompSessionForKey(key: string) {
    const id = key.slice('omp:'.length);
    return [...this.ompProjects.values()].map(project => project.find(id)).find(Boolean);
  }

  get ompRows() {
    try { return this.projectForOmp().rows(); }
    catch { return []; }
  }
  refreshOmp() { return Promise.resolve().then(() => this.projectForOmp().refresh()); }
  async openOmp(id?: string, cwd = this.cwd) {
    if (this.selecting) throw new Error('Wait for the session to finish opening.');
    this.openingOmp = true;
    this.navigation = id ? 'Opening omp session…' : 'Starting omp…'; this.changed();
    try {
      this.omp = await this.projectForOmp(cwd).open(id);
      return this.omp.id;
    } finally { this.openingOmp = false; this.navigation = ''; this.changed(); }
  }
  async setOmpPinned(id: string) {
    const project = this.projectForOmp();
    await project.setFlags(id, 'toggle-pin');
  }
  async restoreOmp(id: string) { await this.projectForOmp().setFlags(id, { archived: false }); }
  async archiveOmp(id: string, replacement: { id: string; source?: string } | undefined, hasDraft: () => boolean) {
    const project = this.projectForOmp();
    if (this.selecting || !project.canArchive(id)) throw new Error('Finish the task and pending input before archiving this omp session.');
    if (hasDraft()) throw new Error('Send or clear this session’s draft before archiving it.');
    const current = this.omp?.id === id;
    this.navigation = 'Archiving omp session…'; this.changed();
    try {
      const nextOmp = current && replacement?.source === 'omp' ? await project.open(replacement.id) : undefined;
      const nextCodex = current && !nextOmp && this.codexConnection === 'ready'
        ? await (replacement ? this.prepareSession(replacement.id)
          : this.codexThread && !this.isArchived(this.codexThread.id) ? this.prepareSession(this.codexThread.id)
            : this.prepareNew(project.cwd)) : undefined;
      if (hasDraft()) throw new Error('Send or clear this session’s draft before archiving it.');
      await project.setFlags(id, { archived: true });
      if (current) { this.omp = nextOmp; if (nextCodex) this.selected = nextCodex; }
      this.sessionsVersion++;
    } finally { this.navigation = ''; this.changed(); }
  }
  async closeOmp() { await Promise.all([...this.ompProjects.values()].map(project => project.close())); }

  get thread() { return this.omp ? undefined : this.selected.thread; }
  set thread(value: Conversation['thread']) {
    const previous = this.selected.thread?.id;
    if (previous && previous !== value?.id && this.conversations.get(previous) === this.selected) this.conversations.delete(previous);
    this.selected.thread = value; this.selected.hydrated = !!value;
    this.remember(this.selected);
  }
  get effective() { return this.active.effective; }
  set effective(value: Conversation['effective']) { this.selected.effective = value; }
  get items() { return this.active.items; }
  set items(value: Conversation['items']) { this.selected.items = value; }
  get requests() { return this.active.requests; }
  set requests(value: Conversation['requests']) { this.selected.requests = value; }
  get queue() { return this.active.queue; }
  get unconfirmed() { return this.active.unconfirmed; }
  set queue(value: Conversation['queue']) { this.selected.queue = value; }
  get queuePaused() { return this.active.queuePaused; }
  set queuePaused(value: Conversation['queuePaused']) { this.selected.queuePaused = value; }
  get historyCursor() { return this.active.historyCursor; }
  set historyCursor(value: Conversation['historyCursor']) { this.selected.historyCursor = value; }
  get activeTurn() { return this.active.activeTurn; }
  set activeTurn(value: Conversation['activeTurn']) { this.selected.activeTurn = value; }
  get notices() { return this.active.notices; }
  set notices(value: Conversation['notices']) { this.active.notices = value; }
  get diff() { return this.active.diff; }
  set diff(value: Conversation['diff']) { this.selected.diff = value; }
  get plan() { return this.active.plan; }
  set plan(value: Conversation['plan']) { this.selected.plan = value; }
  get tokens() { return this.active.tokens; }
  set tokens(value: Conversation['tokens']) { this.selected.tokens = value; }
  get modelOverride() { return this.selected.modelOverride; }
  set modelOverride(value: Conversation['modelOverride']) { this.selected.modelOverride = value; }
  get effortOverride() { return this.selected.effortOverride; }
  set effortOverride(value: Conversation['effortOverride']) { this.selected.effortOverride = value; }
  get threads() { return this.selected.threads; }
  set threads(value: Conversation['threads']) { this.selected.threads = value; }
  get threadsCursor() { return this.selected.threadsCursor; }
  set threadsCursor(value: Conversation['threadsCursor']) { this.selected.threadsCursor = value; }
  get cwd() { return this.active.cwd; }
  set cwd(value: Conversation['cwd']) { this.selected.cwd = value; }
  get connection() { return this.active.connection; }
  set connection(value: Conversation['connection']) { for (const c of this.all()) c.connection = value; }
  get models() { return this.active.models; }
  get account() { return this.active.account; }
  get diagnostics() { return [...this.globalDiagnostics, ...this.selected.diagnostics].slice(-30); }
  get endedTurns() { return this.active.endedTurns; }
  get turns() { return this.active.turns; }
  get turnMetricsSnapshot() {
    const tracker = this.active.turnUsage;
    const current = this.activeTurn;
    if (current) {
      const started = this.turns.get(current)?.startedAt;
      return { usage: tracker.current(current), durationMs: typeof started === 'number' ? Date.now() - started * 1000 : null };
    }
    const last = [...tracker.completed.entries()].at(-1);
    return last ? { usage: last[1], durationMs: this.turns.get(last[0])?.durationMs } : undefined;
  }
  get model() { return this.active.model; }
  get effort() { return this.active.effort; }
  get operation() { return this.navigation || this.active.operation; }
  set operation(value: string) { this.selected.operation = value; }
  get selecting() { return this.navigation !== ''; }
  get busy() { return this.selecting || this.active.busy; }
  get sessionReady() { return this.active.hydrated && this.connection === 'ready'; }
  get hasWork() { return [...this.ompProjects.values()].some(project => project.hasWork) || [...this.all()].some(c => c.busy || c.queue.length || c.requests.length || c.unconfirmed.length); }
  sessionStatus(id: string) {
    const c = this.find(id);
    return { running: !!c?.activeTurn, waiting: !!(c?.requests.length || c?.unconfirmed.length),
      completed: this.unread.get(id)?.status === 'completed', failed: this.unread.get(id)?.status === 'failed' };
  }
  sessionNeedsPermission(id: string) {
    return !!this.find(id)?.requests.some(request => [
      'item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval',
    ].includes(request.method));
  }
  sessionHasContent(id: string) {
    const c = this.find(id);
    return !!(c?.items.length || c?.activeTurn || c?.requests.length || c?.queue.length || c?.unconfirmed.length);
  }
  sessionThread(id: string) { return this.find(id)?.thread; }
  sessionTitleRevision(id: string) { return this.titleChanges.get(id)?.revision; }
  isArchived(id: string) { return this.archived.has(id); }
  canArchiveSession(id: string) {
    const conversation = this.find(id);
    return this.codexConnection === 'ready' && !this.selecting && !this.isArchived(id)
      && !conversation?.busy && !conversation?.requests.length && !conversation?.queue.length && !conversation?.unconfirmed.length;
  }
  changed() {
    this.skills.sync();
    if (this.selected.thread?.id) this.recovery?.select(this.selected.thread.id);
    this.emit('change');
  }
  sessionResult(id: string) { return this.results.get(id); }
  unreadResult(id: string) { return this.unread.get(id); }
  markRead(id: string, result: Completion) {
    // A late viewport inspection must never consume a newer result or another session.
    if (this.thread?.id !== id || this.unread.get(id) !== result || this.sessionStatus(id).running
      || this.sessionStatus(id).waiting) return;
    this.unread.delete(id); this.changed();
  }
  setNotifications(enabled: boolean) { this.notifications = enabled; this.recovery?.setNotifications(enabled); this.changed(); }
  get newSessionModel() { return this.preferences.model; }
  isPinned(id: string) { return this.preferences.pinned.includes(id); }
  async setPinned(id: string, pinned: boolean) {
    if (!id || this.isArchived(id)) return;
    await this.preferences.setPinned(id, pinned); this.sessionsVersion++; this.changed();
  }
  useOutlines(directory?: string) { this.outlines = new SessionOutlines(this.auxiliary, this.rpc, () => this.changed(), directory); }
  get outline() { return this.outlines?.snapshot(this.thread?.id); }
  private auxiliaryModel(conversation: Conversation) {
    const model = conversation.modelOverride ?? conversation.effective?.model;
    const info = conversation.models.find(m => m.model === model || m.id === model);
    return { cwd: conversation.cwd, model, modelProvider: conversation.effective?.modelProvider,
      effort: info?.supportedReasoningEfforts.some(e => e.reasoningEffort === 'low') ? 'low' as const : undefined };
  }
  async generateOutline(id: string, rebuild = false) {
    if (!this.outlines || !this.sessionReady || this.thread?.id !== id || this.selecting || this.isArchived(id)) return;
    await this.outlines.generate(id, this.auxiliaryModel(this.selected), outlineTurns(this.items, this.turns), rebuild);
  }
  outlineTarget(id: string, revision: string, node: string, visit: number) {
    if (this.thread?.id !== id || this.isArchived(id)) return;
    return this.outlines?.target(id, revision, node, visit);
  }
  outlineLocation(id: string, prompt: string) {
    if (this.thread?.id !== id) return;
    return this.outlines?.location(id, prompt);
  }
  async flushOutlines() { await this.outlines?.flush(); }
  async refreshPreferences() { await this.preferences.load(); this.changed(); }
  async setNewSessionModel(model?: string) {
    if (model && !this.models.some(m => m.model === model && !m.hidden)) throw new Error('Choose an available model.');
    await this.preferences.setModel(model); this.changed();
  }

  useRecovery(store: RecoveryStore) {
    this.recovery = store; this.notifications = store.notifications;
    store.onError = error => {
      if (this.recoveryError === error.message) return;
      this.recoveryError = error.message;
      this.notice(`Drafts could not be saved: ${error.message}`, true);
    };
    for (const saved of store.sessions) {
      const conversation = this.conversation(saved.id);
      conversation.cwd = saved.cwd;
      conversation.thread = { id: saved.id, cwd: saved.cwd, name: saved.name, preview: saved.preview } as Thread;
      conversation.pendingForkTitle = saved.pendingForkTitle && { ...saved.pendingForkTitle };
      for (const [id, usage] of Object.entries(saved.turnUsage ?? {})) conversation.turnUsage.completed.set(id, usage);
      conversation.queue = structuredClone(saved.queue.filter(q => q.id !== saved.inflight?.id));
      conversation.unconfirmed = structuredClone([...new Map([...saved.unconfirmed,
        ...(saved.inflight ? [saved.inflight] : [])].map(q => [q.id, q])).values()]);
      conversation.queuePaused = true;
    }
    for (const conversation of this.all()) conversation.checkpoint = () => this.flushRecovery();
  }
  private saveConversation(conversation: Conversation) {
    const thread = conversation.thread;
    if (!this.recovery || !thread || this.isArchived(thread.id)) return;
    this.recovery.update({ id: thread.id, cwd: conversation.cwd, name: thread.name ?? undefined, preview: thread.preview,
      pendingForkTitle: conversation.pendingForkTitle,
      turnUsage: Object.fromEntries(conversation.turnUsage.completed),
      draft: this.recovery.session(thread.id)?.draft ?? { text: '', images: [] },
      queue: conversation.queue, unconfirmed: conversation.unconfirmed, inflight: conversation.inflight });
  }
  savedDraft(id: string): SavedDraft | undefined {
    return id.startsWith('omp:') ? this.recovery?.ompDraft(id) : this.recovery?.session(id)?.draft;
  }
  saveDraft(id: string, draft: SavedDraft) {
    if (!this.recovery || this.isArchived(id)) return;
    if (id.startsWith('omp:')) { this.recovery.setOmpDraft(id, draft); return; }
    const conversation = this.find(id);
    if (conversation) this.saveConversation(conversation);
    const saved = this.recovery.session(id);
    if (saved) this.recovery.update({ ...saved, draft });
  }
  async flushRecovery() {
    for (const conversation of this.all()) this.saveConversation(conversation);
    await this.recovery?.flush(); this.recoveryError = '';
  }
  notice(text: string, error = false) { this.active.notice(text, error); }
  sessionNotice(id: string | undefined, text: string, error = false) {
    (id?.startsWith('omp:') ? this.ompSessionForKey(id) : id ? this.find(id) : this.active)?.notice(text, error);
  }
  preserveInput(id: string | undefined, text: string, images: string[], skills: SkillInput[] = []) {
    const conversation = id ? this.find(id) : this.selected;
    if (!conversation) return;
    conversation.queue.unshift({ id: randomUUID(), text, images, ...(skills.length ? { skills: structuredClone(skills) } : {}) });
    conversation.queuePaused = true; conversation.changed();
  }
  async act(action: () => Promise<unknown>) {
    try { await action(); } catch (error) { this.notice(error instanceof Error ? error.message : String(error), true); }
  }

  private async readAccountAndModels() {
    const version = ++this.metadataVersion;
    const publishAccount = (account: string) => {
      if (version !== this.metadataVersion) return;
      for (const conversation of this.all()) conversation.account = account;
      this.changed();
    };
    // Account text is display metadata. It must not delay opening a session,
    // and its late reply must follow selection without reviving a closed backend.
    void this.rpc.request('account/read', { refreshToken: false }).then(a => {
      publishAccount(a.account?.type === 'chatgpt' ? `ChatGPT · ${a.account.planType ?? 'Signed in'}`
        : a.account?.type ?? (a.requiresOpenaiAuth ? 'Sign in with codex login' : 'Connected'));
    }, () => publishAccount('Account unavailable'));
    try {
      const models = await this.rpc.request('model/list', {});
      if (version === this.metadataVersion)
        for (const conversation of this.all()) conversation.models = models.data ?? [];
    } catch (error) {
      if (version === this.metadataVersion) this.selected.notice(`Could not load models: ${(error as Error).message}`, true);
    }
    if (version !== this.metadataVersion) throw new Error('Codex disconnected while connecting.');
  }

  async connect(resumeId?: string, fresh = false, refreshOutline = true) {
    this.ownerEpoch++;
    try { await this.preferences.load(); }
    catch (error) { this.notice(`Could not read new session preferences: ${(error as Error).message}`, true); }
    await this.rpc.start();
    await this.readAccountAndModels();
    this.connection = 'ready';
    const retired = resumeId === undefined ? reservationProbe()?.retired?.() : null;
    const saved = fresh ? undefined : this.recovery?.selected;
    const id = resumeId ?? (saved === retired ? undefined : saved);
    if (id && this.recovery?.session(id)) { this.selected = this.conversation(id); this.changed(); }
    if (this.omp || this.openingOmp) {
      // Finishing Codex startup in the background must not replace an omp
      // selection or a newer Codex selection the user made in the meantime.
      const initial = this.selected;
      const prepared = await (id ? this.prepareSession(id, resumeId === undefined, refreshOutline) : this.prepareNew(initial.cwd));
      if (this.selected === initial) this.selected = prepared;
    } else if (id) await this.resume(id, resumeId === undefined, refreshOutline);
    else await this.newThread();
    this.sessionsVersion++; this.changed();
  }
  reconnect(): Promise<void> {
    if (this.reconnecting) return this.reconnecting;
    if (this.connection === 'ready' && this.sessionReady) return Promise.resolve();
    const work = this.reconnectBackend().finally(() => { this.reconnecting = undefined; });
    this.reconnecting = work; return work;
  }
  private async reconnectBackend() {
    if (this.selecting || [...this.all()].some(c => !!c.operation)) throw new Error('Wait for the current operation to finish.');
    const recoverEmpty = !!this.thread && this.emptyRecoverySession(this.thread.id);
    this.navigation = 'Reconnecting…'; this.connection = 'connecting'; this.changed();
    try {
      for (const conversation of this.all()) {
        conversation.hydrated = false; conversation.queuePaused = true; conversation.invalidateRequests();
        conversation.resetHistory();
      }
      await this.rpc.restart();
      await this.readAccountAndModels();
      this.connection = 'ready';
      if (this.thread) {
        // Keep local drafts and queues; refresh only the selected thread's backend state.
        this.selected = await this.prepareSession(this.thread.id, recoverEmpty);
      } else this.selected = await this.prepareNew(this.cwd);
      this.sessionsVersion++;
    } catch (error) { this.connection = this.rpc.connected ? 'ready' : 'disconnected'; throw error; }
    finally { this.navigation = ''; this.changed(); }
  }
  async newThread(cwd = this.cwd) {
    this.ensureSelection();
    this.navigation = 'Creating session…'; this.changed();
    try {
      this.selected = await this.prepareNew(cwd);
      this.omp = undefined;
      this.sessionsVersion++;
    } finally { this.navigation = ''; this.changed(); }
  }
  async resume(id: string, recoverEmpty = false, refreshOutline = true) {
    this.ensureSelection();
    const cached = this.find(id);
    if (cached?.hydrated) {
      this.selected = cached;
      this.omp = undefined;
      this.changed(); return;
    }
    this.navigation = 'Opening session…'; this.changed();
    try {
      this.selected = await this.prepareSession(id, recoverEmpty, refreshOutline);
      this.omp = undefined;
    } finally { this.navigation = ''; this.changed(); }
  }
  forkReply(turnId: string) {
    if (this.turns.get(turnId)?.status !== 'completed') return undefined;
    return this.items.findLast(entry => entry.turnId === turnId && entry.done
      && entry.item.type === 'agentMessage' && entry.item.phase !== 'commentary');
  }
  async forkThread(threadId: string, turnId: string) {
    this.ensureSelection();
    if (this.thread?.id !== threadId || !this.sessionReady || !this.forkReply(turnId))
      throw new Error('Choose a completed reply in the current session to fork.');
    const source = this.selected;
    const model = source.modelOverride ?? source.effective?.model;
    const effort = source.effortOverride ?? source.effective?.reasoningEffort;
    this.navigation = 'Forking session…'; this.changed();
    try {
      const result = await this.rpc.request('thread/fork', {
        threadId, lastTurnId: turnId, cwd: source.cwd, excludeTurns: true,
        ...(model ? { model } : {}),
        ...(source.effective?.modelProvider ? { modelProvider: source.effective.modelProvider } : {}),
        ...(effort ? { config: { model_reasoning_effort: effort } } : {}),
      });
      const next = this.conversation(result.thread.id);
      next.adopt(result);
      next.pendingForkTitle = { name: result.thread.name?.trim() || null, turnId };
      next.modelOverride = model; next.effortOverride = effort ?? undefined;
      this.saveConversation(next);
      try { await next.loadHistory(); next.hydrated = true; await this.outlines?.load(result.thread.id); }
      finally {
        // Creation already succeeded. Keep the fork accessible even if reading
        // its history fails; Retry can reopen it without creating another fork.
        this.selected = next; this.sessionsVersion++;
      }
    } finally { this.navigation = ''; this.changed(); }
  }
  private cancelTitle(id: string) {
    this.titleJobs.get(id)?.abort.abort();
    this.titleJobs.delete(id);
  }
  private cancelTitles() { for (const id of this.titleJobs.keys()) this.cancelTitle(id); }
  private async generateTitle(conversation: Conversation, prompt: string, previousName: string | null) {
    const thread = conversation.thread;
    if (!thread || (thread.name?.trim() || null) !== previousName || this.titleJobs.has(thread.id)) return;
    const id = thread.id, job = { abort: new AbortController(), name: undefined as string | undefined };
    this.titleJobs.set(id, job);
    const eligible = () => !job.abort.signal.aborted && !this.isArchived(id)
      && this.connection === 'ready' && (this.find(id)?.thread?.name?.trim() || null) === previousName;
    try {
      const model = conversation.modelOverride ?? conversation.effective?.model;
      const info = conversation.models.find(m => m.model === model || m.id === model);
      const name = await this.titles.generate({ prompt, cwd: conversation.cwd, model,
        modelProvider: conversation.effective?.modelProvider,
        effort: info?.supportedReasoningEfforts.some(e => e.reasoningEffort === 'low') ? 'low' : undefined,
      }, job.abort.signal);
      if (!name || !eligible()) return;
      await this.queueNameWrite(id, async () => {
        if (!eligible()) return;
        // Another client may have named the persisted session while generation ran.
        const stored = await this.rpc.request('thread/read', { threadId: id });
        if (!eligible()) return;
        if ((stored.thread.name?.trim() || null) !== previousName) { this.updateThreadName(id, stored.thread.name); return; }
        job.name = name;
        await this.rpc.request('thread/name/set', { threadId: id, name });
        if (!job.abort.signal.aborted && !this.isArchived(id)) this.updateThreadName(id, name);
      });
    } catch { /* A title is optional. Keep the current name or preview on failure. */ }
    finally { if (this.titleJobs.get(id) === job) this.titleJobs.delete(id); }
  }
  private queueNameWrite(id: string, write: () => Promise<void>) {
    // A manual rename follows any already-written automatic rename, so it wins.
    const next = (this.nameWrites.get(id) ?? Promise.resolve()).catch(() => {}).then(write);
    this.nameWrites.set(id, next);
    void next.finally(() => { if (this.nameWrites.get(id) === next) this.nameWrites.delete(id); }).catch(() => {});
    return next;
  }
  private updateThreadName(id: string, name: string | null) {
    if (this.isArchived(id)) return;
    const conversation = this.conversation(id);
    const job = this.titleJobs.get(id);
    if (name && job?.name === name && !job.abort.signal.aborted) {
      if (this.titleChanges.get(id)?.name !== name) this.titleChanges.set(id, { name, revision: randomUUID() });
    } else if (conversation.thread?.name !== name) {
      conversation.pendingForkTitle = undefined;
      this.cancelTitle(id); this.titleChanges.delete(id);
    }
    conversation.thread!.name = name;
    for (const owner of this.all()) for (const thread of owner.threads) if (thread.id === id) thread.name = name;
    this.saveConversation(conversation);
    this.sessionsVersion++; this.changed();
  }
  async renameThread(id: string, value: string) {
    if (this.connection !== 'ready') throw new Error('Codex is not connected yet.');
    if (this.selecting || this.isArchived(id)) throw new Error('This session is unavailable.');
    const name = value.trim();
    if (!name) throw new Error('Enter a session name.');
    this.cancelTitle(id); this.titleChanges.delete(id);
    await this.queueNameWrite(id, async () => {
      await this.rpc.request('thread/name/set', { threadId: id, name });
      const conversation = this.find(id);
      if (conversation) conversation.pendingForkTitle = undefined;
      this.updateThreadName(id, name);
    });
  }
  async archiveThread(id: string, replacementId?: string) {
    this.ensureSelection();
    if (!this.canArchiveSession(id)) throw new Error('Finish this session\'s task, answers and queue before deleting.');
    this.cancelTitle(id);
    const current = this.selected.thread?.id === id;
    this.navigation = 'Deleting session…'; this.changed();
    try {
      // Open an existing neighbour before archiving the selected conversation.
      // If opening fails, leave the original conversation selected and intact.
      const replacement = current ? replacementId ?? [...this.all()].find(c => c.thread?.id !== id
        && c.cwd === this.cwd && (c.thread?.name?.trim() || c.thread?.preview?.trim() || c.items.length))?.thread?.id : undefined;
      if (replacement && (replacement === id || this.isArchived(replacement))) throw new Error('Choose another session before deleting.');
      const next = current ? await (replacement ? this.prepareSession(replacement) : this.prepareNew(this.selected.cwd)) : undefined;
      await this.rpc.request('thread/archive', { threadId: id });
      this.archived.add(id);
      await this.outlines?.remove(id).catch(() => {});
      this.recovery?.remove(id); this.unread.delete(id); this.results.delete(id);
      this.titleChanges.delete(id);
      this.conversations.delete(id);
      if (next) { next.hydrated = true; this.selected = next; this.remember(next); }
      for (const conversation of this.all()) conversation.threads = conversation.threads.filter(t => t.id !== id);
      this.sessionsVersion++;
    } finally { this.navigation = ''; this.changed(); }
  }
  async listThreads(all = false, more = false) {
    const target = this.selected;
    await target.listThreads(all, more);
    target.threads = target.threads.filter(t => !t.ephemeral && !this.isArchived(t.id)).map(t => {
      const local = this.sessionThread(t.id);
      return local?.name !== undefined ? { ...t, name: local.name } : t;
    });
  }
  loadHistory() { return this.selected.loadHistory(); }
  refreshHistory() { return this.active.refreshHistory(); }
  resolveUnconfirmed(id: string, retry = false) { this.active.resolveUnconfirmed(id, retry); }
  submit(text: string, images: string[] = [], mode?: 'steer' | 'queue', skills?: SkillInput[]) {
    if (this.selecting) return Promise.reject(new Error('Wait for the session to finish opening'));
    if (!this.sessionReady) return Promise.reject(new Error('Reconnect and open this session before sending.'));
    if (this.omp) return this.omp.submit(text, images, mode);
    const selected = this.selected;
    if (skills !== undefined || !skillNames(text).length) return selected.submit(text, images, mode, undefined, skills);
    return this.skills.resolve(text).then(resolved => {
      if (this.active !== selected) throw new Error('Skills workspace changed. Try again.');
      return selected.submit(text, images, mode, undefined, resolved);
    });
  }
  stop() { return this.active.stop(); }
  runQueue() {
    if (!this.sessionReady) return Promise.reject(new Error('Reconnect and open this session before sending.'));
    return this.omp ? this.omp.runLegacyQueue() : this.selected.runQueue();
  }
  removeQueued(id: string) { this.active.removeQueued(id); }
  chooseModel(id: string, target = this.active) {
    if (this.selecting || target !== this.active) throw new Error('The selected session changed. Reopen the model picker.');
    if (this.omp) return this.omp.selectModel(id);
    this.selected.chooseModel(id);
  }
  chooseEffort(effort: string, target = this.active) {
    if (this.selecting || target !== this.active) throw new Error('The selected session changed. Reopen the model picker.');
    if (this.omp) return this.omp.selectThinking(effort);
    this.selected.chooseEffort(effort as ReasoningEffort);
  }
  answer(id: RpcId, result: unknown, expected?: import('./conversation').PendingRequest) { this.active.answer(id, result, expected); }
}
