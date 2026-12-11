import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, openSync, writeSync, closeSync, truncateSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { Store } from '../src/daemon/store';
import { AgentPlugins } from '../src/daemon/plugins';
import { DaemonServer } from '../src/daemon/server';
import { DaemonConnection } from '../src/main/connection';
import { agentDefinitionSchema, DEFAULT_SETTINGS, requestSchema, type AgentDefinition, type History, type NativeHistoryPage, type Project, type Session, type State } from '../src/shared/protocol';

function setup(t: any) {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'berth plugins 中文 '));
  return folder;
}
function adapter(folder: string, body: string): AgentDefinition {
  const file = path.join(folder, 'plugin.cjs');
  writeFileSync(file, `let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>input+=s);process.stdin.on('end',async()=>{const r=JSON.parse(input);${body}});`);
  return { id: 'agent:67c082df-af5a-4b4c-8b0a-174f0598315c', name: '插件', command: 'echo AGENT_READY', resumeCommand: '', plugin: { executable: process.execPath, args: [file], history: true, resume: true } };
}
const session = { id: '1234', title: '中文会话', agent: 'custom', command: 'echo AGENT_READY', nativeSessionId: 'native-123' } as Session;
const valid = `process.stdout.write(JSON.stringify({version:1,cwd:r.projectPath,nativeSessionId:'native-123',messages:[{role:'user',text:'你好🙂'},{role:'assistant',text:r.session.title}],warnings:[]}));`;

test('multiple Agent types persist with stable IDs and preserve legacy custom settings, sessions and runs', t => {
  const folder = setup(t); let store = new Store(folder); t.after(() => { store.close(); rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const project = store.createProject('项目', folder);
  const legacy = store.createSession(project.id, '旧会话', 'custom', 'echo LEGACY');
  const run = store.createRun(legacy.id, 'echo LEGACY', 80, 24); store.finish(run.id, 'stopped', 0, null, 'LEGACY', 1, 80, 24);
  store.saveSettings({ ...DEFAULT_SETTINGS, defaultAgent: 'custom', defaultCommand: 'echo OLD_DEFAULT' });
  const a = store.saveAgent({ name: 'Alpha', command: 'echo ALPHA', resumeCommand: 'alpha --session {sessionId}', plugin: null });
  const b = store.saveAgent({ name: 'Beta', command: 'echo BETA', resumeCommand: '', plugin: null });
  const saved = store.createSession(project.id, 'Alpha 会话', a.id, '');
  assert.equal(saved.command, 'echo ALPHA');
  store.saveAgent({ name: 'Alpha renamed', command: 'echo NEXT', resumeCommand: a.resumeCommand, plugin: null }, a.id);
  store.close(); store = new Store(folder);
  assert.equal(store.state().agents!.length, 2);
  assert.equal(store.agent(a.id).name, 'Alpha renamed');
  assert.equal(store.agent(b.id).command, 'echo BETA');
  assert.equal(store.session(saved.id).command, 'echo ALPHA');
  assert.equal(store.session(legacy.id).command, 'echo LEGACY');
  assert.equal(store.session(legacy.id).latestRun!.id, run.id);
  assert.equal(store.settings().defaultCommand, 'echo OLD_DEFAULT');
});

test('Agent definitions enforce naming, reference protection and independent session commands', t => {
  const folder = setup(t); let store = new Store(folder); t.after(() => { store.close(); rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const p = store.createProject('项目', folder);
  const a = store.saveAgent({ name: 'Alpha', command: 'echo ALPHA', resumeCommand: '', plugin: null });
  const b = store.saveAgent({ name: 'Beta', command: 'echo BETA', resumeCommand: '', plugin: null });
  assert.throws(() => store.saveAgent({ name: 'alpha', command: 'x', resumeCommand: '', plugin: null }), /名称/);
  const s = store.createSession(p.id, '保留', a.id, 'echo OVERRIDE');
  store.saveHistory(s.id, { nativeSessionId: 'native-123', path: null, messages: [], warnings: [] });
  store.saveAgent({ name: 'Renamed', command: 'echo NEW', resumeCommand: '', plugin: null }, a.id);
  assert.equal(store.session(s.id).command, 'echo OVERRIDE');
  assert.equal(store.createSession(p.id, '新的', a.id, '').command, 'echo NEW');
  assert.throws(() => store.deleteAgent(a.id), /会话/);
  store.saveSettings({ ...DEFAULT_SETTINGS, defaultAgent: b.id });
  assert.throws(() => store.deleteAgent(b.id), /默认/);
  store.updateSession(s.id, '保留', b.id, '', null);
  assert.equal(store.session(s.id).nativeSessionId, null);
  assert.throws(() => store.createSession(p.id, '不存在', 'agent:67c082df-af5a-4b4c-8b0a-174f0598315c', ''), /不存在/);
  store.close(); store = new Store(folder);
  assert.equal(store.agent(a.id).name, 'Renamed');
  assert.equal(store.settings().defaultAgent, b.id);
  assert.equal(store.state().agents!.length, 2);
  store.saveSettings(DEFAULT_SETTINGS);
  store.deleteSession(s.id); store.deleteAgent(b.id);
  assert.equal(store.state().agents!.length, 1);
});

test('Agent protocol accepts stable custom IDs and rejects multiline commands and invalid resume tokens', () => {
  const id = '67c082df-af5a-4b4c-8b0a-174f0598315c';
  assert.ok(requestSchema.safeParse({ id, method: 'createSession', params: { projectId: id, title: '会话', agent: 'agent:' + id, command: '' } }).success);
  assert.ok(!requestSchema.safeParse({ id, method: 'createSession', params: { projectId: id, title: '会话', agent: 'unknown', command: '' } }).success);
  assert.ok(!agentDefinitionSchema.safeParse({ name: '类型', command: 'a\nb' }).success);
  assert.ok(!agentDefinitionSchema.safeParse({ name: '类型', command: 'a', resumeCommand: 'a {cwd}' }).success);
  assert.ok(!agentDefinitionSchema.safeParse({ name: '类型', command: 'a', resumeCommand: 'a' }).success);
  assert.equal(agentDefinitionSchema.parse({ name: '类型', command: 'a', resumeCommand: '  ' }).resumeCommand, '');
});

test('history plugin receives session context, preserves Unicode and validates directory and native identity', async t => {
  const folder = setup(t); const plugins = new AgentPlugins(); t.after(async () => { await plugins.close(); rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const a = adapter(folder, valid);
  const h = await plugins.history(a, session, folder, null);
  assert.deepEqual(h.messages.map(item => item.text), ['你好🙂', '中文会话']); assert.equal(h.path, null);
  await assert.rejects(plugins.history(a, { ...session, nativeSessionId: 'another' }, folder, null), /会话 ID/);
  adapter(folder, valid.replace('cwd:r.projectPath', "cwd:r.projectPath+'other'"));
  await assert.rejects(plugins.history(a, session, folder, null), /工作目录/);
});

test('plugin import preserves selected path, refresh uses linked identity, and recent text stays bounded', async t => {
  const folder = setup(t); const plugins = new AgentPlugins(); t.after(async () => { await plugins.close(); rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const file = path.join(folder, '历史.jsonl'); writeFileSync(file, JSON.stringify({ text: 'x'.repeat(17 * 1024 * 1024) }));
  const a = adapter(folder, `process.stdout.write(JSON.stringify({version:1,cwd:r.projectPath,path:'ignored',nativeSessionId:'native-123',messages:Array.from({length:20},(_,i)=>({role:'assistant',text:String(i)+'x'.repeat(32000)}))}));`);
  const h = await plugins.history(a, session, folder, file);
  assert.equal(h.path, await realpath(file)); assert.equal(h.messages.length, 16); assert.ok(h.warnings.some(item => item.includes('512 KiB')));
  assert.ok(h.messages.at(-1)!.text.startsWith('19'));
});

test('the JSON adapter discovers, imports and refreshes a 128 MiB transcript through daemon RPC', { timeout: 60000 }, async t => {
  const folder = setup(t);
  const server = new DaemonServer(path.join(folder, 'data'));
  const c = await DaemonConnection.open(await server.listen(), () => {});
  t.after(async () => { c.close(); await server.close(); rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  const project = await c.rpc<Project>('createProject', { name: 'JSON adapter fixture', path: await realpath(folder) });
  const directory = path.join(folder, 'agent-sessions');
  mkdirSync(directory);
  writeFileSync(path.join(folder, 'agent-session.json'), JSON.stringify({
    cwd: project.path, nativeSessionId: 'small-record', messages: [],
  }));
  const oversized = path.join(directory, 'a-oversized.json');
  writeFileSync(oversized, '');
  const size = 128 * 1024 * 1024;
  truncateSync(oversized, size + 1);

  const file = path.join(directory, 'z-对话.json');
  const prefix = Buffer.from('{"cwd":' + JSON.stringify(project.path) + ',"nativeSessionId":"large-record",');
  const suffix = Buffer.from('"messages":[{"role":"user","text":"第一条🙂"},{"role":"assistant","text":"文件尾部"}]}');
  const padding = Buffer.alloc(1024 * 1024, 32);
  const fd = openSync(file, 'w');
  try {
    // Pad before the messages so they are only visible after reading the end of the file.
    writeSync(fd, prefix);
    for (let left = size - prefix.length - suffix.length; left > 0; left -= padding.length) writeSync(fd, padding.subarray(0, left));
    writeSync(fd, suffix);
  } finally { closeSync(fd); }

  const pluginId = 'fixture.large-transcript';
  const pluginFolder = path.join(folder, 'adapter');
  mkdirSync(pluginFolder);
  writeFileSync(path.join(pluginFolder, 'agentberth.extension.json'), JSON.stringify({
    apiVersion: 1, id: pluginId, name: 'Transcript fixture', kind: 'agent', version: '1.0.0', entry: 'index.cjs', dependencies: ['agents'],
  }));
  writeFileSync(path.join(pluginFolder, 'index.cjs'), `exports.apply = ctx => ctx.berth.agent({
    id: 'main', definition: { name: 'Transcript fixture', command: 'my-agent', plugin: {
      executable: require('node:path').join(__dirname, 'history.cjs'), runtime: 'node', args: [], history: true, list: true, resume: true,
    } },
  });`);
  const reader = path.join(pluginFolder, 'history.cjs');
  const template = readFileSync(path.resolve('examples/plugin-template/plugin.cjs'), 'utf8');
  writeFileSync(reader, template.replace('MAX_TRANSCRIPT_MIB = 128', 'MAX_TRANSCRIPT_MIB = 16'));
  await c.rpc('extensions', { request: { action: 'install', path: pluginFolder, development: true } });
  const agent = (await c.rpc<State>('state')).agents!.find(item => item.name === 'Transcript fixture');
  assert.ok(agent);
  const local = await c.rpc<Session>('createSession', { projectId: project.id, title: 'Large transcript', agent: agent.id, command: '' });
  const query = { sessionId: local.id };
  await assert.rejects(c.rpc('importHistory', { ...query, path: file }), /at most 16 MiB/);
  writeFileSync(reader, template);
  await c.rpc('extensions', { request: { action: 'reload', id: pluginId } });
  assert.equal((await c.rpc<State>('state')).agents!.find(item => item.name === 'Transcript fixture')?.id, agent.id);
  const found = await c.rpc<NativeHistoryPage>('discoverNativeHistories', query);
  assert.deepEqual(found.items.map(item => item.nativeSessionId).sort(), ['large-record', 'small-record']);
  assert.equal(found.warnings.length, 1, 'The oversized file must be skipped without hiding later entries');

  const imported = await c.rpc<History>('importHistory', { ...query, path: file });
  assert.equal(imported.path, await realpath(file));
  assert.equal(imported.nativeSessionId, 'large-record');
  assert.deepEqual(imported.messages.map(item => item.text), ['第一条🙂', '文件尾部']);
  assert.deepEqual(await c.rpc<History>('refreshHistory', query), imported);
  await assert.rejects(c.rpc('importHistory', { ...query, path: oversized }), /at most 128 MiB/);
  assert.deepEqual(await c.rpc<History>('history', query), imported);
});

test('resume plugin and template validate IDs and cannot return multiline commands', async t => {
  const folder = setup(t); const plugins = new AgentPlugins(); t.after(async () => { await plugins.close(); rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const a = adapter(folder, `process.stdout.write(JSON.stringify({version:1,command:r.session.command+' --resume '+r.session.nativeSessionId}));`);
  assert.equal(await plugins.resume(a, session, folder), 'echo AGENT_READY --resume native-123');
  assert.equal(await plugins.resume({ ...a, plugin: null, resumeCommand: 'agent --id {sessionId}' }, session, folder), 'agent --id native-123');
  await assert.rejects(plugins.resume(a, { ...session, nativeSessionId: 'x; injected' }, folder), /有效/);
  adapter(folder, `process.stdout.write(JSON.stringify({version:1,command:'echo bad\\nnext'}));`);
  await assert.rejects(plugins.resume(a, session, folder), /单行/);
});

test('malformed, excessive, failed and disabled plugins fail without accepting partial data', async t => {
  const folder = setup(t); const plugins = new AgentPlugins(); t.after(async () => { await plugins.close(); rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const a = adapter(folder, `process.stdout.write('not JSON');`);
  await assert.rejects(plugins.history(a, session, folder, null), /JSON/);
  adapter(folder, `process.stdout.write(JSON.stringify({version:2,messages:[]}));`);
  await assert.rejects(plugins.history(a, session, folder, null), /格式/);
  adapter(folder, `process.stdout.write('x'.repeat(3*1024*1024));`);
  await assert.rejects(plugins.history(a, session, folder, null), /2 MiB/);
  adapter(folder, `console.error('PLUGIN_ERROR_DETAIL');process.exitCode=3;`);
  await assert.rejects(plugins.history(a, session, folder, null), /退出码 3：PLUGIN_ERROR_DETAIL/);
  await assert.rejects(plugins.history({ ...a, plugin: null }, session, folder, null), /未启用/);
  await assert.rejects(plugins.history({ ...a, plugin: { ...a.plugin!, executable: 'node' } }, session, folder, null), /完整路径/);
});

test('plugin timeout settles when a terminated process never closes its pipes, and late close cannot resolve it', { timeout: 3000 }, async t => {
  const fake = () => Object.assign(new EventEmitter(), { pid: undefined, stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
  let child = fake();
  t.mock.method(childProcess, 'spawn', () => child);
  const plugins = new AgentPlugins(20);
  t.after(() => plugins.close());
  const agent = { id: 'agent:67c082df-af5a-4b4c-8b0a-174f0598315c', name: 'Fixture', command: 'fixture', resumeCommand: '', plugin: { runtime: 'node' as const, executable: process.execPath, args: [], history: false, resume: false } };
  await assert.rejects(plugins.describe(agent), /插件请求超时/);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.equal(child.stdin.destroyed, true);
  child.emit('close', 0);
  child = fake();
  const cancelled = assert.rejects(plugins.describe(agent), /插件请求已取消/);
  await plugins.close();
  await cancelled;
  assert.equal(child.stdout.destroyed, true);
  child.emit('close', 0);
});

test('plugin timeout and shutdown clean up running program and descendants', { timeout: 15000 }, async t => {
  const folder = setup(t); const pidFile = path.join(folder, 'child.pid');
  const a = adapter(folder, `const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(child.pid));setInterval(()=>{},1000);`);
  const plugins = new AgentPlugins(2000); t.after(async () => { await plugins.close(); rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  await assert.rejects(plugins.history(a, session, folder, null), /超时/);
  assert.ok(existsSync(pidFile)); const childPid = Number(readFileSync(pidFile, 'utf8'));
  // SIGKILL queues termination; the scheduler can still expose a live /proc
  // entry briefly after the plugin promise rejects. Verify eventual death,
  // without sending another signal or accepting a surviving descendant.
  const gone = () => {
    try { process.kill(childPid, 0); return process.platform === 'linux' && /\) [ZX] /.test(readFileSync(`/proc/${childPid}/stat`, 'utf8')); }
    catch (error) { const code=(error as NodeJS.ErrnoException).code;if(code==='ESRCH'||process.platform==='linux'&&code==='ENOENT')return true;throw error; }
  };
  const deadline=Date.now()+2000;while(!gone()&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(gone(),'Timed-out plugin descendant must exit within two seconds');
  const pending = plugins.history(a, session, folder, null); const rejected = assert.rejects(pending, /取消/);
  await new Promise(resolve => setTimeout(resolve, 100)); await plugins.close(); await rejected;
});

test('daemon exposes Agent CRUD, plugin history and resume while retaining prior history on failure', { timeout: 20000 }, async t => {
  const folder = setup(t); const a = adapter(folder, `if(r.method==='history'){${valid}}else process.stdout.write(JSON.stringify({version:1,command:'echo RESUMED_PLUGIN'}));`);
  const server = new DaemonServer(path.join(folder, 'data')); const runtime = await server.listen(); const c = await DaemonConnection.open(runtime, () => {});
  t.after(async () => { c.close(); await server.close(); rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  const p = await c.rpc<Project>('createProject', { name: '项目', path: folder });
  const builtinIds = (await c.rpc<State>('state')).agents!.map(agent => agent.id);
  const { id: _id, ...config } = a;
  const saved = await c.rpc<AgentDefinition>('createAgent', config);
  const s = await c.rpc<Session>('createSession', { projectId: p.id, title: '中文会话', agent: saved.id, command: '' });
  assert.equal(s.command, a.command);
  const h = await c.rpc<History>('refreshHistory', { sessionId: s.id }); assert.equal(h.messages.length, 2);
  adapter(folder, `process.stdout.write('invalid');`);
  await assert.rejects(c.rpc('refreshHistory', { sessionId: s.id }), /JSON/);
  assert.deepEqual(await c.rpc('history', { sessionId: s.id }), h);
  adapter(folder, `process.stdout.write(JSON.stringify({version:1,command:'echo RESUMED_PLUGIN'}));`);
  await c.rpc('start', { sessionId: s.id, resume: true, cols: 80, rows: 24 });
  assert.equal((await c.rpc<State>('state')).sessions[0].latestRun!.command, 'echo RESUMED_PLUGIN');
  const liveBefore = (await c.rpc<State>('state')).sessions[0].latestRun!;
  await c.rpc('updateAgent', { agentId: saved.id, ...config, name: '运行中重命名' });
  assert.equal((await c.rpc<State>('state')).sessions[0].latestRun!.pid, liveBefore.pid);
  await assert.rejects(c.rpc('deleteAgent', { agentId: saved.id }), /会话/);
  await c.rpc('stop', { sessionId: s.id });
  const deadline = Date.now() + 5000;
  while ((await c.rpc<State>('state')).sessions.find(item => item.id === s.id)?.latestRun?.status !== 'stopped') { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 50)); }
  await c.rpc('deleteSession', { sessionId: s.id }); await c.rpc('deleteAgent', { agentId: saved.id });
  assert.deepEqual((await c.rpc<State>('state')).agents!.map(agent => agent.id), builtinIds, 'Deleting a custom Agent preserves the built-in registrations');
});
