import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OmpProject } from '../src/omp-session';
import { CodexRpc } from '../src/rpc';

test('omp reopens unnamed records from accepted history and serializes title and flag writes', async () => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'ct-omp-title-')));
  const cwd = join(tmp, 'project');
  const binary = join(tmp, 'omp-fixture');
  const env = { TERN_CONFIG_DIR: join(tmp, 'tern'), OMP_BINARY: binary, PI_CODING_AGENT_DIR: join(tmp, 'agent'), OMP_PROFILE: '' };
  const previous = Object.entries(env).map(([key, value]) => {
    const old = process.env[key];
    process.env[key] = value;
    return [key, old] as const;
  });
  const project = new OmpProject(cwd, new CodexRpc({ cwd }), () => {});
  const directory = (name: string) => join(project.root, name);
  const index = (id: string) => join(directory('index'), id + '.json');
  const flags = (id: string) => join(directory('flags'), id + '.json');
  const read = async (path: string) => JSON.parse(await readFile(path, 'utf8'));
  try {
    await Promise.all([cwd, directory('index'), directory('sessions'), directory('flags')]
      .map(path => mkdir(path, { recursive: true })));
    await writeFile(binary, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
const path = process.argv[process.argv.indexOf('--resume') + 1];
const [session, ...messages] = readFileSync(path, 'utf8').trim().split('\\n').map(JSON.parse);
const emit = frame => console.log(JSON.stringify(frame));
emit({ type: 'ready', supportedProtocolVersions: [1] });
for await (const line of createInterface({ input: process.stdin })) {
  const { type, id, message } = JSON.parse(line);
  const reply = data => emit({ type: 'response', id, success: true, data });
  if (type === 'get_state') reply({ sessionId: session.id, sessionFile: path, sessionName: session.name });
  if (type === 'get_available_commands') reply({ commands: [] });
  if (type === 'get_messages') reply({ messages: messages.map(line => line.message) });
  if (type === 'prompt') {
    if (message === 'rejected') emit({ type: 'response', id, success: false, error: 'rejected' });
    else if (message === '/local') reply({ agentInvoked: false });
    else {
      reply({ agentInvoked: true });
      emit({ type: 'message_start', message: { role: 'user', content: message } });
      emit({ type: 'message_end', message: { role: 'user', content: message } });
      emit({ type: 'session_settled' });
    }
  }
}
`, { mode: 0o700 });
    const history = [
      { role: 'assistant', content: 'preamble' },
      { role: 'toolResult', content: 'tool output' },
      { role: 'user', content: [{ type: 'text', text: '  首条历史\n  accepted text  ' }] },
      { role: 'user', content: 'later message' },
    ];
    const cases = [
      { id: 'blank', title: '', messages: history, expected: '首条历史 accepted text' },
      { id: 'placeholder', title: 'New omp session', messages: history, expected: '首条历史 accepted text' },
      { id: 'named', title: 'Existing title', messages: history, expected: 'Existing title' },
      { id: 'native', title: 'Existing title', name: 'Native name', messages: history, expected: 'Native name' },
      { id: 'live', title: '', messages: [], expected: '' },
    ];
    for (const entry of cases) {
      const file = join(directory('sessions'), entry.id + '.jsonl');
      const lines = [
        { type: 'session', id: entry.id, cwd, name: entry.name },
        ...entry.messages.map(message => ({ type: 'message', message })),
      ];
      await writeFile(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
      await writeFile(index(entry.id), JSON.stringify({ id: entry.id, file, cwd, title: entry.title, updatedAt: 11 }));
      await writeFile(flags(entry.id), JSON.stringify({ pinned: true, archived: false }));
      await project.open(entry.id);
      assert.equal((await read(index(entry.id))).title, entry.expected);
      assert.equal((await read(index(entry.id))).file, file);
      assert.equal((await read(index(entry.id))).updatedAt, 11);
      assert.deepEqual(await read(flags(entry.id)), { pinned: true, archived: false });
      assert.equal(project.rows().find(row => row.id === entry.id)?.title, entry.expected || 'New omp session');
      assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, lines.length);
    }

    const live = project.find('live')!;
    await assert.rejects(live.submit('rejected'), /rejected/);
    await live.submit('/local');
    await assert.rejects(project.setFlags('missing', 'toggle-pin'), /unavailable/);
    assert.equal((await read(index('live'))).title, '');
    await Promise.all([live.submit('first live title'), project.refresh(), project.setFlags('live', 'toggle-pin')]);
    await project.close();
    assert.equal((await read(index('live'))).title, 'first live title');
    assert.deepEqual(await read(flags('live')), { pinned: false, archived: false });
    assert.equal(project.rows().find(row => row.id === 'live')?.title, 'first live title');
    assert.equal(project.rows().find(row => row.id === 'live')?.pinned, false);
  } finally {
    try { await project.close(); }
    finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(tmp, { recursive: true, force: true });
    }
  }
});
