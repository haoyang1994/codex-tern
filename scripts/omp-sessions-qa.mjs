// Offscreen-only coverage for the production sidebar and the stock omp binary.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareTernQaConfig } from './qa-tern-config.mjs';

const repo = resolve(import.meta.dirname, '..');
const out = mkdtempSync('/private/tmp/ct-omp-qa-');
const config = join(out, 'config'), control = join(out, 'control.sock'), socket = join(out, 'daemon.sock');
const tern = process.env.QA_TERN_BINARY || '/Applications/Tern.app/Contents/MacOS/tern';
const omp = process.env.QA_OMP_BINARY;
const fixtureCodex = join(repo, 'test/fixtures/ui-app-server.mjs');
const bun = execFileSync('/usr/bin/which', ['bun'], { encoding: 'utf8' }).trim();
const cwd = join(out, "fixture's project");
const fixtures = join(out, 'fixture-root/crates');
const shim = join(out, 'bin/tern'), selectedBinary = join(out, 'bin/omp');
const ipcKey = createHash('sha256').update(JSON.stringify([cwd, socket, join(out, 'codex')])).digest('hex').slice(0, 28);
const projectSocket = join('/tmp', 'codex-tern-' + process.getuid(), ipcKey + '.sock');
const env = {
  HOME: join(out, 'home'), PATH: [join(out, 'bin'), resolve(bun, '..'), '/opt/homebrew/bin', '/usr/bin', '/bin'].join(':'),
  LANG: 'en_US.UTF-8', SHELL: '/bin/bash', BASH_SILENCE_DEPRECATION_WARNING: '1', ZDOTDIR: join(out, 'home'),
  TERN_CONFIG_DIR: config, TERN_DAEMON_SOCKET: socket, STENCIL_FIXTURE_ROOT: join(fixtures, 'tern'),
  STENCIL_LOG_DIR: join(out, 'logs'), STENCIL_LOG: 'warn,tern::plugin=debug', CODEX_TERN_CONTROL: control,
  TERN_TSP_RECORD: join(out, 'tsp-wire.jsonl'),
  CODEX_TERN_WEIXIN_DISABLE: '1', CODEX_HOME: join(out, 'codex'), CODEX_BINARY: fixtureCodex, QA_CODEX_HOME: join(out, 'codex'),
  QA_SESSION_FIXTURES: '1', QA_RPC_LOG: join(out, 'rpc.jsonl'), QA_HISTORY_FILE: join(out, 'history.json'),
  QA_FEATURE_FIXTURES: '1', QA_SKILLS_FILE: join(out, 'codex-skills.json'),
  QA_EMPTY_SESSION_CWD: cwd, XDG_STATE_HOME: join(out, 'state'), XDG_CACHE_HOME: join(out, 'cache'),
  PI_CODING_AGENT_DIR: join(out, 'omp-agent'), PI_NATIVES_DIR: join(out, 'natives'),
  PI_TEST_SESSION_OWNERS_DIR: join(out, 'owners'), OMP_BINARY: selectedBinary, OMP_SKIP_SETUP: '1',
  NO_PROXY: '127.0.0.1,localhost', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1',
};
const result = { out, checks: [], captures: {}, errors: [], limits: [
  'Tern renderer and omp executable are native. Codex app-server and model settings are isolated fixtures.',
  'Only two deterministic loopback models are used. Tern CLI focus and cold launch are relayed to the private offscreen renderer.',
] };
const children = [], owned = new Map();
const quote = v => "'" + v.replaceAll("'", "'\\''") + "'";
const processes = () => execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,lstart=,comm='],
  { env: { LC_ALL: 'C' }, encoding: 'utf8' }).trim().split('\n').map(line => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.{24})\s+(.+)$/);
    return { pid: +m[1], ppid: +m[2], start: m[3], command: m[4] };
  });
const before = processes();
const same = (a, b) => a && b && a.pid === b.pid && a.start === b.start;
function captureOwned() {
  const rows = processes(), pids = new Set(children.filter(child => child.exitCode === null && child.signalCode === null).map(c => c.pid));
  for (let count = -1; pids.size !== count;) {
    count = pids.size;
    for (const p of rows) if (pids.has(p.ppid)) pids.add(p.pid);
  }
  for (const row of rows) if (pids.has(row.pid) && !before.some(old => same(old, row))) owned.set(row.pid, row);
}
function socketOwned(child, path) {
  try {
    return statSync(path).isSocket() && execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(child.pid), '-U', '-Fn'],
      { encoding: 'utf8', timeout: 2000 }).split('\n').some(line => line === 'n' + path || line.startsWith('n' + path + ' '));
  } catch { return false; }
}
let server, model, ready = false;
const modelRequests = [], skillDescriptionRequests = [];
let releaseAnswer = false;
let releaseRaw = false;
function start(args, name) {
  const fd = Bun.file(join(out, name + '.log'));
  const child = spawn(tern, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const writer = fd.writer();
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { writer.write(data); writer.flush(); });
  child.once('close', () => writer.end());
  children.push(child);
  return child;
}
function cli(args, command = tern) {
  return execFileSync(command, args, { cwd, env, encoding: 'utf8', timeout: 8000, maxBuffer: 8 * 1024 * 1024 });
}
function ctl(command) {
  assert(ready && socketOwned(server, control), 'private control endpoint ownership');
  const reply = JSON.parse(cli(['ctl', '--control', control, command]));
  assert(reply.ok, `${command} · ${reply.error}`);
  return reply;
}
async function wait(check, label, ms = 9000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    if (ready) ctl('wait 100');
    await delay(50);
  }
  throw new Error('Timed out waiting for ' + label);
}
const tree = selector => ctl('tree ' + selector).nodes ?? [];
const text = selector => tree(selector).map(node => node.text ?? '').join('\n');
const click = selector => ctl('click ' + selector);
const key = value => ctl('key ' + value);
const role = name => `[data-role="codex-tern.sessions.${name}"]`;
function lua(source) { ctl('carly lua ' + JSON.stringify(source)); ctl('carly ok'); }
function identity(label) {
  const path = join(out, label + '-identity.json');
  lua(`local p=cx.session:focused(); local tree=cx.session:surface(p,{depth=2,nodes=25});
  tern.fs.write(${JSON.stringify(path)},tern.json.encode({pane=p,info=cx.session:pane(p),surface=type(tree)=="table" and tree.surface or nil,panes=cx.session:panes()}))`);
  return JSON.parse(readFileSync(path, 'utf8'));
}
function shot(label) { result.captures[label] = ctl('shot ' + label); }
async function choose(engine, target = role('new')) {
  click(target);
  await wait(() => tree('[placeholder="Choose a session engine"]').length, 'engine picker');
  if (engine === 'omp') key('Down');
  key('Enter');
}

function installOmp() {
  writeFileSync(selectedBinary, '#!/bin/sh\nexec ' + quote(omp) + ' "$@" --no-lsp --extension '
    + quote(join(out, 'extension.ts')) + '\n', { mode: 0o700 });
}

function fixtureModel() {
  const encoder = new TextEncoder();
  return Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (request.method !== 'POST') return Response.json({ object: 'list', data: ['fixture', 'nested/fixture-b'].map(id => ({ id, object: 'model' })) });
    const body = await request.json();
    const user = body.messages.findLast(message => message.role === 'user');
    const prompt = JSON.stringify(user?.content);
    const toolResult = body.messages.at(-1)?.role === 'tool';
    const skillDescription = typeof user?.content === 'string' && user.content.startsWith('Compress into one routing hint');
    const requests = skillDescription ? skillDescriptionRequests : modelRequests;
    requests.push({ path: new URL(request.url).pathname, model: body.model, prompt, toolResult, effort: body.reasoning_effort });
    const frame = (delta, finish_reason = null) => encoder.encode('data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    let cancelled = false;
    const stream = new ReadableStream({
      async start(controller) {
        const enqueue = (delta, reason) => { if (!cancelled) controller.enqueue(frame(delta, reason)); };
        enqueue({ role: 'assistant' });
        if (skillDescription) {
          enqueue({ content: 'Use for isolated omp command or model routing checks.' });
          enqueue({}, 'stop');
        } else if (!toolResult && prompt?.includes('OMP_CONFIRM_QA')) {
          enqueue({ tool_calls: [{ index: 0, id: 'call_read_qa', type: 'function',
            function: { name: 'write', arguments: JSON.stringify({ path: join(cwd, 'approval-output.txt'), content: 'requires consent' }) } }] });
          enqueue({}, 'tool_calls');
        } else if (prompt?.includes('OMP_ABORT_QA')) {
          enqueue({ content: 'OMP_STOP_PARTIAL' });
          for (let ticks = 0; !cancelled && ticks < 600; ticks++) await delay(50);
        } else {
          enqueue({ content: toolResult ? 'OMP_TOOL_REPLY' : 'OMP_LIVE_PARTIAL' });
          const released = () => prompt?.includes('OMP_RAW_HOLD_QA') ? releaseRaw : releaseAnswer;
          if (!toolResult) for (let ticks = 0; !released() && !cancelled && ticks < 600; ticks++) await delay(50);
          if (!toolResult) enqueue({ content: ' OMP_PERSISTED_FINAL' });
          enqueue({}, 'stop');
        }
        if (!cancelled) { controller.enqueue(encoder.encode('data: [DONE]\n\n')); controller.close(); }
      },
      cancel() { cancelled = true; },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  } });
}

const input = '[data-role="omp.editor"] .sf-editor';
const userText = '.sf-ed-text';
const selected = role('item') + '[data-mark="pick"]';
const row = title => role('item') + '[title=' + JSON.stringify(title) + ']';
const pinMark = role('pin-mark');
const menuItems = '[role="menu"] [role="menuitem"]';
async function sessionMenu(target, labels, archiveDisabled) {
  const current = tree(selected)[0]?.title;
  const items = await wait(() => {
    if (tree(menuItems).length) return false;
    click(target + ' right');
    const nodes = tree(menuItems);
    const expected = labels.every((label, index) => nodes[index]?.text === label);
    const disabled = nodes[labels.length - 1]?.class.split(' ').includes('dis');
    if (expected && (archiveDisabled === undefined || disabled === archiveDisabled)) return nodes;
    if (nodes.length) key('Escape');
    return false;
  }, 'session context menu: ' + labels.join(', '));
  assert.equal(items.filter(node => ['Archive session', '归档会话'].includes(node.text)).length, 1);
  assert.equal(tree(selected)[0]?.title, current, 'right click preserves selection');
  return items;
}
const menuItem = index => menuItems + ':nth-child(' + index + ')';
const codexMenu = title => ['Rename session', title, 'Archive session'];
const ompMenu = title => [title, 'Archive session'];
// Offscreen window timers can leave the host frame behind the client bridge.
const refreshSidebar = () => ctl('plugins run plugin.codex-tern.sessions');
async function archiveBlocked(target, labels) {
  await sessionMenu(target, labels, true);
  click(menuItem(labels.length));
  assert.equal(tree(target).length, 1, 'disabled action leaves the original row');
  if (tree(menuItems).length) key('Escape');
}
const stop = '[data-role="omp.composer.stop"]';
const send = '[data-role="omp.composer.send"][aria-disabled="false"]';
const sendMode = '[data-role="ct.composer.mode"]';
const nativeQueue = '[data-role="omp.queue.item"]';
const queueRow = value => nativeQueue + '[title=' + JSON.stringify(value) + ']';
const queueKind = '[data-role="ct.omp.queue.kind"]';
const removeQueued = '[aria-label="Remove queued message"]';
const assistant = '[data-role="omp.assistant"]';
const select = async title => {
  click(row(title));
  await wait(() => tree(row(title) + '[data-mark="pick"]').length, 'selected ' + title);
};
function type(value) { click(input); ctl('type ' + JSON.stringify(value)); }
function say(value) {
  type(value); ctl('wait 100');
  if (tree('[data-role="omp.autocomplete"]').length) { key('Escape'); ctl('wait 50'); }
  click(send);
}
const layer = '.sf-layer', modelText = '[data-role="ct.omp.model"]', modelControl = '[data-role="omp.composer.model"]';
const effortControl = '[data-role="omp.composer.effort"]';
const errorText = '[data-role="omp.error"] *';
const pickerText = value => ctl('type ' + JSON.stringify(value));
function clear() { click(input); key('Meta+a'); key('Backspace'); }
const waitText = (selector, value, ms) => wait(() => text(selector).includes(value), value, ms);
async function mode(label) {
  click(sendMode); await waitText(layer + ' *', 'Send while running');
  pickerText(label); key('Enter');
  await waitText(sendMode + ' *', label);
}
async function selectModel(label, id) {
  await waitText(layer, label);
  pickerText(label); key('Enter');
  await waitText(modelText, id);
}
function assertPane(label, original) {
  const current = identity(label);
  assert.equal(current.surface.role, 'codex-tern');
  assert.equal(current.pane, original.pane);
  assert.equal(current.info.tab, original.info.tab);
  assert.equal(current.surface.id, original.surface.id);
  assert.deepEqual(current.panes.map(p => p.pane).sort(), original.panes.map(p => p.pane).sort());
  return current;
}

try {
  assert(omp && statSync(omp).isFile(), 'Set QA_OMP_BINARY to a local stock omp executable.');
  for (const dir of [cwd, env.HOME, env.PI_CODING_AGENT_DIR, join(env.CODEX_HOME, 'thread-writer-locks'), join(out, 'bin'), env.STENCIL_FIXTURE_ROOT,
    join(fixtures, 'plugins/fixtures'), join(config, 'plugins')]) mkdirSync(dir, { recursive: true });
  await prepareTernQaConfig(config);
  result.ompVersion = cli(['--version'], omp).trim();
  writeFileSync(join(config, 'welcomed'), '');
  writeFileSync(join(cwd, 'sample.txt'), 'isolation fixture\n');
  model = fixtureModel();
  const modelConfig = join(env.PI_CODING_AGENT_DIR, 'models.json'), defaultConfig = join(env.PI_CODING_AGENT_DIR, 'config.yml');
  const defaultFixture = 'modelRoles:\n  default: qa/fixture\n';
  const modelFixture = JSON.stringify({ providers: { qa: {
    baseUrl: model.url.href + 'v1', api: 'openai-completions', apiKey: 'qa-loopback-placeholder',
    models: [{ id: 'fixture', name: 'Fixture A', input: ['text'], reasoning: false },
      { id: 'nested/fixture-b', name: 'Fixture B', input: ['text'], reasoning: true }],
  } } });
  writeFileSync(modelConfig, modelFixture);
  writeFileSync(defaultConfig, defaultFixture);
  const skillDir = join(env.PI_CODING_AGENT_DIR, 'skills/qa-native');
  const commandsDir = join(cwd, '.omp/commands'), promptsDir = join(cwd, '.omp/prompts');
  for (const dir of [skillDir, commandsDir, promptsDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: qa-native\ndescription: Isolated omp fixture skill\n---\nQA_SKILL_EXPANDED\n');
  writeFileSync(join(commandsDir, 'qa-template.md'), '---\ndescription: Isolated omp prompt template\n---\nQA_TEMPLATE_EXPANDED $1\n');
  writeFileSync(join(promptsDir, 'qa-sdk-template.md'), '---\ndescription: Isolated SDK prompt template\n---\nQA_SDK_TEMPLATE_EXPANDED $1\n');
  writeFileSync(join(out, 'extension.ts'), `export default function(pi) {
    pi.registerCommand("qa-extension", { description: "Isolated omp extension", handler: async (args, ctx) => {
      ctx.ui.notify("QA_EXTENSION_EXECUTED " + args, "info");
    } });
    pi.registerCommand("qa-question", { description: "Isolated omp question", handler: async (_, ctx) => {
      const answer = await ctx.ui.input("QA question input");
      ctx.ui.notify("QA_QUESTION_ANSWER " + answer, "info");
    } });
  }`);
  writeFileSync(env.QA_SKILLS_FILE, JSON.stringify([{ name: 'qa-codex', description: 'Fixture Codex skill', path: join(out, 'codex-skill.md'),
    enabled: true, scope: 'user', pluginId: null }]));
  installOmp();
  const relay = `#!${bun}
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2), tern = ${JSON.stringify(tern)}, control = ${JSON.stringify(control)};
function lua(script) {
  const result = JSON.parse(execFileSync(tern, ['ctl','--control',control,'carly lua ' + JSON.stringify(script)], {encoding:'utf8'}));
  if (!result.ok) process.exit(3);
  execFileSync(tern, ['ctl','--control',control,'carly ok']);
}
const log = text => appendFileSync(${JSON.stringify(join(out, 'cli-transport.jsonl'))}, text + ${JSON.stringify('\n')});
if (argv[0] === 'inspect' && process.env.QA_RELAY_COLD === '1') {
  console.log(JSON.stringify({clients: [{kind:'cli'}]}));
} else if (argv[0] === '-e') {
  if (process.env.QA_RELAY_COLD !== '1') process.exit(2);
  const metadata = ${JSON.stringify(join(out, 'cold-pane-id.txt'))};
  lua('local id=assert(cx.layout:new_tab({cwd=' + JSON.stringify(process.cwd()) + '})); tern.fs.write('
    + JSON.stringify(metadata) + ', tostring(id))');
  const pane = readFileSync(metadata, 'utf8');
  const command = ['/usr/bin/env', 'TERN_PANE=' + pane, ...argv.slice(1)].map(${quote.toString()}).join(' ');
  const reply = JSON.parse(execFileSync(tern, ['ctl','--control',control,'run ' + JSON.stringify(command)], {encoding:'utf8'}));
  if (!reply.ok) process.exit(4);
  log('-e');
} else if (argv[0] === 'focus' && /^[0-9]+$/.test(argv[1])) {
  lua('assert(cx.session:pane(' + argv[1] + ')); cx.layout:focus(' + argv[1] + ')');
  log('focus ' + argv[1]);
} else process.stdout.write(execFileSync(tern, argv));
`;
  writeFileSync(shim, relay, { mode: 0o700 });

  const root = join(config, 'codex-tern', 'omp', createHash('sha256')
    .update(JSON.stringify([cwd, env.PI_CODING_AGENT_DIR, ''])).digest('hex'));
  const index = join(root, 'index');
  const files = join(root, 'sessions');
  mkdirSync(index, { recursive: true }); mkdirSync(files);
  const seed = spawnSync(selectedBinary, ['--mode', 'rpc', '--allow-home', '--cwd', cwd, '--session-dir', files,
    '--no-title', '--extension', join(repo, 'tern-plugin/omp-identity.ts')], {
    cwd, env, input: '{"type":"get_state","id":"seed"}\n{"type":"get_available_commands","id":"commands"}\n', encoding: 'utf8', timeout: 15000,
  });
  assert.equal(seed.status, 0, seed.stderr);
  const frames = seed.stdout.trim().split('\n').map(line => JSON.parse(line));
  const legacy = frames.find(frame => frame.id === 'seed').data;
  const commandsReceipt = frames.find(frame => frame.id === 'commands');
  assert(commandsReceipt?.success);
  const catalog = commandsReceipt.data.commands;
  for (const [name, source] of [['skill:qa-native', 'skill'], ['qa-extension', 'extension'], ['qa-template', 'file']])
    assert(catalog.some(command => command.name === name && command.source === source), name);
  assert(!catalog.some(command => command.name === 'qa-sdk-template'), 'SDK prompt template is absent from the native RPC catalog');
  writeFileSync(join(out, 'available-commands.json'), JSON.stringify(commandsReceipt, null, 2));
  const legacyId = legacy.sessionId;
  writeFileSync(join(index, legacyId + '.json'), JSON.stringify({ id: legacyId, file: legacy.sessionFile, cwd,
    title: 'Legacy omp', pid: 1, updatedAt: 1792558800 }));
  const entries = () => readdirSync(index).map(name => JSON.parse(readFileSync(join(index, name), 'utf8')));
  const flags = id => {
    const path = join(root, 'flags', id + '.json');
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  };

  const envPlugin = join(out, 'env-plugin');
  mkdirSync(envPlugin);
  writeFileSync(join(envPlugin, 'plugin.toml'), 'schema=1\nid="ct-qa-env"\nname="CT QA env"\nversion="0.1.0"\nhost="host.luau"\n');
  writeFileSync(join(envPlugin, 'host.luau'), `local values=tern.json.decode([=[${JSON.stringify(env)}]=])
  tern.on("spawn",function(spec) for k,v in pairs(values) do spec.env[k]=v end; return spec end)`);
  for (const dir of [join(config, 'plugins'), join(fixtures, 'plugins/fixtures')]) {
    writeFileSync(join(dir, 'codex-tern.path'), join(repo, 'tern-plugin') + '\n');
    writeFileSync(join(dir, 'ct-qa-env.path'), envPlugin + '\n');
  }
  result.tern = cli(['--version']).trim();
  const daemon = start(['daemon', '--socket', socket], 'daemon');
  await wait(() => socketOwned(daemon, socket), 'private daemon');
  server = start(['serve', '--control', control, '--out', out, '--cwd', cwd], 'renderer');
  await wait(() => socketOwned(server, control), 'private renderer');
  ready = true;
  captureOwned();
  ctl('plugins fixtures'); ctl('resize 1200 840');

  const entry = [bun, join(repo, 'dist/cli.mjs')];
  // serve omits the pane shell's TERN_PANE. Supply the renderer's actual ID
  // so the CLI focus command can be observed through this test's relay.
  const startupPane = identity('before-client').pane;
  ctl('run ' + JSON.stringify(['/usr/bin/env', 'TERN_PANE=' + startupPane, ...Object.entries(env).map(([k, v]) => k + '=' + v),
    ...entry].map(quote).join(' ')));
  await wait(() => tree(row('Saved session 1')).length && tree(row('Legacy omp')).length, 'mixed rail with legacy omp');
  const codex = identity('codex-start');
  assert.equal(codex.surface.role, 'codex-tern');
  const startCount = () => readFileSync(env.QA_RPC_LOG, 'utf8').split('\n').filter(line => line.includes('"thread/start"') && !line.includes('ephemeral')).length;
  const initialStarts = startCount();
  await choose('codex', '[data-role="ct.composer.actions"] .sf-icon[title="New session"]');
  await wait(() => startCount() > initialStarts, 'Codex new session');
  await select('Saved session 1');
  say('/help');
  await waitText(layer, 'Getting started');
  assert(!text(layer).includes('/qa-extension')); key('Escape');
  say('/skills qa-codex'); await waitText(layer, '$qa-codex'); key('Escape');
  key('Control+Shift+p'); await waitText(layer, 'Other Model');
  pickerText('Other Model'); key('Enter');
  await waitText(modelControl + ' *', 'Other Model');
  assert(!readFileSync(env.QA_RPC_LOG, 'utf8').includes('"turn/start"'));
  say('hold Codex across engine switch');
  await wait(() => tree(stop).length, 'Codex turn is running');
  await mode('Queue');
  say('CODEX_QUEUE_QA');
  await wait(() => tree(queueRow('CODEX_QUEUE_QA')).length === 1, 'Codex queue');
  await mode('Steer');
  type('Unsent Codex draft');
  await wait(() => text(userText).includes('Unsent Codex draft'), 'Codex draft');

  click(role('new') + '[aria-label="New session"]');
  await wait(() => tree('[placeholder="Choose a session engine"]').length, 'engine picker');
  shot('engine-picker');
  key('Down'); key('Enter');
  await wait(() => tree(selected + '[title="New omp session"]').length, 'new omp selected', 26000);
  assertPane('omp-new', codex);
  await wait(() => text('[data-role="codex-tern.toc.note"]').includes('Session TOC is available for Codex.'), 'Codex-only TOC feedback');
  assert(tree(role('item')).every(node => node.rect[3] <= 28), 'compact mixed rows');
  assert.equal(tree(role('item') + ' button').length, 0, 'no inline session actions');
  const native = entries().find(item => item.id !== legacyId);
  assert(native);
  assert.equal(native.cwd, cwd);
  assert(readFileSync(native.file, 'utf8').includes(native.id));
  result.omp = { id: native.id, file: native.file, legacyId };
  assert.equal(tree(nativeQueue).length, 0, 'Codex queue does not leak into omp');

  await waitText(modelText, 'qa/fixture');
  say('/help'); await waitText(layer + ' li', '/qa-template');
  const help = text(layer + ' li');
  assert(help.includes('/skill:qa-native') && help.includes('/effort') && !help.includes('/queue'));
  assert(!text(layer + ' p').includes('While Codex is working')); shot('omp-help'); key('Escape');
  type('/qa-'); await waitText(layer, 'qa-extension');
  assert(text(layer).includes('qa-template')); key('Escape'); clear();
  for (const [cmd, message] of [['/qa:missing', 'Unknown omp command'], ['/vibe', 'Unknown omp command'],
    ['/session', 'Command unavailable in Tern'], ['/queue not-a-prompt', 'Command available in --plain']]) {
    say(cmd); await waitText(errorText, message);
    assert(text(userText).includes(cmd)); clear();
  }
  say('/model'); await selectModel('Fixture B', 'qa/nested/fixture-b');
  say('/model qa/fixture'); await waitText(modelText, 'qa/fixture');
  type('unsent draft across model pickers');
  click(modelControl); await selectModel('Fixture B', 'qa/nested/fixture-b');
  assert(text(userText).includes('unsent draft across model pickers'));
  key('Control+Shift+p'); await selectModel('Fixture A', 'qa/fixture');
  assert(text(userText).includes('unsent draft across model pickers')); clear();
  say('/model qa/nested/fixture-b'); await waitText(modelText, 'qa/nested/fixture-b');
  say('/model qa/missing'); await waitText(errorText, 'Model not found: qa/missing');
  assert(text(modelText).includes('qa/nested/fixture-b') && text(userText).includes('/model qa/missing')); clear();
  click('[aria-label="More actions"]'); await waitText(layer, 'Choose model');
  const actions = text(layer);
  assert(actions.includes('Skills') && actions.includes('Reasoning effort') && !actions.includes('New session model'));
  pickerText('Choose model'); key('Enter'); await waitText(layer, 'Fixture B'); shot('omp-models'); key('Escape');
  click(effortControl); await waitText(layer, 'low');
  pickerText('low'); key('Enter'); await waitText(effortControl + ' *', 'low');
  say('/effort high'); await waitText(effortControl + ' *', 'high');
  assert.equal(modelRequests.length, 0, 'no model request from local controls before first prompt');
  assert.equal(entries().find(item => item.id === native.id).title, '');
  assert.equal(tree(selected)[0]?.title, 'New omp session');
  assertPane('omp-models-ready', codex);
  result.checks.push('Before its first prompt, omp shares the model picker across /model, the bottom control, Actions and Ctrl+Shift+P. Explicit nested IDs, draft preservation, error recovery, and the reasoning picker and /effort work. Codex help, models and structured skill discovery retain their own path.');

  say('OMP_STREAM_QA');
  await wait(() => text(assistant + ' *').includes('OMP_LIVE_PARTIAL'), 'native streaming delta');
  assert(!text(assistant + ' *').includes('OMP_PERSISTED_FINAL'));
  assert(tree(stop).length);
  await wait(() => entries().find(item => item.id === native.id).title === 'OMP_STREAM_QA', 'first user message indexed before reply completes');
  refreshSidebar();
  await wait(() => tree(row('OMP_STREAM_QA') + '[data-mark="pick"]').length, 'title visible during held reply', 4000);
  assert(!releaseAnswer && tree(stop).length && !text(assistant + ' *').includes('OMP_PERSISTED_FINAL'));
  result.checks.push('While the first reply is held by the loopback fixture, the accepted native user message is already indexed and displayed as the session title.');
  shot('omp-streaming');
  await mode('Steer');
  type('OMP_BUSY_STEER_QA'); key('Enter');
  await waitText(queueRow('OMP_BUSY_STEER_QA') + ' ' + queueKind, 'Steer');
  await mode('Queue');
  say('OMP_BUSY_QUEUE_QA');
  await waitText(queueRow('OMP_BUSY_QUEUE_QA') + ' ' + queueKind, 'Queue');
  say('OMP_BUSY_QUEUE_QA');
  await wait(() => tree(queueRow('OMP_BUSY_QUEUE_QA')).length === 2, 'two identical native follow-ups');
  assert.equal(tree(queueRow('OMP_BUSY_QUEUE_QA') + ' ' + removeQueued).length, 1, 'native removal addresses the first matching text');
  click(queueRow('OMP_BUSY_QUEUE_QA') + ' ' + removeQueued);
  await wait(() => tree(queueRow('OMP_BUSY_QUEUE_QA')).length === 1, 'remove exactly one duplicate');
  say('/qa-template "busy words"');
  await wait(() => tree(nativeQueue).length === 3, 'native file prompt queued');
  say('/skill:qa-native busy skill argument');
  await wait(() => tree(nativeQueue).length === 4, 'native skill prompt queued');
  assert.equal(modelRequests.length, 1, 'follow-ups do not preempt the held model request');
  assert(!text(assistant + ' *').includes('OMP_PERSISTED_FINAL'));
  result.queueEvidence = { pending: tree(nativeQueue).map(node => node.title), mode: tree(queueKind).map(node => node.text) };
  shot('omp-native-queues');
  await select('Legacy omp');
  assert.equal(tree(nativeQueue).length, 0, 'omp queues do not leak into another omp session');
  await select('Saved session 1');
  assert(!text(nativeQueue).includes('OMP_BUSY_') && tree(queueRow('CODEX_QUEUE_QA')).length === 1);
  await select('OMP_STREAM_QA');
  assert(tree(queueRow('OMP_BUSY_STEER_QA')).length && tree(queueRow('OMP_BUSY_QUEUE_QA')).length);
  releaseAnswer = true;
  await wait(() => text(assistant + ' *').includes('OMP_PERSISTED_FINAL') && !tree(stop).length, 'completed stream');
  assert.equal(tree(nativeQueue).length, 0, 'native delivery clears the UI snapshot');
  const afterHold = modelRequests.slice(1).map(request => request.prompt);
  assert.equal(afterHold.length, 4);
  assert(afterHold[0].includes('OMP_BUSY_STEER_QA'));
  assert(afterHold[1].includes('OMP_BUSY_QUEUE_QA'));
  assert(afterHold[2].includes('QA_TEMPLATE_EXPANDED busy words'));
  assert(afterHold[3].includes('QA_SKILL_EXPANDED') && afterHold[3].includes('busy skill argument'));
  result.queueEvidence.delivered = afterHold;
  result.checks.push('The shared selector routes Enter to native steering and Send to native follow-ups while the first response is held. Two identical follow-ups produce two rows; removal drops one. The queued file prompt and skill expand natively. Rows stay with their session across engine switches and disappear as the model receives the four inputs in order.');
  assert.equal(modelRequests[0].model, 'nested/fixture-b');
  assert.equal(modelRequests[0].effort, 'high');
  await select('Saved session 1');
  assertPane('codex-restored', codex);
  assert(text(userText).includes('Unsent Codex draft'));
  assert(tree(stop).length);
  assert(text(modelControl + ' *').includes('Other Model'));
  click(queueRow('CODEX_QUEUE_QA') + ' ' + removeQueued);
  await wait(() => !tree(queueRow('CODEX_QUEUE_QA')).length, 'Codex queue removal after engine switch');
  click(stop); await wait(() => !tree(stop).length, 'Codex turn stopped after switch');
  await select('OMP_STREAM_QA');
  assertPane('omp-return', codex);
  assert(text(assistant + ' *').includes('OMP_PERSISTED_FINAL'));
  result.checks.push('Sidebar creates both engines on the same pane, tab, surface ID and role. Codex draft and running turn survive both switches. The real omp stream rendered before its final block.');

  const initialRequests = modelRequests.length;
  say('/qa-extension exact argument'); await wait(() => !tree(stop).length, 'extension is settled');
  say('/status'); await waitText(layer + ' *', 'QA_EXTENSION_EXECUTED exact argument');
  assert(text(layer + ' *').includes(native.id) && text(layer + ' *').includes('qa/nested/fixture-b')); key('Escape');
  assert.equal(modelRequests.length, initialRequests);
  say('/qa-template "two words"');
  await wait(() => modelRequests.at(-1)?.prompt?.includes('QA_TEMPLATE_EXPANDED two words') && !tree(stop).length, 'template expansion on real prompt path');
  say('/skills qa-native'); await waitText(layer, '/skill:qa-native'); key('Enter');
  await waitText(userText, '/skill:qa-native');
  type('qa skill argument'); key('Enter');
  await wait(() => modelRequests.at(-1)?.prompt?.includes('QA_SKILL_EXPANDED') && !tree(stop).length, 'skill expanded on model wire');
  assert(modelRequests.at(-1).prompt.includes('qa skill argument'));
  assert.equal(modelRequests.at(-1).model, 'nested/fixture-b');
  say('/language'); await waitText(layer, '简体中文'); key('Escape');
  say('/language zh-CN');
  await wait(() => tree('[aria-label="更多操作"]').length, 'Chinese UI');
  refreshSidebar();
  await wait(() => tree(role('new') + '[aria-label="新建会话"]').length, 'Chinese sidebar snapshot');
  await sessionMenu(row('Saved session 2'), ['重命名会话', '置顶会话', '归档会话']); key('Escape');
  await sessionMenu(row('Legacy omp'), ['置顶会话', '归档会话']); key('Escape');
  say('/model qa/missing-zh'); await waitText(errorText, '找不到模型：qa/missing-zh'); assert(text(userText).includes('/model qa/missing-zh')); clear();
  say('/language en'); await wait(() => tree('[aria-label="More actions"]').length, 'English UI');
  refreshSidebar();
  say('/resume'); await waitText(layer, 'Legacy omp'); key('Escape');
  key('Control+l'); await waitText(layer, 'Legacy omp'); key('Escape');
  say('/new'); await wait(() => tree('[placeholder="Choose a session engine"]').length, 'slash new engine picker');
  key('Down'); key('Enter');
  await wait(() => tree(selected + '[title="New omp session"]').length && text(modelText) === 'qa/fixture', 'fresh session with isolated default model');
  assertPane('omp-slash-new', codex);
  say('OMP_DEFAULT_SCOPE_QA');
  await wait(() => modelRequests.at(-1)?.prompt?.includes('OMP_DEFAULT_SCOPE_QA') && !tree(stop).length, 'default model request in a different native session');
  assert.equal(modelRequests.at(-1).model, 'fixture');
  say('/resume ' + native.id);
  await waitText(modelText, 'qa/nested/fixture-b');
  refreshSidebar();
  await wait(() => tree(row('OMP_STREAM_QA') + '[data-mark="pick"]').length, 'raw native ID resume');
  assertPane('omp-slash-resume', codex);
  assert.equal(readFileSync(modelConfig, 'utf8'), modelFixture);
  assert.equal(readFileSync(defaultConfig, 'utf8'), defaultFixture);
  assert.equal(modelRequests.length, initialRequests + 3);
  result.checks.push('The running omp process discovers skill, extension and template commands. The extension executes locally; the skill and template expand on provider wire. Help, unknown/plain/TUI-only slash input, localized language/status, new and both resume pickers stay local. The original model remains scoped to its session.');

  say('/qa-question');
  await waitText('[data-role="ct.omp.request"]', 'QA question input');
  type('Unsent draft beside omp question');
  click('[aria-label="Write an answer"]');
  type('/literal omp answer'); key('Enter');
  await wait(() => !tree('[data-role="ct.omp.request"]').length && !tree(stop).length, 'native answer submission');
  assert(text(userText).includes('Unsent draft beside omp question')); clear();
  say('/status'); await waitText(layer + ' *', 'QA_QUESTION_ANSWER /literal omp answer'); key('Escape');
  assert.equal(modelRequests.length, initialRequests + 3, 'answer is separate from prompt submission');
  result.checks.push('An actual native extension question consumes the Enter answer, including a literal slash, and restores the independent draft without calling the model.');

  say('OMP_CONFIRM_QA');
  const request = '.ct-request';
  await wait(() => tree(request).length, 'real omp permission request');
  assert(!modelRequests.some(request => request.toolResult));
  assert(!existsSync(join(cwd, 'approval-output.txt')));
  await archiveBlocked(row('OMP_STREAM_QA'), ompMenu('Pin session'));
  shot('omp-confirmation');
  const choices = tree(request + ' button').map(node => node.text || node.attrs?.['aria-label']).filter(Boolean);
  assert(choices.includes('Approve') && choices.includes('Deny'));
  click(request + ' button[aria-label="Deny"]');
  await wait(() => !tree(request).length && !tree(stop).length, 'user declines or cancels native approval', 20000);
  assert(!existsSync(join(cwd, 'approval-output.txt')));
  say('OMP_ABORT_QA');
  await wait(() => text(assistant + ' *').includes('OMP_STOP_PARTIAL') && tree(stop).length, 'stream to abort');
  const pendingRequests = modelRequests.length;
  say('/model qa/fixture');
  await waitText(errorText, 'Model and effort can be changed after the current turn');
  assert(text(modelText).includes('qa/nested/fixture-b') && text(userText).includes('/model qa/fixture'));
  assert(tree(stop).length); clear();
  say('/qa-extension keep busy draft');
  await waitText(errorText, 'Run this omp extension command after the current turn finishes.');
  assert(text(userText).includes('/qa-extension keep busy draft')); clear();
  await mode('Queue');
  say('OMP_STOP_RECOVER_QA');
  await waitText(queueRow('OMP_STOP_RECOVER_QA') + ' ' + queueKind, 'Queue');
  say('OMP_STOP_DISCARD_QA');
  await waitText(queueRow('OMP_STOP_DISCARD_QA') + ' ' + queueKind, 'Queue');
  say('/help'); await waitText(layer, 'Getting started'); assert(tree(stop).length); key('Escape');
  say('/stop');
  await wait(() => !tree(stop).length && tree('[aria-label="Run next"]').length, 'native abort returns follow-ups for recovery');
  assert.equal(modelRequests.length, pendingRequests);
  assert.equal(tree(queueKind).length, 0);
  assert(tree(queueRow('OMP_STOP_RECOVER_QA')).length && tree(queueRow('OMP_STOP_DISCARD_QA')).length);
  const pendingFile = join(root, 'pending', native.id + '.json');
  assert.deepEqual(JSON.parse(readFileSync(pendingFile, 'utf8')).queue.map(input => input.text), ['OMP_STOP_RECOVER_QA', 'OMP_STOP_DISCARD_QA']);
  click(queueRow('OMP_STOP_DISCARD_QA') + ' ' + removeQueued);
  await wait(() => !tree(queueRow('OMP_STOP_DISCARD_QA')).length, 'remove recovered follow-up');
  click('[aria-label="Run next"]');
  await wait(() => !tree(nativeQueue).length && !tree(stop).length
    && modelRequests.at(-1)?.prompt?.includes('OMP_STOP_RECOVER_QA'), 'explicit recovery runs once');
  assert.equal(modelRequests.length, pendingRequests + 1);
  assert(!modelRequests.some(request => request.prompt.includes('OMP_STOP_DISCARD_QA')));
  result.checks.push('Native Stop withdraws and persists two follow-ups without running them. Remove discards a recovered row; Run next sends the other once. Busy extension commands retain the original draft.');
  result.checks.push('Native omp asks permission before a tool continues. Archive is disabled during approval. After denial, /stop interrupts a real stream; /help and the rejected busy /model have no provider side effect.');

  const ompRow = row('OMP_STREAM_QA');
  const codexRow = row('Saved session 2');
  await sessionMenu(codexRow, codexMenu('Pin session')); click(menuItem(2));
  await wait(() => tree(role('item'))[0]?.title === 'Saved session 2' && tree(codexRow + ' ' + pinMark).length, 'Codex pin');
  await sessionMenu(ompRow, ompMenu('Pin session')); click(menuItem(1));
  await wait(() => flags(native.id).pinned === true, 'omp pin persisted');
  refreshSidebar();
  await sessionMenu(ompRow, ompMenu('Unpin session')); click(menuItem(1));
  await wait(() => flags(native.id).pinned === false, 'omp unpin persisted');
  refreshSidebar();
  await wait(() => !tree(ompRow + ' ' + pinMark).length, 'omp pin marker removed');
  await sessionMenu(ompRow, ompMenu('Pin session')); click(menuItem(1));
  await wait(() => flags(native.id).pinned === true, 'omp repin persisted');
  refreshSidebar();
  await wait(() => tree(role('item')).slice(0, 2).map(node => node.title).sort().join(',') === 'OMP_STREAM_QA,Saved session 2', 'mixed pins sort first');
  for (const target of [codexRow, ompRow]) {
    const icon = target + ' ' + pinMark;
    const [glyph] = tree(icon + ' > svg.ico');
    assert(glyph, 'Tern renders the native pin SVG');
    assert.equal(tree(icon + '.sf-act').length, 0, 'indicator has no action');
    const [mark] = tree(icon);
    const [title] = tree(target + ' ' + role('title'));
    assert.deepEqual(mark.rect.slice(2), [12, 12]);
    assert.deepEqual(glyph.rect.slice(2), [12, 12]);
    assert(mark.rect[0] >= title.rect[0] + title.rect[2] - 1, 'pin sits to the right of the title');
  }
  shot('mixed-pin-marks');
  type('Keep this omp draft');
  await waitText(userText, 'Keep this omp draft');
  refreshSidebar();
  await archiveBlocked(ompRow, ompMenu('Unpin session'));
  clear();
  await wait(() => !text(userText).includes('Keep this omp draft'), 'draft cleared');
  refreshSidebar();
  await sessionMenu(ompRow, ompMenu('Unpin session'), false);
  shot('omp-session-menu');
  click(menuItem(2));
  await wait(() => flags(native.id).archived, 'omp archive persisted');
  refreshSidebar();
  await wait(() => !tree(ompRow).length, 'archived and hidden');
  assert.equal(flags(native.id).pinned, true);
  assert(existsSync(native.file));
  assertPane('after-archive', codex);
  const archivedToggle = 'button[aria-label="Archived omp sessions"]';
  click(archivedToggle);
  await wait(() => tree(role('restore')).length, 'archive drawer');
  shot('omp-archive');
  result.checks.push('omp pin/unpin sorts with Codex pins. Draft, busy and approval block archival. Archival switches in the same pane, hides the row and preserves its file and pin.');

  await select('Saved session 1');
  const baseline = entries().map(item => item.id).sort();
  unlinkSync(selectedBinary);
  await choose('omp', role('new') + '[aria-label="New session"]');
  await wait(() => text(role('note')).includes('omp was not found'), 'missing executable');
  assertPane('omp-missing', codex);
  assert(text(userText).includes('Unsent Codex draft'));
  writeFileSync(selectedBinary, '#!/bin/sh\nexit 27\n', { mode: 0o700 });
  await choose('omp', role('new') + '[aria-label="New session"]');
  await wait(() => text(role('note')).includes('omp exited (27)'), 'real startup exit');
  assertPane('omp-start-failed', codex);
  shot('omp-start-failed');
  assert.deepEqual(entries().map(item => item.id).sort(), baseline);
  installOmp();
  result.checks.push('Missing and failing omp executables preserve the original surface, Codex draft and real session index.');

  async function invoke(args, cold = false) {
    const child = spawn(bun, [...entry.slice(1), '--agent', 'omp', ...args], {
      cwd, env: { ...env, QA_RELAY_COLD: cold ? '1' : '0' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error('CLI timed out')); }, 44000);
      child.once('error', reject); child.once('close', value => { clearTimeout(timer); resolve(value); });
    });
    assert.equal(code, 0, stderr);
    return stdout.trim();
  }

  assert.equal(await invoke(['--resume', legacyId]), 'omp session ID verified: ' + legacyId);
  refreshSidebar();
  await wait(() => tree(selected + '[title="Legacy omp"]').length, 'legacy exact ID on open host');
  assertPane('cli-legacy-resume', codex);
  const newCli = await invoke([]);
  assert.match(newCli, /^omp session ID verified: [a-z0-9-]+$/);
  refreshSidebar();
  await wait(() => tree(selected + '[title="New omp session"]').length, 'CLI new on open host');
  assertPane('cli-warm-new', codex);
  result.checks.push('Warm CLI --agent omp and --resume reuse the open codex-tern pane. The legacy record reopens its original native ID.');

  // Close only this private client. Relay a cold launcher invocation to the
  // separately owned renderer because Tern's launcher cannot attach to serve.
  captureOwned();
  say('/quit');
  await wait(() => !tree(input).length, 'original host exited');
  await wait(() => !existsSync(projectSocket), 'original project endpoint closed');
  assert(socketOwned(server, control));
  assert.equal(await invoke(['--resume', legacyId], true), 'omp session ID verified: ' + legacyId);
  await wait(() => tree(input).length && tree(archivedToggle).length, 'cold host opened and archived flag persisted');
  const restarted = identity('cli-cold');
  assert.equal(restarted.surface.role, 'codex-tern');
  const relayCommands = readFileSync(join(out, 'cli-transport.jsonl'), 'utf8').trim().split('\n');
  assert.deepEqual(relayCommands, ['focus ' + codex.pane, 'focus ' + codex.pane, '-e']);
  assert.equal(restarted.panes.filter(p => p.tab === restarted.info.tab).length, codex.panes.filter(p => p.tab === codex.info.tab).length);
  assert(!tree(ompRow).length);
  assert.equal(tree(codexRow + ' ' + pinMark).length, 1, 'Codex pin restored after restarting the client');
  click(archivedToggle);
  await wait(() => tree(role('restore')).length, 'archived row on restarted runtime');
  click(role('restore'));
  await wait(() => flags(native.id).pinned && !flags(native.id).archived, 'restored flags persisted');
  refreshSidebar();
  await wait(() => tree(ompRow + ' ' + pinMark).length, 'restored original row and omp pin');
  await sessionMenu(ompRow, ompMenu('Unpin session')); key('Escape');
  assert.equal(await invoke(['--resume', native.id]), 'omp session ID verified: ' + native.id);
  await wait(() => text(assistant + ' *').includes('OMP_PERSISTED_FINAL'), 'rehydrated original messages after restart');
  assertPane('restored-native-id', restarted);
  shot('omp-restored');
  await select('Saved session 1');
  await wait(() => text(userText).includes('Unsent Codex draft'), 'persisted Codex draft');
  await sessionMenu(codexRow, codexMenu('Unpin session')); click(menuItem(2));
  await wait(() => !tree(codexRow + ' ' + pinMark).length, 'Codex pin marker removed');
  await sessionMenu(codexRow, codexMenu('Pin session')); click(menuItem(3));
  await wait(() => !tree(row('Saved session 2')).length, 'Codex archive');
  result.checks.push('A cold CLI invocation creates one normal chat pane. After reopening the runtime, omp remains archived and pinned, restores its original ID and transcript, and Codex draft recovery, pin and archive still work.');
  clear(); say('/exit');
  await wait(() => !tree(input).length && !existsSync(projectSocket), 'Codex /exit closes only this host');
  assert(socketOwned(server, control));
  result.checks.push('The native /quit alias and /exit each close the current client and its project endpoint before the offscreen renderer and private daemon are cleaned up.');

  // The SDK template loader is separate from the RPC command catalog. Verify
  // the actual raw prompt behavior without relaxing the Tern composer guard.
  const direct = spawn(selectedBinary, ['--mode', 'rpc', '--no-pty', '--no-title', '--allow-home', '--cwd', cwd, '--no-session'],
    { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
  children.push(direct);
  const directFrames = [];
  createInterface({ input: direct.stdout }).on('line', line => directFrames.push(JSON.parse(line)));
  const writeDirect = frame => direct.stdin.write(JSON.stringify(frame) + '\n');
  const directResponse = id => directFrames.find(frame => frame.type === 'response' && frame.id === id);
  writeDirect({ type: 'prompt', id: 'sdk-template', message: '/qa-sdk-template "direct probe"' });
  await wait(() => directFrames.some(frame => frame.type === 'prompt_result' && frame.id === 'sdk-template'), 'raw SDK template prompt');
  const templateReceipt = directFrames.find(frame => frame.type === 'prompt_result' && frame.id === 'sdk-template');
  assert.equal(templateReceipt.status, 'completed');
  assert(modelRequests.at(-1)?.prompt?.includes('QA_SDK_TEMPLATE_EXPANDED direct probe'));
  const templateRequest = modelRequests.at(-1);
  writeDirect({ type: 'prompt', id: 'raw-hold', message: 'OMP_RAW_HOLD_QA' });
  await wait(() => modelRequests.at(-1)?.prompt?.includes('OMP_RAW_HOLD_QA'), 'held raw RPC turn');
  const heldRequests = modelRequests.length;
  writeDirect({ type: 'steer', id: 'raw-steer', message: 'OMP_RAW_STEER_QA' });
  writeDirect({ type: 'follow_up', id: 'raw-follow', message: 'OMP_RAW_FOLLOW_QA' });
  await wait(() => directResponse('raw-steer') && directResponse('raw-follow'), 'direct queue acknowledgements');
  assert(directResponse('raw-steer').success && directResponse('raw-follow').success);
  writeDirect({ type: 'get_state', id: 'raw-queue-state' });
  const rawState = await wait(() => directResponse('raw-queue-state')?.data, 'raw queue snapshot');
  assert.deepEqual(rawState.queuedMessages.steering, ['OMP_RAW_STEER_QA']);
  assert.deepEqual(rawState.queuedMessages.followUp, ['OMP_RAW_FOLLOW_QA']);
  assert.equal(modelRequests.length, heldRequests);
  releaseRaw = true;
  await wait(() => modelRequests.at(-1)?.prompt?.includes('OMP_RAW_FOLLOW_QA'), 'raw native follow-up delivery');
  assert(modelRequests[heldRequests]?.prompt?.includes('OMP_RAW_STEER_QA'));
  result.queueEvidence.raw = { snapshot: rawState.queuedMessages,
    events: directFrames.filter(frame => frame.type === 'queue_update'),
    acknowledgements: [directResponse('raw-steer'), directResponse('raw-follow')] };
  result.checks.push('Direct stock RPC steer and follow_up also populate the respective queues of a held run and reach the model in the expected order.');
  direct.stdin.end();
  await wait(() => direct.exitCode !== null, 'template probe exit');
  assert.equal(direct.exitCode, 0);
  writeFileSync(join(out, 'sdk-template-receipt.json'), JSON.stringify({
    catalogListed: false, receipt: templateReceipt, request: templateRequest,
  }, null, 2));
  result.checks.push('A separate raw JSONL prompt expands an SDK template from .omp/prompts. This template is absent from get_available_commands, so Tern leaves it out of discovery.');
} catch (error) {
  result.errors.push(error.stack ?? String(error));
  if (ready) try {
    shot('diagnostic');
    result.diagnostic = identity('diagnostic');
    result.tree = tree('[data-surface]');
  } catch { /* The initial error remains the primary result. */ }
} finally {
  const modelUrl = model?.url;
  await model?.stop(true);
  result.modelEndpointReleased = !modelUrl || await fetch(modelUrl, { signal: AbortSignal.timeout(1500) }).then(() => false, () => true);
  result.modelRequests = modelRequests;
  result.skillDescriptionRequests = skillDescriptionRequests;
  captureOwned();
  if (ready) try { ctl('quit'); } catch { /* Kill only processes started by this test. */ }
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    await delay(250);
    const rows = processes();
    for (const p of [...owned.values()].reverse()) if (rows.some(row => same(p, row))) {
      try { process.kill(p.pid, signal); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
  await delay(200);
  result.remaining = processes().filter(p => same(owned.get(p.pid), p));
  result.preExistingTernUnchanged = before.filter(p => p.command === tern).every(p => processes().some(row => same(row, p)));
  const endpoints = [control, socket, socket + '.lock', projectSocket];
  for (const path of endpoints) if (!result.remaining.length && existsSync(path)) unlinkSync(path);
  result.endpointsRemaining = endpoints.filter(existsSync);
  result.ok = !result.errors.length && !result.remaining.length && !result.endpointsRemaining.length && result.modelEndpointReleased && result.preExistingTernUnchanged;
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ out, ok: result.ok, checks: result.checks, errors: result.errors, remaining: result.remaining }));
}
if (!result.ok) process.exitCode = 1;
