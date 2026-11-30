// Private native traffic-light component preview only; the exact production view and CSS are used.
// It does not claim to exercise the window plugin's offscreen timer/event loop.
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, openSync, closeSync, statSync, unlinkSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { prepareTernQaConfig } from './qa-tern-config.mjs';
const root = resolve(import.meta.dirname, '..'), out = mkdtempSync('/private/tmp/ct-session-traffic-');
const config = resolve(out, 'config'), control = resolve(out, 'control.sock'), home = resolve(out, 'home');
const tern = '/Applications/Tern.app/Contents/MacOS/tern';
await prepareTernQaConfig(config); await mkdir(resolve(config, 'plugins'), { recursive: true });
await mkdir(home);
await writeFile(resolve(config, 'plugins/codex-tern.path'), resolve(root, 'tern-plugin'));
const env = { HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/bash', LANG: 'en_US.UTF-8',
  TERN_CONFIG_DIR: config, TERN_DAEMON_SOCKET: resolve(out, 'daemon.sock'), STENCIL_LOG_DIR: resolve(out, 'logs'),
  XDG_CACHE_HOME: resolve(out, 'cache'), XDG_STATE_HOME: resolve(out, 'state'), WB_DATA_DIR: resolve(out, 'workbench'), CODEX_TERN_WEIXIN_DISABLE: '1' };
const fd = openSync(resolve(out, 'tern.log'), 'w');
const daemon = spawn(tern, ['daemon', '--socket', env.TERN_DAEMON_SOCKET], { cwd: out, env, stdio: ['ignore', fd, fd] });
let server; const passed = [], screenshots = [], limitations = [];
const pause = ms => new Promise(r => setTimeout(r, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
function owns(child, path) {
  if (!child || !existsSync(path) || !statSync(path).isSocket()) return false;
  return execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(child.pid), '-U', '-Fn'],
    { encoding: 'utf8', timeout: 2000 }).split('\n').some(line => line === 'n' + path || line.startsWith('n' + path + ' '));
}
function ctl(command) {
  assert(owns(server, control), 'private renderer');
  const r = JSON.parse(execFileSync(tern, ['ctl', '--control', control, command], { cwd: out, env, encoding: 'utf8', timeout: 8000, maxBuffer: 4 * 1024 * 1024 }));
  if (!r.ok) throw Error(`${command.slice(0,80)}: ${r.error}`); return r;
}
const tree = sel => ctl(`tree ${sel}`).nodes ?? [];
async function wait(fn, label) { for (let i = 0; i < 60; i++) { if (fn()) return; await pause(100); } throw Error(`Isolated environment unavailable: ${label}`); }
const shot = name => { const r = ctl(`shot ${name}`); screenshots.push(r); return r; };
const layers = async shot => (JSON.parse(await readFile(shot.layout, 'utf8')).elements ?? [])
  .filter(e => /ct-session-traffic/.test(e.path)).map(e => ({
    path: e.path.split('>').at(-1), opacity: Number(e.opacity), background: e.backgroundColor, rect: e.rect,
  }));
try {
  await wait(() => owns(daemon, env.TERN_DAEMON_SOCKET), 'private daemon');
  server = spawn(tern, ['serve', '--control', control, '--out', out, '--cwd', out], { cwd: out, env, stdio: ['ignore', fd, fd] });
  await wait(() => owns(server, control), 'private offscreen renderer');
  const source = await readFile(resolve(root, 'tern-plugin/window.luau'), 'utf8');
  const viewSource = await readFile(resolve(root, 'tern-plugin/sessions-view.luau'), 'utf8');
  const view = viewSource.slice(viewSource.indexOf('return function(')).replace('return function(', 'local function view(');
  assert.ok(view, 'load exact production view');
  const traffic = await readFile(resolve(root, 'tern-plugin/traffic-light.luau'), 'utf8');
  const translations = await readFile(resolve(root, 'tern-plugin/i18n.luau'), 'utf8');
  const base = { locked: false, canArchive: true, pinned: false, time: '固定状态预览', running: false, waiting: false, permission: false, completed: false, failed: false };
  const snapshot = { cwd: '单灯预览（合成数据）', current: 'read', canSwitch: true, connected: true,
    archiveProtocol: 1, pinProtocol: 1, language: 'zh-CN', rows: [
      { ...base, id: 'working', title: '核查 pre01 发布准备', running: true },
      { ...base, id: 'waiting', title: '等待用户回答 · 黄灯', waiting: true, running: true },
      { ...base, id: 'permission', title: '等待权限确认 · 红灯', waiting: true, permission: true, running: true },
      { ...base, id: 'complete', title: '任务完成 · 尚未读取结果', completed: true, pinned: true },
      { ...base, id: 'failed', title: 'Short title', failed: true },
      { ...base, id: 'read', title: '短标题', source: 'omp' },
      { ...base, id: 'locked', title: '其他客户端占用 · 灰灯', locked: true, running: true },
      { ...base, id: 'long', title: '长标题：配置远程仓库并核验状态，确认窄侧栏依旧显示完整的会话状态', running: true },
    ] };
  const prefix = `local translate=(function()\n${translations}\nend)()\nlocal traffic=(function()\n${traffic}\nend)()\n${view}`;
  const code = `${prefix}\nlocal s=tern.json.decode(${JSON.stringify(JSON.stringify(snapshot))})\nlocal original=cx.session:focused()\nlocal p=cx.canvas:open({title="单灯预览（合成数据）", view=view(s,nil,nil),about="codex-tern.traffic-preview/v1",how="beside",focus=true})\nif p and original then cx.layout:close(original) end\nreturn p`;
  const render = async () => {
    const code = `${prefix}\nlocal s=tern.json.decode(${JSON.stringify(JSON.stringify(snapshot))})\nfor _,p in cx.canvas:list() do if p.about=="codex-tern.traffic-preview/v1" then cx.canvas:set(p.pane,{view=view(s,nil,nil)}) end end`;
    ctl(`carly lua ${JSON.stringify(code)}`);
    await wait(() => tree('.ct-session-working').length === snapshot.rows.filter(r => r.running && !r.waiting && !r.locked).length, 'snapshot frame');
  };
  ctl('resize 580 420');
  const cssResult = ctl('css codex-traffic-preview '+resolve(root, 'tern-plugin/sessions.css'));
  assert.deepEqual(cssResult.errors ?? [], [], 'sidebar CSS must compile');
  ctl(`carly lua ${JSON.stringify(code)}`);
  ctl('wait 6000');
  await wait(() => tree('[data-role="codex-tern.sessions.item"]').length === 8, 'production component preview');
  const rows = tree('[data-role="codex-tern.sessions.item"]');
  assert.ok(rows.every(n => n.rect[3] <= 34), 'compact row heights');
  assert.equal(tree('.ct-session-traffic').length, 8);
  assert.equal(tree('.ct-lamp').length, 0, 'no old three-lamp children');
  assert.equal(tree('[data-role="codex-tern.sessions.item"] button').length, 0);
  assert.ok(tree('.ct-session-traffic').every(n => n.rect[2] === 8 && n.rect[3] === 8), 'one compact circular light per row');
  const semantics = `local traffic=(function()\n${traffic}\nend)()\nlocal s={current="current"}\nassert(traffic.status(s,{id="other",locked=true,running=true})=="off")\nassert(traffic.status(s,{id="current",locked=true,running=true})=="working")\nassert(traffic.status(s,{running=true,completed=true})=="working","reading must not clear running")\nassert(traffic.status(s,{waiting=true,running=true})=="waiting")\nassert(traffic.status(s,{waiting=true,permission=true,running=true})=="permission")\nassert(traffic.status(s,{failed=true,completed=true})=="failed")\nassert(traffic.status(s,{completed=true})=="completed")\nassert(traffic.status(s,{})=="off")`;
  ctl(`carly lua ${JSON.stringify(semantics)}`);
  const accessibility = `${prefix}\nlocal s=tern.json.decode(${JSON.stringify(JSON.stringify(snapshot))})\nlocal v=view(s,nil,nil)\nfor i,item in s.rows do local light; for _,node in v.c[i+2].c[1].c do if node.p.role=="codex-tern.sessions.traffic" then light=node; break end end; assert(light); assert(light.p.aria and light.p.aria==light.p.title and light.p.attrs.role=="img"); assert(light.c==nil) end`;
  ctl(`carly lua ${JSON.stringify(accessibility)}`);
  assert.doesNotMatch(source, /light_timer|light_due|sync_lights|traffic\.lit|traffic\.next_delay/);
  assert.doesNotMatch(traffic, /tern\.now|timer|period|next_delay|function traffic\.lit/);
  const css = await readFile(resolve(root, 'tern-plugin/sessions.css'), 'utf8');
  const lightCss = css.slice(css.indexOf('.ct-session-traffic {'), css.indexOf('.sf.sf-el[data-role="codex-tern.sessions.refresh"]'));
  assert.doesNotMatch(lightCss, /@keyframes|ct-session-lit|ct-lamp/);
  assert.match(lightCss, /animation: none; transition: none;/);
  passed.push('snapshot priority, running/read overlap, locked rows, tooltip and accessible names preserved; no light scheduler or phase logic');
  ctl('appearance dark'); ctl('reduce-motion off');
  const first = shot('single-light-dark');
  const colors = {working:'rgb(0, 200, 255)',completed:'rgb(53, 199, 111)',waiting:'rgb(245, 197, 66)',permission:'rgb(239, 68, 68)',failed:'rgb(239, 68, 68)',off:'rgb(69, 75, 78)'};
  const firstLayers = await layers(first);
  assert.equal(firstLayers.length, 8);
  for (const [status,color] of Object.entries(colors)) {
    const lights = firstLayers.filter(e => e.path.includes('ct-session-'+status));
    assert.ok(lights.length > 0 && lights.every(e => e.background===color && e.opacity===1), status+' steady color');
  }
  await pause(1100);
  const later = shot('single-light-later');
  assert.deepEqual(await layers(later), firstLayers, 'unchanged snapshot stays steady without re-render');
  snapshot.rows.push({...base,id:'late-working',source:'omp',title:'A long English session title that exceeds the available width of the narrow sidebar',running:true});
  await render(); shot('single-light-updated');
  assert.equal(tree('.ct-session-working').length,3);
  passed.push('native single 8x8 lights render all six colors/states steadily; a real snapshot change adds one working light');
  ctl('appearance light'); shot('single-light-light');
  ctl('reduce-motion on'); shot('single-light-reduced-motion');
  ctl('appearance dark'); ctl('resize 245 420'); ctl('wait 6000'); shot('traffic-narrow');
  const narrowRows = tree('[data-role="codex-tern.sessions.item"]');
  const labels = tree('[data-role="codex-tern.sessions.label"]');
  const titles = tree('[data-role="codex-tern.sessions.title"]');
  const sources = tree('[data-role="codex-tern.sessions.source"]');
  const lamps = tree('.ct-session-traffic');
  const right = n => n.rect[0] + n.rect[2];
  assert(narrowRows.every(n => n.rect[3] <= 34 && n.rect[0] === narrowRows[0].rect[0] && n.rect[2] === narrowRows[0].rect[2]), 'compact, aligned rows');
  for (const [i, item] of snapshot.rows.entries()) {
    assert.equal(narrowRows[i].title, item.title);
    assert(titles[i].title.startsWith(item.title + '\n'));
    assert.equal(tree('[data-role="codex-tern.sessions.item"][aria-label^=' + JSON.stringify(item.title + ' · ') + ']').length, 1);
    assert(sources[i].rect[0] < lamps[i].rect[0] && lamps[i].rect[0] < labels[i].rect[0]);
    assert(labels[i].rect[3] <= 24 && right(labels[i]) <= right(titles[i]) + 1);
    if (!item.locked && !item.pinned) assert(Math.abs(right(titles[i]) - (right(narrowRows[i]) - 4)) <= 1, 'title uses the trailing width');
    if (item.pinned) {
      const [pin] = tree('[data-role="codex-tern.sessions.pin-mark"]');
      assert(pin && right(titles[i]) <= pin.rect[0] + 1 && right(pin) <= right(narrowRows[i]), 'the pin follows the title inside the row');
    }
    if (['read', 'failed'].includes(item.id)) assert.equal(labels[i].text, item.title);
    if (['long', 'late-working'].includes(item.id)) {
      assert(labels[i].text.endsWith('…') && labels[i].text !== item.title, 'native ellipsis with full title in tooltip');
    }
  }
  passed.push('narrow rows align with their engine icons and lamps, keep short titles and truncate long English and Chinese titles in one line');
  await writeFile(resolve(out, 'tree.json'), JSON.stringify(ctl('tree'), null, 2));
  limitations.push('This is a labelled component preview from production Luau/CSS; sidebar timer initialization and owner pointer routing are separate from this test.');
} catch (error) {
  limitations.push(error.message); try { shot('failed'); await writeFile(resolve(out, 'failed-tree.json'), JSON.stringify(ctl('tree'), null, 2)); } catch {}
  throw error;
} finally {
  try { ctl('quit'); } catch { server?.kill('SIGTERM'); }
  daemon.kill('SIGTERM'); closeSync(fd);
  const ownedPids = [daemon.pid, server?.pid].filter(Boolean);
  for (let i = 0; i < 30 && ownedPids.some(alive); i++) await pause(100);
  for (const pid of ownedPids.filter(alive)) process.kill(pid, 'SIGTERM'); await pause(150);
  const remainingPids = ownedPids.filter(alive);
  const endpoints = [control, env.TERN_DAEMON_SOCKET, env.TERN_DAEMON_SOCKET + '.lock'];
  for (const path of endpoints) if (!remainingPids.length && existsSync(path)) unlinkSync(path);
  const endpointsRemaining = endpoints.filter(existsSync);
  await writeFile(resolve(out, 'results.json'), JSON.stringify({ passed, screenshots, limitations, ownedPids, remainingPids, endpointsRemaining }, null, 2));
  console.log(`ARTIFACTS ${out}`); assert.deepEqual(remainingPids, []); assert.deepEqual(endpointsRemaining, []);
}
