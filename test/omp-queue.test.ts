import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { OmpConversation } from '../src/omp-session';
import type { OmpRpc } from '../src/omp-rpc';
import { RpcOutcomeUnknown, type CodexRpc } from '../src/rpc';

type Call = { type: string; fields: object; id?: string };
const empty = { steering: [], followUp: [] };
const state = { sessionId: 'omp-session', sessionFile: '/tmp/omp-session.jsonl' };

function deferred() {
  let resolve!: (value: unknown) => void, reject!: (reason: Error) => void;
  const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

class Native extends EventEmitter {
  readonly calls: Call[] = [];
  respond = async (call: Call): Promise<unknown> => {
    if (call.type === 'get_messages') return { messages: [] };
    if (call.type === 'get_available_commands') return { commands: [] };
    if (call.type === 'get_state') return { ...state, queuedMessages: empty };
  };
  request(type: string, fields = {}, _write = false, id?: string) {
    const call = { type, fields, id };
    this.calls.push(call);
    return this.respond(call);
  }
  event(type: string, fields = {}) { this.emit('event', { type, ...fields }); }
}

async function setup(queuedMessages = true) {
  const native = new Native();
  const session = new OmpConversation({} as CodexRpc, '/tmp', native as unknown as OmpRpc);
  await session.hydrate(queuedMessages ? { ...state, queuedMessages: empty } : { ...state, queuedMessageCount: 0 });
  const respond = native.respond;
  return { native, session, respond };
}

test('omp uses native prompt behavior and a late receipt cannot resurrect a drained queue or resend the draft', async () => {
  const { native, session, respond } = await setup();
  const ack = deferred();
  native.respond = call => call.type === 'prompt' ? ack.promise : respond(call);
  native.event('agent_start');
  const active = session.activeTurn;
  const sending = session.submit('identical', [], 'queue');
  const prompt = native.calls.at(-1)!;
  assert.deepEqual(prompt.fields, { message: 'identical', streamingBehavior: 'followUp' });
  await assert.rejects(session.submit('identical', [], 'queue'), /current operation/);
  assert.equal(session.activeTurn, active);
  native.event('queue_update', { ...empty, followUp: ['identical'] });
  assert.equal(session.queuedMessages[0]?.text, 'identical');
  native.event('queue_update', empty);
  native.event('prompt_result', { id: prompt.id, agentInvoked: true, status: 'completed', sessionSettled: true });
  native.event('session_settled');
  ack.resolve(undefined);
  await sending;
  assert.equal(session.activeTurn, null);
  assert.deepEqual(session.queuedMessages, []);
  assert.equal(native.calls.filter(call => call.type === 'prompt').length, 1);
});

test('a stale removal click cannot remove a second copy of identical omp text', async () => {
  const { native, session, respond } = await setup();
  const staleRead = deferred();
  const removed = deferred();
  native.respond = call => call.type === 'get_state' ? staleRead.promise
    : call.type === 'remove_queued_message' ? removed.promise : respond(call);
  native.event('queue_update', { steering: ['same'], followUp: ['same', 'same'] });
  const [steer, first, second] = session.queuedMessages;
  const deleting = session.changeNativeQueue(first!.id, 'delete');
  await session.changeNativeQueue(first!.id, 'delete');
  assert.deepEqual(native.calls.at(-1)?.fields, { message: 'same', queue: 'followUp' });
  removed.resolve({ removed: true });
  await Promise.resolve();
  native.event('queue_update', { steering: ['same'], followUp: ['same'] });
  staleRead.resolve({ ...state, queuedMessages: { steering: ['same'], followUp: ['same', 'same'] } });
  await deleting;
  assert.deepEqual(session.queuedMessages, [steer, second]);
  await session.changeNativeQueue(first!.id, 'delete');
  assert.equal(native.calls.filter(call => call.type === 'remove_queued_message').length, 1);
});

test('omp keeps original text when delivery is uncertain and does not settle an unrelated turn', async () => {
  const { native, session, respond } = await setup();
  session.commands = [{ source: 'skill', name: 'skill:fixture' }, { source: 'extension', name: 'extension' }];
  native.event('agent_start');
  const active = session.activeTurn;
  await assert.rejects(session.submit('/extension  keep this', [], 'queue'), /after the current turn/);
  const ack = deferred();
  native.respond = call => call.type === 'prompt' ? ack.promise : respond(call);
  const original = ' /skill:fixture\tkeep exact text\nnext';
  const sending = session.submit(original, [], 'steer');
  const prompt = native.calls.at(-1)!;
  assert.deepEqual(prompt.fields, { message: '/skill:fixture keep exact text\nnext', streamingBehavior: 'steer' });
  native.event('extension_ui_request', { id: 'approval', method: 'confirm' });
  ack.reject(new RpcOutcomeUnknown('omp/prompt', prompt.id!, 'missing receipt'));
  await assert.rejects(sending, /missing receipt/);
  assert.equal(session.activeTurn, active);
  assert.equal(session.requests[0]?.id, 'approval');
  assert.equal(session.unconfirmed[0]?.text, original);
  await assert.rejects(session.refreshHistory(), /current operation/);
  await assert.rejects(session.submit(original, [], 'steer'), /current operation/);
  assert.equal(native.calls.filter(call => call.type === 'prompt').length, 1);
});

test('omp Stop saves duplicate returned inputs and crash recovery never replays an uncertain Run next', async () => {
  const { native, session, respond } = await setup();
  let saved: typeof session.pendingInput | undefined;
  session.attachPending(undefined, async pending => { saved = pending; });
  native.event('agent_start');
  native.event('queue_update', { ...empty, followUp: ['same', 'same'] });
  native.respond = async call => {
    if (call.type === 'abort_and_restore_queue') {
      native.event('queue_update', empty);
      native.event('session_settled');
      return { ...empty, followUp: [{ text: 'same' }, { text: 'same' }] };
    }
    return respond(call);
  };
  await session.stop();
  assert.equal(session.activeTurn, null);
  assert.deepEqual(session.queuedMessages, []);
  assert.deepEqual(saved?.queue.map(input => input.text), ['same', 'same']);
  assert.equal(native.calls.filter(call => call.type === 'prompt').length, 0);
  const ack = deferred();
  native.respond = call => call.type === 'prompt' ? ack.promise : respond(call);
  const starting = session.runLegacyQueue();
  assert.equal(saved?.inflight?.id, session.queue[0]?.id);
  const reopened = await setup();
  reopened.session.attachPending(saved, async () => {});
  assert.equal(reopened.session.unconfirmed[0]?.text, 'same');
  assert.equal(reopened.session.queue.length, 1);
  await reopened.session.runLegacyQueue();
  assert(!reopened.native.calls.some(call => call.type === 'prompt'));
  ack.resolve({ agentInvoked: false });
  await starting;
  assert.equal(session.queue.length, 1);
  assert.equal(saved?.inflight, undefined);
});

test('Stop racing admission keeps an aborted prompt that the native queue did not return', async () => {
  const { native, session, respond } = await setup();
  const ack = deferred();
  native.event('agent_start');
  native.respond = async call => {
    if (call.type === 'prompt') return ack.promise;
    if (call.type === 'abort_and_restore_queue') {
      native.event('session_settled');
      return empty;
    }
    return respond(call);
  };
  const sending = session.submit('queued before stop', [], 'queue');
  const prompt = native.calls.at(-1)!;
  await session.stop();
  assert(session.operation, 'Stop keeps the admission guard in place until the reply arrives');
  native.event('prompt_result', { id: prompt.id, status: 'aborted', agentInvoked: true, sessionSettled: true });
  ack.resolve(undefined);
  await sending;
  assert.deepEqual(session.queue, []);
  assert.equal(session.unconfirmed[0]?.text, 'queued before stop');
  assert.equal(native.calls.filter(call => call.type === 'prompt').length, 1);
});

test('omp count-only snapshots and unsupported Stop recovery use the native commands available', async () => {
  const { native, session, respond } = await setup(false);
  let queued = 0;
  native.respond = async call => {
    if (call.type === 'prompt') { queued++; return; }
    if (call.type === 'get_state') return { ...state, queuedMessageCount: queued };
    if (call.type === 'abort_and_restore_queue') throw new Error('Unknown command: abort_and_restore_queue');
    if (call.type === 'abort') {
      queued = 0;
      native.event('session_settled');
      return;
    }
    return respond(call);
  };
  native.event('agent_start');
  await session.submit('follow later', [], 'queue');
  await session.refreshNativeQueue();
  assert.equal(session.queuedMessageCount, 1);
  assert.equal(session.queueTextAvailable, false);
  assert.deepEqual(session.queuedMessages, []);
  await session.stop();
  assert.equal(session.queuedMessageCount, 0);
  assert.equal(session.activeTurn, null);
  assert.deepEqual(native.calls.filter(call => call.type.startsWith('abort')).map(call => call.type), ['abort_and_restore_queue', 'abort']);
});
