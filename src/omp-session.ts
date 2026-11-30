import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileLock } from '@oh-my-pi/pi-natives';
import { Conversation, type PendingRequest, type QueuedInput } from './conversation';
import { ompCommandCatalog, parseCommand, type OmpCommand } from './commands';
import type { Turn } from './generated/v2/Turn';
import type { ThreadItem } from './generated/v2/ThreadItem';
import type { UserInput } from './generated/v2/UserInput';
import type { RpcId } from './protocol';
import { findExecutable } from './launch';
import { OmpRpc } from './omp-rpc';
import { isRpcOutcomeUnknown, type CodexRpc } from './rpc';

const extension = fileURLToPath(new URL('../tern-plugin/omp-identity.ts', import.meta.url));
const safeId = /^[a-zA-Z0-9_-]{1,128}$/;

function configDir() {
  const path = process.env.TERN_CONFIG_DIR || (process.platform === 'darwin'
    ? join(homedir(), 'Library/Application Support/Tern')
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'tern'));
  try { return realpathSync(path); }
  catch { return resolve(path); }
}

function ompExecutable() {
  const override = process.env.OMP_BINARY;
  return override ? findExecutable(override) : findExecutable(join(configDir(), 'omp/bin/omp'))
    ?? findExecutable('omp') ?? findExecutable(join(homedir(), '.local/bin/omp'));
}

type SessionRecord = { id: string; cwd: string; file: string; title: string; updatedAt: number };
type Flags = { pinned?: boolean; archived?: boolean };
type Entry = SessionRecord & Flags & { hasPendingInput?: boolean };
export type OmpModel = { id: string; provider: string; name?: string };
export const ompModelId = (model: OmpModel) => `${model.provider}/${model.id}`;
type QueueKind = 'steering' | 'followUp';
export type OmpQueueRow = { id: string; text: string; kind: QueueKind };
type QueueSnapshot = Record<QueueKind, string[]>;
type State = { sessionId: string; sessionFile: string; sessionName?: string; model?: OmpModel; thinkingLevel?: string;
  queuedMessages?: QueueSnapshot; queuedMessageCount?: number };
type PendingInput = { queue: QueuedInput[]; unconfirmed: QueuedInput[]; inflight?: QueuedInput };
type RestoredQueue = Record<QueueKind, { text: string; images?: unknown[] }[]> & { truncated?: boolean; imagesDropped?: boolean };
type PromptResult = { id?: string; agentInvoked?: boolean; status?: string; error?: string | { message?: string }; sessionSettled?: boolean };
type OmpPrompt = { input: QueuedInput; turn?: string; acknowledged?: boolean; result?: PromptResult;
  stopped?: Promise<RestoredQueue | undefined>; copiesAlreadyQueued: number };
const queueKinds: readonly QueueKind[] = ['steering', 'followUp'];
const unsupported = (error: unknown) => error instanceof Error && /^unknown command(?:\b|:)/i.test(error.message);

function queueSnapshot(value: unknown): value is QueueSnapshot {
  const snapshot = value as QueueSnapshot | undefined;
  return !!snapshot && queueKinds.every(kind => Array.isArray(snapshot[kind]) && snapshot[kind].every(text => typeof text === 'string'));
}

async function readPending(path: string): Promise<PendingInput | undefined> {
  let saved: PendingInput;
  try { saved = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const valid = (row: QueuedInput) => typeof row?.id === 'string' && typeof row.text === 'string' && Array.isArray(row.images)
    && row.images.every(image => typeof image === 'string');
  if (!Array.isArray(saved?.queue) || !saved.queue.every(valid) || !Array.isArray(saved.unconfirmed) || !saved.unconfirmed.every(valid)
    || (saved.inflight !== undefined && !valid(saved.inflight))) throw new Error('Could not read saved omp input.');
  return saved;
}

function isOmpModel(value: any): value is OmpModel {
  return typeof value?.id === 'string' && !!value.id && typeof value.provider === 'string' && !!value.provider;
}
type Block = { type: string; text?: string; id?: string; name?: string; arguments?: unknown };
type Message = { role: string; content?: string | Block[]; timestamp?: number; stopReason?: string; errorMessage?: string; toolCallId?: string; isError?: boolean };

async function json<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return;
    throw error;
  }
}

export async function writeOmpJson(path: string, value: object) {
  const staging = path + '.' + randomUUID();
  try {
    await writeFile(staging, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(staging, path);
  } finally { await unlink(staging).catch(() => {}); }
}

const messageText = (content: Message['content']) => typeof content === 'string' ? content
  : (content ?? []).filter(part => part.type === 'text').map(part => part.text ?? '').join('\n');

function savedTitle(title: unknown) {
  if (typeof title !== 'string') return '';
  const name = title.trim();
  return name === 'New omp session' || name === '新建 omp 会话' ? '' : name;
}

export class OmpProject {
  readonly root: string;
  private readonly entries = new Map<string, Entry>();
  private readonly live = new Map<string, OmpConversation>();
  private opening?: Promise<OmpConversation>;
  private writes = Promise.resolve();
  private closed = false;
  private refreshSequence = 0;

  constructor(readonly cwd: string, private readonly codex: CodexRpc, private readonly changed: () => void) {
    const key = createHash('sha256').update(JSON.stringify([cwd, process.env.PI_CODING_AGENT_DIR || '',
      process.env.OMP_PROFILE || ''])).digest('hex');
    this.root = join(configDir(), 'codex-tern', 'omp', key);
  }

  private index(id: string) { return join(this.root, 'index', id + '.json'); }
  private flags(id: string) { return join(this.root, 'flags', id + '.json'); }
  private pending(id: string) { return join(this.root, 'pending', id + '.json'); }
  private lockPath(id: string) { return join(this.root, 'locks', id + '.lock'); }

  private async read(id: string) {
    if (!safeId.test(id)) return;
    const record = await json<SessionRecord>(this.index(id));
    if (!record || record.id !== id || record.cwd !== this.cwd || !await this.validFile(record.file)) return;
    const [flags, hasPendingInput] = await Promise.all([json<Flags>(this.flags(id)),
      readPending(this.pending(id)).then(pending => !!(pending?.queue.length || pending?.unconfirmed.length || pending?.inflight), () => true)]);
    return { ...record, pinned: flags?.pinned === true, archived: flags?.archived === true,
      hasPendingInput };
  }

  private async validFile(file: unknown): Promise<boolean> {
    return typeof file === 'string' && dirname(file) === join(this.root, 'sessions')
      && file.endsWith('.jsonl') && await lstat(file).then(info => info.isFile(), () => false)
      && await realpath(file).then(path => path === file, () => false);
  }

  async refresh() {
    const sequence = ++this.refreshSequence;
    const names = await readdir(join(this.root, 'index')).catch(error => {
      if (error.code === 'ENOENT') return [] as string[];
      throw error;
    });
    const records = await Promise.all(names.filter(name => name.endsWith('.json')).map(name => this.read(name.slice(0, -5))));
    if (sequence !== this.refreshSequence) return;
    this.entries.clear();
    for (const record of records) if (record) this.entries.set(record.id, record);
    this.changed();
  }

  rows() {
    return [...this.entries.values()].map(entry => {
      const live = this.live.get(entry.id);
      return { id: entry.id, source: 'omp' as const, title: entry.title || 'New omp session',
        activityAt: Math.max(entry.updatedAt || 0, live?.activityAt ?? 0),
        pinned: entry.pinned === true, archived: entry.archived === true, running: !!live?.activeTurn,
        waiting: !!live?.requests.length, canArchive: this.canArchive(entry.id) };
    });
  }

  find(id: string) { return this.live.get(id); }
  get hasWork() { return [...this.live.values()].some(session => session.busy || session.requests.length || session.hasPendingInput); }
  canArchive(id: string) {
    const entry = this.entries.get(id), live = this.live.get(id);
    return !!entry && !entry.archived && (live ? !live.busy && !live.requests.length && !live.hasPendingInput : !entry.hasPendingInput);
  }

  setFlags(id: string, change: Flags | 'toggle-pin') {
    if (this.closed) return Promise.reject(new Error('The omp project is closing.'));
    return this.enqueueWrite(() => this.saveFlags(id, change));
  }

  private enqueueWrite(work: () => Promise<void>) {
    const write = this.writes.then(work);
    this.writes = write.catch(() => {});
    return write;
  }

  private async saveFlags(id: string, change: Flags | 'toggle-pin') {
    if (!safeId.test(id)) throw new Error('Invalid omp session ID.');
    await Promise.all(['locks', 'flags'].map(dir => mkdir(join(this.root, dir), { recursive: true, mode: 0o700 })));
    const live = this.live.get(id);
    const lock = live?.connection === 'ready' ? undefined : FileLock.tryAcquire(this.lockPath(id));
    try {
      if (lock && !lock.acquired) throw new Error('This omp session is open in another client.');
      const entry = await this.read(id);
      if (!entry) throw new Error('This omp session is unavailable in the current project.');
      if (change !== 'toggle-pin' && change.archived && !this.canArchive(id)) throw new Error('Finish the task and pending input before archiving this omp session.');
      if (change !== 'toggle-pin' && change.archived && !live && entry.hasPendingInput)
        throw new Error('Finish the task and pending input before archiving this omp session.');
      if (entry.archived && (change === 'toggle-pin' || change.archived !== false)) throw new Error('Restore this omp session before changing it.');
      const flags = { pinned: entry.pinned === true, archived: entry.archived === true,
        ...(change === 'toggle-pin' ? { pinned: entry.pinned !== true } : change) };
      await writeOmpJson(this.flags(id), flags);
      this.refreshSequence++;
      this.entries.set(id, { ...entry, ...flags });
      this.changed();
    } finally { lock?.release(); }
  }

  async open(id?: string) {
    if (this.closed || this.opening) throw new Error('Wait for the current omp operation to finish.');
    const work = this.openSession(id);
    this.opening = work;
    try { return await work; } finally { this.opening = undefined; }
  }

  private async openSession(id?: string) {
    let record = id === undefined ? undefined : await this.read(id);
    if (id !== undefined && (!record || record.archived)) throw new Error('This omp session is unavailable in the current project.');
    const previous = id === undefined ? undefined : this.live.get(id);
    if (previous?.connection === 'ready') return previous;
    await previous?.close();
    if (previous) await this.writes;
    const executable = ompExecutable();
    if (!executable) throw new Error('omp was not found. Install it in Tern’s Agents settings or put omp on PATH.');
    await Promise.all(['sessions', 'index', 'locks', 'pending'].map(dir => mkdir(join(this.root, dir), { recursive: true, mode: 0o700 })));
    let lock = id ? FileLock.tryAcquire(this.lockPath(id)) : undefined;
    let rpc: OmpRpc | undefined;
    try {
      if (lock && !lock.acquired) throw new Error('This omp session is open in another client.');
      if (record) {
        record = await this.read(record.id);
        if (!record || record.archived) throw new Error('Restore this omp session before opening it.');
      }
      rpc = new OmpRpc(executable, ['--mode', 'rpc', '--no-pty', '--no-title', '--allow-home', '--cwd', this.cwd,
        '--approval-mode', 'always-ask', '--extension', extension, '--session-dir', join(this.root, 'sessions'),
        ...(record ? ['--resume', record.file] : [])], this.cwd);
      const session = new OmpConversation(this.codex, this.cwd, rpc);
      await rpc.start();
      const state: State = await rpc.request('get_state');
      if (typeof state?.sessionId !== 'string' || !safeId.test(state.sessionId) || (record && (record.id !== state.sessionId || record.file !== state.sessionFile))
        || !await this.validFile(state.sessionFile)) throw new Error('omp did not open a persisted session with the expected ID.');
      const file = await open(state.sessionFile, 'r');
      try {
        const buffer = Buffer.alloc(16384);
        const { bytesRead } = await file.read(buffer);
        let header;
        for (const line of buffer.toString('utf8', 0, bytesRead).split('\n', 3).slice(0, 2)) {
          if (!line) continue;
          const entry = JSON.parse(line);
          if (entry.type === 'session') { header = entry; break; }
        }
        if (!header || header.id !== state.sessionId || await realpath(header.cwd) !== this.cwd)
          throw new Error('omp opened a session belonging to a different project or ID.');
      } finally { await file.close(); }
      lock ??= FileLock.tryAcquire(this.lockPath(state.sessionId));
      if (!lock.acquired) throw new Error('This omp session is open in another client.');
      this.refreshSequence++;
      const nativeTitle = typeof state.sessionName === 'string' ? state.sessionName.trim() : '';
      const knownTitle = nativeTitle || savedTitle(record?.title);
      const update = () => this.enqueueWrite(async () => {
        const current = this.entries.get(state.sessionId);
        const entry: SessionRecord = { id: state.sessionId, cwd: this.cwd, file: state.sessionFile,
          title: knownTitle || session.firstPrompt,
          updatedAt: Math.max(session.activityAt, current?.updatedAt ?? record?.updatedAt ?? 0) || Math.floor(Date.now() / 1000) };
        await writeOmpJson(this.index(entry.id), entry);
        this.refreshSequence++;
        this.entries.set(entry.id, { ...record, ...this.entries.get(entry.id), ...entry });
        this.changed();
      });
      await session.hydrate(state);
      const pendingPath = this.pending(state.sessionId);
      session.attachPending(previous?.pendingInput ?? await readPending(pendingPath),
        saved => this.enqueueWrite(() => writeOmpJson(pendingPath, saved)));
      await update();
      session.on('change', this.changed);
      const persist = () => { void update().catch(error => session.notice(error.message, true)); };
      if (!knownTitle) session.on('first-prompt', persist);
      session.on('settled', persist);
      const acquired = lock;
      session.once('closed', () => { void this.writes.then(() => acquired.release()); });
      this.live.set(state.sessionId, session);
      return session;
    } catch (error) {
      await rpc?.close();
      lock?.release();
      throw error;
    }
  }

  async close() {
    this.closed = true;
    await this.opening?.catch(() => {});
    await this.writes;
    await Promise.all([...this.live.values()].map(session => session.close()));
    await this.writes;
  }
}

// Reuses the transcript/composer state shape. The native ID and RPC are kept
// separately from Codex threads, recovery ownership and sandbox settings.
export class OmpConversation extends Conversation {
  id = '';
  activityAt = 0;
  private modelName = '';
  thinking = '';
  commands: readonly OmpCommand[] = [];
  private message?: { id: string; turnId: string };
  private closing?: Promise<void>;
  private promptTitle = '';
  private persistPending?: (saved: PendingInput) => Promise<void>;
  private ompQueueRevision = 0;
  private queueEvents = false;
  private queueRemoval = true;
  private restoreOnStop = true;
  private nativeStarted = false;
  private admitting?: OmpPrompt;
  private readonly prompts = new Map<string, OmpPrompt>();
  queuedMessages: OmpQueueRow[] = [];
  queuedMessageCount = 0;
  queueTextAvailable = false;
  nativeQueueError = '';

  constructor(codex: CodexRpc, cwd: string, private readonly native: OmpRpc) {
    super(codex, cwd);
    this.account = 'omp';
    native.on('event', event => this.onEvent(event));
    native.on('disconnected', error => {
      this.connection = 'disconnected';
      this.prompts.clear();
      this.keepUnconfirmedQueue(this.queuedMessages);
      this.queuedMessages = [];
      this.queuedMessageCount = 0;
      this.finish('failed'); this.requests = [];
      if (!this.closing) this.notice(`omp disconnected: ${error.message}`, true);
      void this.close().catch(error => this.notice(error.message, true));
    });
  }

  override get model() { return this.modelName || 'omp'; }
  get firstPrompt() { return this.promptTitle; }
  get canRemoveNativeQueued() { return this.queueRemoval; }
  get hasPendingInput() { return !!(this.queue.length || this.unconfirmed.length || this.queuedMessageCount || this.queuedMessages.length); }
  get pendingInput(): PendingInput {
    return structuredClone({ queue: this.queue, unconfirmed: this.unconfirmed, inflight: this.inflight });
  }

  attachPending(saved: PendingInput | undefined, persist: (saved: PendingInput) => Promise<void>) {
    this.persistPending = persist;
    if (!saved) return;
    this.queue = saved.queue.filter(input => input.id !== saved.inflight?.id);
    this.unconfirmed = saved.inflight ? [...saved.unconfirmed, saved.inflight] : saved.unconfirmed;
    this.queuePaused = !!this.queue.length;
  }

  private savePending() { return this.persistPending?.(this.pendingInput) ?? Promise.resolve(); }
  private savePendingInBackground() { void this.savePending().catch(error => this.notice(error.message, true)); }

  private rememberFirstPrompt(message: Message) {
    if (this.promptTitle || message.role !== 'user') return;
    this.promptTitle = messageText(message.content).replace(/\s+/g, ' ').trim().slice(0, 240);
    if (this.promptTitle) this.emit('first-prompt');
  }

  async hydrate(state: State) {
    this.id = state.sessionId;
    this.applyModelState(state);
    this.applyQueueState(state);
    await this.refreshHistory();
    this.connection = 'ready';
    this.hydrated = true;
    void this.refreshCommands().catch(() => { /* The skills picker can retry command discovery. */ });
  }

  private applyModelState(state: State) {
    this.modelName = isOmpModel(state.model) ? ompModelId(state.model) : '';
    this.thinking = state.thinkingLevel ?? '';
  }

  private applyQueueState(state: State) {
    if (queueSnapshot(state.queuedMessages)) this.applyQueueSnapshot(state.queuedMessages);
    else if (!this.queueTextAvailable && Number.isSafeInteger(state.queuedMessageCount))
      this.queuedMessageCount = Math.max(0, state.queuedMessageCount!);
  }

  private applyQueueSnapshot(snapshot: QueueSnapshot) {
    this.queueTextAvailable = true;
    this.queuedMessages = queueKinds.flatMap(kind => {
      const previous = new Map<string, OmpQueueRow[]>();
      const remaining = new Map<string, number>();
      for (const text of snapshot[kind]) remaining.set(text, (remaining.get(text) ?? 0) + 1);
      for (const row of this.queuedMessages) if (row.kind === kind) {
        const matches = previous.get(row.text);
        if (matches) matches.push(row);
        else previous.set(row.text, [row]);
      }
      // Delivery and deletion consume the first match. Its stale click must
      // never address the next copy of identical text.
      for (const [text, matches] of previous) matches.splice(0, Math.max(0, matches.length - (remaining.get(text) ?? 0)));
      return snapshot[kind].map(text => previous.get(text)?.shift() ?? { id: randomUUID(), text, kind });
    });
    this.queuedMessageCount = this.queuedMessages.length;
  }

  async refreshNativeQueue() {
    if (this.connection !== 'ready' || this.closing) return;
    const revision = ++this.ompQueueRevision;
    try {
      const state: State = await this.native.request('get_state');
      if (state?.sessionId !== this.id) throw new Error('omp did not confirm the current session.');
      if (revision !== this.ompQueueRevision) return;
      this.applyQueueState(state);
      this.nativeQueueError = '';
    } catch {
      if (revision === this.ompQueueRevision && this.connection === 'ready')
        this.nativeQueueError = 'Could not read the omp queue.';
    } finally { this.changed(); }
  }

  private refreshQueueWithoutEvents() {
    if (!this.queueEvents) void this.refreshNativeQueue();
  }

  async refreshCommands() {
    const previous = this.commands;
    const data = await this.native.request('get_available_commands');
    if (this.commands === previous) {
      this.commands = ompCommandCatalog(data?.commands);
      this.changed();
    }
  }

  async availableModels(): Promise<OmpModel[]> {
    const data = await this.native.request('get_available_models');
    if (!Array.isArray(data?.models)) throw new Error('omp did not return its model catalog.');
    return data.models.filter(isOmpModel);
  }

  async availableThinking(): Promise<string[]> {
    const data = await this.native.request('get_available_thinking_levels');
    if (!Array.isArray(data?.levels) || !data.levels.every((level: unknown) => typeof level === 'string'))
      throw new Error('omp did not return its reasoning levels.');
    return data.levels;
  }

  async selectModel(id: string) {
    const separator = id.indexOf('/');
    if (separator <= 0 || separator === id.length - 1 || /\s/.test(id)) throw new Error('Usage: /model [provider/model]');
    await this.updateModel(async () => {
      const model = await this.native.request('set_model', { provider: id.slice(0, separator), modelId: id.slice(separator + 1) });
      if (!isOmpModel(model)) throw new Error('omp did not confirm the selected model.');
      this.modelName = ompModelId(model);
      // A model switch can clamp the previous effort. Read the live level.
      this.thinking = '';
    });
  }

  async selectThinking(level: string) {
    await this.updateModel(async () => {
      if (!(await this.availableThinking()).includes(level)) throw new Error('Choose a reasoning level available for the current model.');
      await this.native.request('set_thinking_level', { level });
    });
  }

  private async updateModel(update: () => Promise<void>) {
    if (this.connection !== 'ready' || this.closing) throw new Error('Reconnect and open this session before changing the model.');
    if (this.busy || this.requests.length || this.unconfirmed.length) throw new Error('Model and effort can be changed after the current turn');
    this.operation = 'Updating model…';
    this.changed();
    try {
      await this.readModelState();
      await update();
      try { await this.readModelState(); }
      catch (error) { this.notice((error as Error).message, true); }
    } finally { this.operation = ''; this.changed(); }
  }

  private async readModelState() {
    const state: State = await this.native.request('get_state');
    if (state?.sessionId !== this.id) throw new Error('omp did not confirm the current session.');
    this.applyModelState(state);
  }

  override async refreshHistory() {
    if (this.connection === 'ready' && this.busy) throw new Error('Wait for the current operation to finish');
    const result = await this.native.request('get_messages') as { messages: Message[] };
    if (this.connection === 'ready' && this.busy) throw new Error('Wait for the current operation to finish');
    if (!Array.isArray(result?.messages)) throw new Error('omp did not return its message history.');
    this.resetHistory();
    let turn: Turn | undefined;
    for (const message of result.messages) {
      this.rememberFirstPrompt(message);
      if (!turn || message.role === 'user') {
        turn = this.makeTurn(message.timestamp);
        this.turns.set(turn.id, turn);
      }
      this.showMessage(message, randomUUID(), turn.id, true);
      if (message.role === 'assistant') {
        if (message.stopReason === 'aborted') turn.status = 'interrupted';
        else if (message.stopReason === 'error') turn.status = 'failed';
      }
    }
    for (const value of this.turns.values()) {
      if (value.status === 'inProgress') value.status = 'completed';
      this.endedTurns.add(value.id);
    }
    this.changed();
  }

  private makeTurn(timestamp?: number): Turn {
    return { id: randomUUID(), rootTurnId: null, items: [], itemsView: 'full', startedAt: Math.floor((timestamp ?? Date.now()) / 1000),
      completedAt: null, durationMs: null, status: 'inProgress', error: null };
  }

  private begin() {
    if (this.activeTurn) return this.activeTurn;
    const turn = this.makeTurn();
    this.turns.set(turn.id, turn);
    this.activeTurn = turn.id;
    this.nativeStarted = false;
    this.activityAt = Math.floor(Date.now() / 1000);
    this.changed();
    return turn.id;
  }

  private finish(status: Turn['status']) {
    const turn = this.activeTurn ? this.turns.get(this.activeTurn) : undefined;
    if (!turn) return;
    turn.status = status;
    turn.completedAt = Date.now() / 1000;
    turn.durationMs = Math.max(0, (turn.completedAt - turn.startedAt!) * 1000);
    for (const item of this.items) if (item.turnId === turn.id) {
      item.done = true;
      if (item.item.type === 'commandExecution' && item.item.status === 'inProgress') item.item.status = 'declined';
    }
    this.endedTurns.add(turn.id);
    this.activeTurn = null; this.message = undefined; this.requests = [];
    this.nativeStarted = false;
    this.changed();
    this.emit('settled');
  }

  private put(turnId: string, item: ThreadItem, done: boolean) {
    const id = `${turnId}:${item.id}`;
    const current = this.items.find(entry => entry.id === id);
    if (current) Object.assign(current, { item, done });
    else this.items.push({ id, turnId, item, done });
  }

  private tool(turnId: string, id: string, name: string, args: unknown, status: 'inProgress' | 'completed' | 'failed', output: string) {
    const previous = this.items.find(entry => entry.id === `${turnId}:${id}`)?.item;
    this.put(turnId, { type: 'commandExecution', id, command: previous?.type === 'commandExecution' ? previous.command
      : [name, args === undefined ? '' : JSON.stringify(args)].filter(Boolean).join(' '), cwd: this.cwd,
      pluginId: null, scriptPath: null, processId: null, source: 'agent', status, commandActions: [],
      aggregatedOutput: output || null, exitCode: null, durationMs: null }, status !== 'inProgress');
  }

  private showMessage(message: Message, id: string, turnId: string, done: boolean) {
    if (message.role === 'user') {
      const text = messageText(message.content);
      const content: UserInput[] = text ? [{ type: 'text', text, text_elements: [] }] : [];
      if (content.length) this.put(turnId, { type: 'userMessage', id, clientId: null, content }, done);
    }
    if (message.role === 'assistant') {
      const blocks = Array.isArray(message.content) ? message.content : [];
      const text = messageText(message.content);
      if (text) this.put(turnId, { type: 'agentMessage', id, text, phase: null, memoryCitation: null, delivery: null, questions: null }, done);
      if (done) for (const block of blocks) if (block.type === 'toolCall' && block.id && block.name)
        this.tool(turnId, block.id, block.name, block.arguments, 'inProgress', '');
    }
    if (message.role === 'toolResult' && message.toolCallId) {
      this.tool(turnId, message.toolCallId, 'omp tool', undefined, message.isError ? 'failed' : 'completed', messageText(message.content));
    }
  }

  private onEvent(event: any) {
    if (event.type === 'queue_update' && queueSnapshot(event)) {
      this.queueEvents = true;
      this.ompQueueRevision++;
      this.applyQueueSnapshot(event);
      this.nativeQueueError = '';
      this.changed();
      return;
    }
    if (event.type === 'available_commands_update' && Array.isArray(event.commands)) {
      this.commands = ompCommandCatalog(event.commands); this.changed(); return;
    }
    if (event.type === 'thinking_level_changed' && typeof event.thinkingLevel === 'string') {
      this.thinking = event.thinkingLevel; this.changed(); return;
    }
    if (event.type === 'command_output' && typeof event.text === 'string') { this.notice(event.text); return; }
    if (event.type === 'extension_error') { this.notice(event.error || event.message || 'omp extension error.', true); return; }
    if (event.type === 'extension_ui_request') { this.dialog(event); return; }
    if (event.type === 'agent_start') { this.begin(); this.nativeStarted = true; return; }
    if (event.type === 'prompt_result') { this.promptResult(event); return; }
    if (event.type === 'session_settled') {
      if (this.nativeStarted) this.settle();
      this.refreshQueueWithoutEvents();
      return;
    }
    if (!this.activeTurn) return;
    const turn = this.activeTurn;
    switch (event.type) {
      case 'message_start':
      case 'message_update':
      case 'message_end': {
        if (!event.message) return;
        if (event.type === 'message_start' || !this.message) this.message = { id: randomUUID(), turnId: turn };
        const done = event.type === 'message_end';
        this.showMessage(event.message, this.message.id, this.message.turnId, done);
        if (done) this.rememberFirstPrompt(event.message);
        if (done) this.message = undefined;
        if (event.message.stopReason === 'error') {
          this.turns.get(turn)!.status = 'failed';
          if (done) this.notice(event.message.errorMessage || 'omp model execution failed.', true);
        }
        if (event.message.stopReason === 'aborted') this.turns.get(turn)!.status = 'interrupted';
        break;
      }
      case 'tool_execution_start':
      case 'tool_execution_update':
      case 'tool_execution_end':
        this.tool(turn, event.toolCallId, event.toolName, event.args,
          event.type === 'tool_execution_end' ? event.isError ? 'failed' : 'completed' : 'inProgress',
          messageText((event.result ?? event.partialResult)?.content));
        break;
      case 'turn_end':
        if (this.queuedMessageCount) this.refreshQueueWithoutEvents();
        return;
      default: return;
    }
    this.changed();
  }

  private promptResult(event: PromptResult) {
    const prompt = typeof event.id === 'string' ? this.prompts.get(event.id) : undefined;
    if (prompt && !prompt.acknowledged) { prompt.result = event; return; }
    if (event.id) this.prompts.delete(event.id);
    const failed = event.status === 'error' || event.status === 'failed' || !!event.error;
    if (failed) {
      const message = typeof event.error === 'string' ? event.error : event.error?.message;
      this.notice(message || 'omp could not complete the prompt.', true);
      if (prompt && event.agentInvoked === false) this.keepUnconfirmed(prompt.input);
    }
    if (prompt?.stopped && event.status === 'aborted') {
      // Stop can cancel input preprocessing before admission. Only a returned
      // native entry beyond the existing copies can account for this send.
      void prompt.stopped.then(restored => {
        const returned = restored ? queueKinds.flatMap(kind => restored[kind]) : [];
        if (returned.filter(entry => entry.text === prompt.input.text).length <= prompt.copiesAlreadyQueued)
          this.keepUnconfirmed(prompt.input);
      });
    }
    if (prompt?.turn && this.activeTurn === prompt.turn && !this.nativeStarted) {
      if (failed) this.finish('failed');
      else if (event.status === 'aborted') this.finish('interrupted');
      else if (event.agentInvoked === false) this.settle();
    } else if (event.sessionSettled && this.nativeStarted && (prompt?.turn === this.activeTurn || !prompt?.turn)) {
      this.settle();
    }
  }

  private keepUnconfirmed(input: QueuedInput) {
    if (this.unconfirmed.some(row => row.id === input.id)) return;
    this.unconfirmed.push({ ...input, nativeDelivery: true });
    this.savePendingInBackground();
    this.changed();
  }

  private keepUnconfirmedQueue(rows: readonly OmpQueueRow[]) {
    const unknown = rows.filter(row => !this.unconfirmed.some(input => input.id === row.id));
    if (!unknown.length) return;
    this.unconfirmed.push(...unknown.map(({ id, text }) => ({ id, text, images: [], nativeDelivery: true })));
    this.savePendingInBackground();
  }

  private settle() {
    const status = this.turns.get(this.activeTurn ?? '')?.status;
    this.finish(status && status !== 'inProgress' ? status : 'completed');
  }

  private dialog(event: any) {
    if (event.method === 'notify') { this.notice(String(event.message ?? ''), event.notifyType === 'error'); return; }
    if (['setStatus', 'setWidget', 'setTitle', 'set_editor_text', 'setWorkingMessage', 'setWorkingIndicator'].includes(event.method)) return;
    if (event.method === 'cancel') {
      const target = typeof event.targetId === 'string' ? event.targetId : event.id;
      this.requests = this.requests.filter(request => request.id !== target);
    } else {
      if (typeof event.id !== 'string') return;
      if (!this.requests.some(request => request.id === event.id))
        this.requests.push({ id: event.id, method: 'omp/interaction', params: event, answers: {} });
    }
    this.changed();
  }

  override answer(id: RpcId, result: unknown, expected?: PendingRequest) {
    const request = this.requests.find(request => request.id === id);
    if (!request || (expected && expected !== request) || typeof id !== 'string') return;
    this.native.reply(id, result as object);
    this.requests = this.requests.filter(item => item !== request); this.changed();
  }

  override async submit(text: string, images: string[] = [], mode?: 'steer' | 'queue', queuedId?: string) {
    if (!text.trim() && !images.length) return;
    if (images.length) throw new Error('Use text or paste a file path in omp.');
    if (this.connection !== 'ready' || this.closing) throw new Error('Reconnect and open this session before sending.');
    if (this.operation || this.requests.length || this.unconfirmed.length || (this.activeTurn && !mode))
      throw new Error('Wait for the current operation to finish');
    const running = !!this.activeTurn;
    const command = parseCommand(text, images, false, this.commands);
    if (running && command.kind === 'omp' && command.source === 'extension')
      throw new Error('Run this omp extension command after the current turn finishes.');
    const message = command.kind === 'omp' ? command.text : text;
    const operation = running ? mode === 'queue' ? 'Queuing…' : 'Steering…' : 'Sending…';
    this.operation = operation;
    const input = { id: queuedId ?? randomUUID(), text, images };
    const prompt: OmpPrompt = { input,
      copiesAlreadyQueued: this.queuedMessages.filter(row => row.text === message).length };
    const requestId = randomUUID();
    this.admitting = prompt;
    this.prompts.set(requestId, prompt);
    this.changed();
    try {
      if (queuedId) { this.inflight = input; await this.savePending(); }
      if (!running) prompt.turn = this.begin();
      const receipt = await this.native.request('prompt', {
        message, ...(running ? { streamingBehavior: mode === 'queue' ? 'followUp' : 'steer' } : {}),
      }, true, requestId);
      prompt.acknowledged = true;
      if (receipt?.agentInvoked === false) {
        this.prompts.delete(requestId);
        if (prompt.turn === this.activeTurn && !this.nativeStarted) this.settle();
      }
      if (prompt.result) this.promptResult(prompt.result);
      if (queuedId) this.queue = this.queue.filter(row => row.id !== queuedId);
      if (running) this.refreshQueueWithoutEvents();

    } catch (error) {
      this.prompts.delete(requestId);
      if (isRpcOutcomeUnknown(error)) {
        if (queuedId) this.queue = this.queue.filter(row => row.id !== queuedId);
        this.keepUnconfirmed(input);
      }
      if (prompt.turn === this.activeTurn && !this.nativeStarted) this.finish('failed');
      throw error;
    } finally {
      if (this.admitting === prompt) this.admitting = undefined;
      if (queuedId) { this.inflight = undefined; this.savePendingInBackground(); }
      if (this.operation === operation) this.operation = '';
      this.queuePaused = !!this.queue.length;
      this.changed();
    }
  }

  async changeNativeQueue(id: string, action: 'start' | 'delete') {
    if (action !== 'delete' || !this.queueRemoval) return;
    if (this.operation || this.connection !== 'ready' || this.closing) return;
    const row = this.queuedMessages.find(item => item.id === id);
    if (!row || this.queuedMessages.find(item => item.kind === row.kind && item.text === row.text) !== row) return;
    this.operation = 'Updating omp queue…';
    this.changed();
    try {
      const result = await this.native.request('remove_queued_message', { message: row.text, queue: row.kind });
      if (result?.removed !== true) this.notice('omp no longer has a removable copy of this queued message.');
      await this.refreshNativeQueue();
      if (result?.removed === true && this.queuedMessages.includes(row)) row.id = randomUUID();
    } catch (error) {
      if (!unsupported(error)) throw error;
      this.queueRemoval = false;
      this.notice('This omp version does not support removing individual queued messages.');
    } finally {
      if (this.operation === 'Updating omp queue…') this.operation = '';
      this.changed();
    }
  }

  async runLegacyQueue() {
    if (this.busy || this.queuedMessageCount || this.unconfirmed.length) return;
    const row = this.queue[0];
    if (row) await this.submit(row.text, row.images, undefined, row.id);
  }

  override removeQueued(id: string) {
    if (this.inflight?.id === id) return;
    this.queue = this.queue.filter(row => row.id !== id);
    this.queuePaused = !!this.queue.length;
    this.savePendingInBackground();
    this.changed();
  }

  override resolveUnconfirmed(id: string, retry = false) {
    super.resolveUnconfirmed(id, retry);
    this.savePendingInBackground();
  }

  private async abortOrRestore(): Promise<RestoredQueue | undefined> {
    if (this.restoreOnStop) {
      try {
        const result: RestoredQueue = await this.native.request('abort_and_restore_queue');
        if (!result || !queueKinds.every(kind => Array.isArray(result[kind])
          && result[kind].every(entry => typeof entry?.text === 'string'))) throw new Error('omp did not confirm which queued messages were recovered.');
        return result;
      } catch (error) {
        if (!unsupported(error)) throw error;
        this.restoreOnStop = false;
      }
    }
    await this.native.request('abort');
  }

  override async stop() {
    const turn = this.activeTurn;
    if (!turn || this.operation === 'Stopping…' || this.connection !== 'ready') return;
    const admitting = this.admitting, previousOperation = this.operation;
    const pending = this.queuedMessages;
    const running = this.turns.get(turn);
    const previousStatus = running?.status;
    if (running) running.status = 'interrupted';
    this.operation = 'Stopping…';
    this.changed();
    const result = this.abortOrRestore();
    if (admitting) admitting.stopped = result.catch(() => undefined);
    try {
      const restored = await result;
      if (restored) {
        const entries = queueKinds.flatMap(kind => restored[kind]);
        if (entries.length) {
          this.queue.push(...entries.map(({ text }) => ({ id: randomUUID(), text, images: [] })));
          this.queuePaused = true;
          await this.savePending();
        }
        if (restored.truncated || restored.imagesDropped || entries.some(entry => entry.images?.length))
          this.notice('omp could not return all queued content as text.', true);
      }
      await this.refreshNativeQueue();
    } catch (error) {
      if (this.connection !== 'ready') this.keepUnconfirmedQueue(pending);
      else if (this.activeTurn === turn && running?.status === 'interrupted' && previousStatus) running.status = previousStatus;
      throw error;
    } finally {
      this.operation = admitting && this.admitting === admitting ? previousOperation : '';
      this.changed();
    }
  }

  close() {
    return this.closing ??= this.native.close().then(() => { this.emit('closed'); });
  }
}
