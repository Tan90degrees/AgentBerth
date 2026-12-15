import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,writeFile,readFile,rm,realpath,symlink} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {GitWorkspace,parseGitStatus,gitMessage} from '../src/daemon/git';
import {DaemonServer} from '../src/daemon/server';
import {Store} from '../src/daemon/store';
import {DaemonConnection} from '../src/main/connection';
import type {Attachment,GitOperation,GitStatus,GitResult,GitWorktree,Project,Session,Run,State} from '../src/shared/protocol';

import type {
  Investigation, InvestigationExperience, InvestigationExperienceLinks, InvestigationExperiencePage,
  InvestigationInspection, InvestigationRequest,
} from '../src/shared/investigations';

const execute=promisify(execFile);
async function git(cwd:string,...args:string[]){return(await execute('git',['-c','core.autocrlf=false','-c','commit.gpgsign=false','-C',cwd,...args],{encoding:'utf8',windowsHide:true})).stdout.trim();}
async function fixture(t:any){
  const dir=await mkdtemp(path.join(os.tmpdir(),'berth Git 中文 ')),remote=path.join(dir,'remote.git'),a=path.join(dir,'a'),b=path.join(dir,'b');
  const service=new GitWorkspace();
  t.after(async()=>{await service.close();await rm(dir,{recursive:true,force:true,maxRetries:5});});
  await git(dir,'init','--bare','--initial-branch=main',remote);await git(dir,'clone',remote,a);
  for(const cwd of [a]){await git(cwd,'config','user.name','Fixture');await git(cwd,'config','user.email','fixture@example.invalid');}
  await writeFile(path.join(a,'base.txt'),'base\n');await git(a,'add','.');await git(a,'commit','-m','base');await git(a,'push','-u','origin','main');
  await git(dir,'clone',remote,b);await git(b,'config','user.name','Fixture');await git(b,'config','user.email','fixture@example.invalid');
  const operation=async(action:GitOperation['action'],extra:Partial<GitOperation>={})=>{const s=await service.status(a);return service.operate(a,{projectId:'fixture',worktreePath:null,action,expected:{root:s.root,branch:s.branch,head:s.head},remote:'origin',branch:s.upstreamBranch||s.branch||undefined,...extra});};
  return{dir,remote,a,b,service,operation};
}

test('porcelain v2 parses Unicode, spaces, renamed paths and conflicts without losing record boundaries',()=>{
  const zero='0'.repeat(40),one='1'.repeat(40);
  const parsed=parseGitStatus([`# branch.oid ${one}`,'# branch.head feature/topic','# branch.upstream origin/topic','# branch.ab +3 -2',`1 AM N... 100644 100644 100644 ${zero} ${one} 中文 name.txt`,`2 R. N... 100644 100644 100644 ${zero} ${one} R100 new name.txt`,'old\nname.txt',`u UU N... 100644 100644 100644 100644 ${zero} ${one} ${zero} conflict.txt`,'? untracked 🙂.txt',''].join('\0'),'/repo');
  assert.equal(parsed.branch,'feature/topic');assert.equal(parsed.ahead,3);assert.equal(parsed.behind,2);assert.equal(parsed.total,4);assert.equal(parsed.staged,2);assert.equal(parsed.modified,1);assert.equal(parsed.conflicts,1);assert.equal(parsed.untracked,1);
  assert.equal(parsed.files[1].path,'new name.txt');assert.equal(parsed.files[1].originalPath,'old\nname.txt');
  assert.ok(!gitMessage('fatal https://user:password@example.test/r?access_token=secret').includes('password'));
  assert.ok(!gitMessage('fatal https://user:password@example.test/r?access_token=secret').includes('secret'));
});

test('real repositories report branch, upstream, dirty counts, nested roots and detached/unborn states',async t=>{
  const{dir,a,service}=await fixture(t);await mkdir(path.join(a,'nested'));
  const clean=await service.status(path.join(a,'nested'));assert.equal(clean.kind,'repository');assert.equal(clean.root,await realpath(a));assert.equal(clean.branch,'main');assert.equal(clean.upstreamRemote,'origin');assert.equal(clean.upstreamBranch,'main');assert.equal(clean.total,0);
  await writeFile(path.join(a,'base.txt'),'changed\n');await writeFile(path.join(a,'空 格.txt'),'new');
  const dirty=await service.status(a);assert.equal(dirty.modified,1);assert.equal(dirty.untracked,1);
  await git(a,'checkout','--','base.txt');await rm(path.join(a,'空 格.txt'));await git(a,'checkout','--detach');assert.equal((await service.status(a)).branch,null);
  const empty=path.join(dir,'empty');await mkdir(empty);assert.equal((await service.status(empty)).kind,'not-repository');await git(empty,'init','--initial-branch=fresh');const initial=await service.status(empty);assert.equal(initial.branch,'fresh');assert.equal(initial.head,null);
});

test('fetch, fast-forward pull, pinned push, sync and first publication work with a local bare remote',async t=>{
  const{a,b,remote,service,operation}=await fixture(t);
  await writeFile(path.join(b,'remote.txt'),'remote');await git(b,'add','.');await git(b,'commit','-m','remote');await git(b,'push');
  await operation('fetch');assert.equal((await service.status(a)).behind,1);
  const pulled=await operation('pull');assert.equal(pulled.status.behind,0);assert.equal(await readFile(path.join(a,'remote.txt'),'utf8'),'remote');
  await writeFile(path.join(a,'local.txt'),'local');await git(a,'add','.');await git(a,'commit','-m','local');assert.equal((await service.status(a)).ahead,1);
  await operation('sync');assert.equal(await git(remote,'rev-parse','refs/heads/main'),await git(a,'rev-parse','HEAD'));
  await git(a,'switch','-c','feature/new');await operation('push');const published=await service.status(a);assert.equal(published.upstream,'origin/feature/new');assert.equal(published.upstreamBranch,'feature/new');
  await operation('switch',{branch:'main'});assert.equal((await service.status(a)).branch,'main');
});

test('unrelated edits survive pull/switch while overlapping edits, changed previews and divergence are protected',async t=>{
  const{a,b,remote,service,operation}=await fixture(t);
  await git(a,'branch','feature/same');
  await writeFile(path.join(a,'local-only.txt'),'keep me');await writeFile(path.join(a,'base.txt'),'local edit');
  await writeFile(path.join(b,'unrelated.txt'),'remote');await git(b,'add','.');await git(b,'commit','-m','unrelated');await git(b,'push');
  await operation('pull');await operation('sync');await operation('switch',{branch:'feature/same'});
  assert.equal(await readFile(path.join(a,'base.txt'),'utf8'),'local edit');assert.equal(await readFile(path.join(a,'local-only.txt'),'utf8'),'keep me');
  await operation('switch',{branch:'main'});
  await writeFile(path.join(b,'base.txt'),'remote edit');await git(b,'add','.');await git(b,'commit','-m','overlap');await git(b,'push');
  const before=await git(a,'rev-parse','HEAD');
  await assert.rejects(operation('pull'),/overwritten|local changes/);assert.equal(await git(a,'rev-parse','HEAD'),before);
  assert.equal(await readFile(path.join(a,'base.txt'),'utf8'),'local edit');assert.equal(await git(a,'stash','list'),'');
  await git(a,'checkout','--','base.txt');await operation('pull');
  await writeFile(path.join(a,'base.txt'),'local edit again');
  await assert.rejects(operation('switch',{branch:'feature/same'}),/overwritten|local changes/);
  assert.equal((await service.status(a)).branch,'main');assert.equal(await readFile(path.join(a,'base.txt'),'utf8'),'local edit again');
  await git(a,'checkout','--','base.txt');await rm(path.join(a,'local-only.txt'));
  const old=await service.status(a);await git(a,'switch','-c','changed');await assert.rejects(service.operate(a,{projectId:'x',worktreePath:null,action:'push',remote:'origin',expected:{root:old.root,head:old.head,branch:old.branch}}),/已变化/);await git(a,'switch','main');
  await writeFile(path.join(a,'a.txt'),'a');await git(a,'add','.');await git(a,'commit','-m','a');const local=await git(a,'rev-parse','HEAD');
  await writeFile(path.join(b,'b.txt'),'b');await git(b,'add','.');await git(b,'commit','-m','b');await git(b,'push');const theirs=await git(remote,'rev-parse','refs/heads/main');
  await assert.rejects(operation('sync'),/fast-forward/);assert.equal(await git(a,'rev-parse','HEAD'),local);assert.equal(await git(remote,'rev-parse','refs/heads/main'),theirs);
  await assert.rejects(operation('push'),/rejected|fetch first|non-fast-forward/);assert.equal(await git(remote,'rev-parse','refs/heads/main'),theirs);
});

test('RPC pull, sync, branch switch, staging, diff and commit preserve a running nested project PTY and its input/output', {timeout:30000},async t=>{
  const{dir,a,b}=await fixture(t);const sub=path.join(a,'nested');await mkdir(sub);const server=new DaemonServer(path.join(dir,'data'));const c=await DaemonConnection.open(await server.listen(),()=>{});
  // Close SQLite/PTY resources before fixture cleanup on Windows.
  const shutdown=async()=>{c.close();await server.close();};
  try{
    const p=await c.rpc<Project>('createProject',{name:'Root',path:a}),nested=await c.rpc<Project>('createProject',{name:'Nested',path:sub});
    const s=await c.rpc<Session>('createSession',{projectId:nested.id,title:'Nested shell',agent:'shell',command:''});const run=await c.rpc<Run>('start',{sessionId:s.id,cols:80,rows:24});
    await writeFile(path.join(b,'remote.txt'),'live pull');await git(b,'add','.');await git(b,'commit','-m','live pull');await git(b,'push');
    const operation=async(action:GitOperation['action'],branch?:string)=>{const status=await c.rpc<GitStatus>('gitStatus',{projectId:p.id});return c.rpc<GitResult>('gitOperation',{projectId:p.id,action,remote:'origin',branch:branch||status.upstreamBranch||status.branch,expected:{root:status.root,head:status.head,branch:status.branch}});};
    await operation('fetch');await operation('pull');assert.equal(await readFile(path.join(a,'remote.txt'),'utf8'),'live pull');
    await git(a,'branch','feature/live');await operation('switch','feature/live');await operation('sync');await operation('switch','main');
    await git(b,'push','origin','HEAD:refs/heads/feature/remote-live'); await operation('fetch');
    const remoteStatus = await c.rpc<GitStatus>('gitStatus',{projectId:p.id});
    const remoteTarget = remoteStatus.remoteBranches!.find(item => item.branch === 'feature/remote-live')!;
    await c.rpc('gitOperation',{projectId:p.id,action:'switchRemote',remote:remoteTarget.remote,branch:remoteTarget.branch,remoteRef:remoteTarget.ref,remoteHead:remoteTarget.head,expected:{root:remoteStatus.root,head:remoteStatus.head,branch:remoteStatus.branch}});
    assert.equal((await c.rpc<GitStatus>('gitStatus',{projectId:p.id})).upstream,'origin/feature/remote-live');
    await operation('switch','main');
    await git(a,'config','commit.gpgsign','false');
    await writeFile(path.join(a,'live-changes.txt'),'LIVE_STAGED_CONTENT\n');
    const changed = await c.rpc<GitStatus>('gitStatus',{projectId:p.id});
    const staged = await c.rpc<GitResult>('gitOperation',{projectId:p.id,action:'stage',paths:['live-changes.txt'],expected:{root:changed.root,head:changed.head,branch:changed.branch}});
    const diff = await c.rpc<{patch:string}>('gitDiff',{projectId:p.id,path:'live-changes.txt',staged:true});
    assert.match(diff.patch,/\+LIVE_STAGED_CONTENT/);
    await c.rpc('gitOperation',{projectId:p.id,action:'commit',message:'Live staged commit',expected:{root:staged.status.root,head:staged.status.head,branch:staged.status.branch}});
    assert.equal(await git(a,'show','HEAD:live-changes.txt'),'LIVE_STAGED_CONTENT');
    const current=(await c.rpc<State>('state')).sessions.find(value=>value.id===s.id)!;assert.equal(current.latestRun!.id,run.id);assert.equal(current.latestRun!.pid,run.pid);assert.equal(current.latestRun!.status,'running');
    await c.rpc('attach',{sessionId:s.id});await c.rpc('resize',{sessionId:s.id,runId:run.id,cols:90,rows:28});await c.rpc('input',{sessionId:s.id,runId:run.id,data:'echo LIVE_GIT_PTY_OK\r'});
    const deadline=Date.now()+5000;
    while((await c.rpc<{snapshot:string}>('attach',{sessionId:s.id})).snapshot.split('LIVE_GIT_PTY_OK').length<3){assert.ok(Date.now()<deadline);await new Promise(resolve=>setTimeout(resolve,40));}
    const status=await c.rpc<GitStatus>('gitStatus',{projectId:p.id});await assert.rejects(c.rpc('gitOperation',{projectId:p.id,action:'push',remote:'--bad',expected:{root:status.root,head:status.head,branch:status.branch}}),/远端/);
  }finally{await shutdown();}
});

test('a Git RPC exceeding 15 seconds leaves session creation, terminal start, history links and I/O available', {timeout:45000},async t=>{
  const{dir,a}=await fixture(t),server=new DaemonServer(path.join(dir,'data')),c=await DaemonConnection.open(await server.listen(),()=>{});
  const concurrentRpc = <T = unknown>(method: import('../src/shared/protocol').Method, params: Record<string, unknown> = {}): Promise<T> =>
    c.rpc<T>(method, params).catch(error => { throw new Error(method + ': ' + (error instanceof Error ? error.message : String(error)), { cause: error }); });
  let pending:Promise<GitResult>|undefined;
  try{
    const helper=path.join(dir,'delayed-upload.cjs'),marker=path.join(dir,'started');
    const node=(await execute('node',['-p','process.execPath'],{encoding:'utf8',windowsHide:true})).stdout.trim();
    await writeFile(helper,`require('node:fs').writeFileSync(${JSON.stringify(marker)},'ready');setTimeout(()=>{const c=require('node:child_process').spawn('git',['upload-pack',...process.argv.slice(2)],{stdio:'inherit',windowsHide:true});c.on('error',()=>process.exit(1));c.on('exit',code=>process.exit(code??1));},16000);`);
    const quote=(value:string)=>'"'+value.replaceAll('\\','/')+'"';await git(a,'config','remote.origin.uploadpack',quote(node)+' '+quote(helper));
    const p=await concurrentRpc<Project>('createProject',{name:'Live Git',path:a}),status=await concurrentRpc<GitStatus>('gitStatus',{projectId:p.id});
    pending=concurrentRpc<GitResult>('gitOperation',{projectId:p.id,action:'fetch',remote:'origin',expected:{root:status.root,head:status.head,branch:status.branch}});
    // Attach rejection handling immediately while performing concurrent requests.
    void pending.catch(()=>{});
    const deadline=Date.now()+8000;while(true){try{await readFile(marker);break;}catch{assert.ok(Date.now()<deadline);await new Promise(resolve=>setTimeout(resolve,40));}}
    const s=await concurrentRpc<Session>('createSession',{projectId:p.id,title:'During fetch',agent:'shell',command:''});
    const run=await concurrentRpc<Run>('start',{sessionId:s.id,cols:80,rows:24});await concurrentRpc('attach',{sessionId:s.id});await concurrentRpc('input',{sessionId:s.id,runId:run.id,data:'echo CONCURRENT_GIT_IO_OK\r'});
    const native=await concurrentRpc<Session>('createSession',{projectId:p.id,title:'History',agent:'codex',command:''});await concurrentRpc('linkNativeSession',{sessionId:native.id,nativeSessionId:'live-fetch-history'});await concurrentRpc('unlinkNativeSession',{sessionId:native.id});
    await assert.rejects(concurrentRpc('updateProject',{projectId:p.id,name:'Changed',path:a}),/Git/);
    const result=await pending;assert.equal(result.status.kind,'repository');
    assert.ok((await concurrentRpc<{snapshot:string}>('attach',{sessionId:s.id})).snapshot.includes('CONCURRENT_GIT_IO_OK'));
    assert.equal((await concurrentRpc<State>('state')).sessions.find(value=>value.id===s.id)!.latestRun!.pid,run.pid);
  }finally{c.close();await server.close();if(pending)await Promise.allSettled([pending]);}
});

test('slow fetches are serialized per repository and full shutdown cancels Git and its descendants', {timeout:25000},async t=>{
  const{dir,a,service}=await fixture(t);
  const helper=path.join(dir,'wait-upload.cjs'),pidFile=path.join(dir,'upload.pid');
  const node=(await execute('node',['-p','process.execPath'],{encoding:'utf8',windowsHide:true})).stdout.trim();
  await writeFile(helper,`require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000);`);
  const quote=(value:string)=>'"'+value.replaceAll('\\','/')+'"';
  await git(a,'config','remote.origin.uploadpack',quote(node)+' '+quote(helper));
  const status=await service.status(a),request:GitOperation={projectId:'x',worktreePath:null,action:'fetch',remote:'origin',expected:{root:status.root,branch:status.branch,head:status.head}};
  const pending=service.operate(a,request);const rejected=assert.rejects(pending,/取消/);
  const deadline=Date.now()+10000;let pid=0;
  while(!pid){assert.ok(Date.now()<deadline,'Upload helper did not start');try{pid=Number(await readFile(pidFile,'utf8'));}catch{}await new Promise(resolve=>setTimeout(resolve,40));}
  await assert.rejects(service.operate(a,request),/正在进行 Git/);
  await service.close();await rejected;
  try{process.kill(pid,0);assert.ok(process.platform==='linux'&&/\) Z /.test(await readFile(`/proc/${pid}/stat`,'utf8')),'Git helper survived shutdown');}catch(error){assert.ok(['ESRCH','ENOENT'].includes((error as NodeJS.ErrnoException).code!));}
});

test('Worktree RPCs persist session association, launch in the selected directory and guard removal', {timeout:30000}, async t => {
  const {dir,a}=await fixture(t);
  const server=new DaemonServer(path.join(dir,'worktree-data'));
  const connection=await DaemonConnection.open(await server.listen(),()=>{});
  try {
    const project=await connection.rpc<Project>('createProject',{name:'Worktree project',path:a});
    const initial=await connection.rpc<GitWorktree[]>('gitWorktrees',{projectId:project.id});
    assert.equal(initial.length,1);
    assert.equal(initial[0].main,true);
    const created=await connection.rpc<GitWorktree>('gitCreateWorktree',{projectId:project.id,branch:'feature/worktree-session',createBranch:true,baseRef:'main'});
    assert.equal(created.branch,'feature/worktree-session');
    assert.equal(created.main,false);
    assert.equal(await git(created.workingPath,'branch','--show-current'),'feature/worktree-session');
    const status=await connection.rpc<GitStatus>('gitStatus',{projectId:project.id,worktreePath:created.workingPath});
    assert.equal(status.branch,'feature/worktree-session');
    const session=await connection.rpc<Session>('createSession',{projectId:project.id,title:'Worktree shell',agent:'shell',command:'',worktreePath:created.workingPath});
    assert.equal(session.worktreePath,await realpath(created.workingPath));
    assert.equal((await connection.rpc<State>('state')).sessions.find(item=>item.id===session.id)?.worktreePath,session.worktreePath);
    const run=await connection.rpc<Run>('start',{sessionId:session.id,cols:100,rows:30});
    await connection.rpc('attach',{sessionId:session.id});
    const command=process.platform==='win32'?'Get-Location | ForEach-Object { $_.Path }\r':'pwd\r';
    await connection.rpc('input',{sessionId:session.id,runId:run.id,data:command});
    const expected=created.workingPath;
    const deadline=Date.now()+7000;
    let snapshot='';
    while(Date.now()<deadline){
      snapshot=(await connection.rpc<Attachment>('attach',{sessionId:session.id})).snapshot;
      if(snapshot.includes(expected))break;
      await new Promise(resolve=>setTimeout(resolve,60));
    }
    assert.ok(snapshot.includes(expected),'terminal did not start in selected Worktree: '+snapshot.slice(-1000));
    await assert.rejects(connection.rpc('gitRemoveWorktree',{projectId:project.id,path:created.path,deleteSessions:false}),/还有 1 个会话/);
    await connection.rpc('stop',{sessionId:session.id});
    await connection.rpc('gitRemoveWorktree',{projectId:project.id,path:created.path,deleteSessions:true});
    assert.equal((await connection.rpc<State>('state')).sessions.some(item=>item.id===session.id),false);
    assert.equal((await connection.rpc<GitWorktree[]>('gitWorktrees',{projectId:project.id})).length,1);
  } finally {
    connection.close();
    await server.close();
  }
});

test('investigations bind existing folders and Worktrees, preserve legacy checkouts and separate concurrent sessions', { timeout: 60000 }, async t => {
  const { dir, a } = await fixture(t);
  const folder = path.join(dir, '排查目录');
  const checkout = path.join(dir, 'existing worktree');
  const alias = path.join(dir, 'worktree alias');
  await mkdir(folder);
  await git(a, 'worktree', 'add', '-b', 'diagnostics/existing', checkout);
  await symlink(await realpath(checkout), alias, process.platform === 'win32' ? 'junction' : 'dir');
  const data = path.join(dir, 'investigation-data');
  const legacyId = randomUUID();
  const store = new Store(data);
  const code = store.createProject('Code', await realpath(a));
  const work = store.createProject('Workspace', await realpath(folder));
  const oldCheckout = { path: await realpath(a), root: await realpath(a), branch: 'main' };
  store.saveInvestigation({ id: legacyId, title: 'Previous clone task', notes: 'old notes', createdAt: new Date().toISOString(), archived: false,
    repos: [{ projectId: code.id, projectName: code.name, projectPath: code.path, mode: 'clone', remote: '/old.git', checkout: oldCheckout }] });
  store.close();

  let server = new DaemonServer(data);
  let connection = await DaemonConnection.open(await server.listen(), () => {});
  const investigate = <T = Investigation>(params: InvestigationRequest) => connection.rpc<T>('investigations', params);
  const create = (title: string, repos: Extract<InvestigationRequest, { action: 'create' }>['repos']) =>
    investigate({ action: 'create', taskId: randomUUID(), title, repos });
  const prepare = (task: Investigation, projectId: string) => investigate({ action: 'prepare', taskId: task.id, projectId });
  try {
    await assert.rejects(connection.rpc('investigations', { action: 'create', taskId: randomUUID(), title: 'Automatic clone',
      repos: [{ projectId: code.id, mode: 'clone', remote: '/old.git' }] }), /请求参数/);
    const selectFolder = { projectId: work.id, mode: 'workspace' as const, worktreePath: null };
    const [first, second] = await Promise.all([
      create('First', [selectFolder, { projectId: code.id, mode: 'workspace', worktreePath: alias }]),
      create('Second', [selectFolder]),
    ]);
    await Promise.all([prepare(first, work.id), prepare(first, code.id), prepare(second, work.id)]);
    for (const item of (await investigate({ action: 'get', taskId: first.id })).repos) assert.ok(item.checkout, item.error);
    assert.deepEqual((await investigate<InvestigationInspection>({ action: 'inspect', taskId: first.id, projectId: work.id })).changes, null);
    assert.equal((await investigate<InvestigationInspection>({ action: 'inspect', taskId: first.id, projectId: code.id })).branch, 'diagnostics/existing');
    assert.equal((await investigate<InvestigationInspection>({ action: 'inspect', taskId: legacyId, projectId: code.id })).path, oldCheckout.path);
    assert.equal((await connection.rpc<GitWorktree[]>('gitWorktrees', { projectId: code.id })).length, 2);
    const start = async (task: Investigation) => {
      const session = await connection.rpc<Session>('createSession', { projectId: work.id, investigationId: task.id, title: task.title, agent: 'shell' });
      const run = await connection.rpc<Run>('start', { sessionId: session.id, cols: 100, rows: 30 });
      return { session, run };
    };
    const both = await Promise.all([start(first), start(second)]);
    assert.notEqual(both[0].run.id, both[1].run.id);
    assert.deepEqual(both.map(({ session }) => session.investigationId), [first.id, second.id]);
    await assert.rejects(connection.rpc('createSession', { projectId: code.id, investigationId: second.id, title: 'Wrong folder', agent: 'shell' }), /任务所选的工作区/);
    const archived = await investigate({ action: 'archive', taskId: first.id, archived: true });
    assert.equal(archived.archived, true);
    const sessions = (await connection.rpc<State>('state')).sessions;
    for (const { session, run } of both) {
      assert.equal(sessions.find(item => item.id === session.id)?.latestRun?.id, run.id);
      await connection.rpc('stop', { sessionId: session.id });
    }
    await connection.rpc('updateProject', { projectId: work.id, name: work.name, path: dir });
    await assert.rejects(connection.rpc('start', { sessionId: both[1].session.id, cols: 100, rows: 30 }), /任务所选的工作区/);
    await connection.rpc('updateProject', { projectId: work.id, name: work.name, path: folder });

    connection.close();
    await server.close();
    server = new DaemonServer(data);
    connection = await DaemonConnection.open(await server.listen(), () => {});
    const legacy = await investigate({ action: 'get', taskId: legacyId });
    assert.equal(legacy.notes, 'old notes');
    assert.deepEqual(legacy.repos[0].checkout, oldCheckout);
    const reopened = (await connection.rpc<State>('state')).sessions;
    assert.deepEqual(both.map(({ session }) => reopened.find(item => item.id === session.id)?.investigationId), [first.id, second.id]);
  } finally {
    connection.close();
    await server.close();
  }
});

test('investigation experience captures real validation results and ranks reusable conclusions after restart', { timeout: 60000 }, async t => {
  const { dir, a, b } = await fixture(t);
  const data = path.join(dir, 'experience-data');
  let server = new DaemonServer(data);
  let connection = await DaemonConnection.open(await server.listen(), () => {});
  const investigate = <T = Investigation>(params: InvestigationRequest) => connection.rpc<T>('investigations', params);
  const search = (query: string, projectId?: string, confirmedOnly = false) =>
    investigate<InvestigationExperiencePage>({ action: 'searchExperience', query, projectId, confirmedOnly, offset: 0 });
  try {
    const code = await connection.rpc<Project>('createProject', { name: 'Runtime', path: a });
    const other = await connection.rpc<Project>('createProject', { name: 'Tools', path: b });
    const sourceId = randomUUID(), targetId = randomUUID(), legacyId = randomUUID();
    await investigate({ action: 'create', taskId: sourceId, title: 'Worker 内存泄漏', repos: [{ projectId: code.id, mode: 'workspace', worktreePath: null }] });
    const prepared = await investigate({ action: 'prepare', taskId: sourceId, projectId: code.id });
    assert.equal(prepared.repos[0].checkout?.path, await realpath(a));
    await investigate({ action: 'create', taskId: targetId, title: 'Worker 内存泄漏复查', repos: [{ projectId: code.id, mode: 'workspace', worktreePath: null }] });
    await investigate({ action: 'prepare', taskId: targetId, projectId: code.id });
    const validation = await connection.rpc<Session>('createSession', {
      projectId: code.id, investigationId: sourceId, title: '检查内存回落', agent: 'shell', service: true, command: 'exit 7',
      terminal: { profile: process.platform === 'win32' ? 'cmd' : 'bash', executable: '', args: [] },
    });
    const run = await connection.rpc<Run>('start', { sessionId: validation.id, cols: 100, rows: 30 });
    const notes = '队列缓存保留大对象。清空引用后重新验证。';
    assert.equal((await search('内存泄漏')).total, 0);
    await assert.rejects(investigate({ action: 'archive', taskId: sourceId, archived: true, draft: { notes, expected: '过时的版本' } }), /其他窗口/);
    assert.equal((await investigate({ action: 'get', taskId: sourceId })).archived, false);
    await investigate({ action: 'archive', taskId: sourceId, archived: true, draft: { notes, expected: '' } });
    const deadline = Date.now() + 15000;
    let experience: InvestigationExperience | null;
    do {
      experience = await investigate<InvestigationExperience | null>({ action: 'getExperience', taskId: sourceId });
      if (experience?.validationResults.length) break;
      assert.ok(Date.now() < deadline, 'Validation outcome did not reach investigation experience');
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (true);
    assert.equal(experience!.notes, notes);
    assert.equal(experience!.confirmed, false);
    assert.equal(experience!.validationResults[0].runId, run.id);
    assert.equal(experience!.validationResults[0].exitCode, 7);
    assert.equal((await investigate({ action: 'get', taskId: targetId })).validationResults, undefined);
    assert.equal('command' in experience!.validationResults[0], false);
    assert.deepEqual(experience!.repos, [{ id: code.id, name: 'Runtime' }]);
    assert.equal((await search('缓存 引用', code.id)).items[0]?.taskId, sourceId);
    assert.equal((await search('退出码 7')).items[0]?.taskId, sourceId);
    assert.equal((await search('内存', other.id)).total, 0);
    assert.equal((await search('内存', undefined, true)).total, 0);
    await investigate({ action: 'confirmExperience', taskId: sourceId, confirmed: true, expectedNotes: notes });
    assert.equal((await search('内存', undefined, true)).total, 1);

    // A database from the previous API has archived notes without experience metadata.
    server.gitCorePort().store.saveInvestigation({ id: legacyId, title: 'Worker 内存泄漏', archived: true,
      createdAt: new Date().toISOString(), notes: '待排除页缓存', repos: [{ mode: 'new', projectId: other.id, projectName: other.name, projectPath: other.path }] });
    const related = await investigate<InvestigationExperienceLinks>({ action: 'relatedExperience', taskId: targetId });
    assert.equal(related.related[0]?.taskId, sourceId);
    assert.ok(related.related.some(entry => entry.taskId === legacyId && !entry.confirmed));
    await assert.rejects(investigate({ action: 'referenceExperience', taskId: targetId, sourceId: targetId, linked: true }), /同一个任务/);
    for (let i = 0; i < 2; i++) await investigate({ action: 'referenceExperience', taskId: targetId, sourceId, linked: true });
    assert.equal((await search('内存泄漏')).items.find(entry => entry.taskId === sourceId)?.referenceCount, 1);
    const linked = await investigate<InvestigationExperienceLinks>({ action: 'relatedExperience', taskId: targetId });
    assert.deepEqual(linked.references.map(entry => entry.taskId), [sourceId]);
    assert.ok(!linked.related.some(entry => entry.taskId === sourceId));
    await investigate({ action: 'saveNotes', taskId: sourceId, notes: notes + ' 仍需复测。', expected: notes });
    assert.equal((await search('内存泄漏', code.id, true)).total, 0, 'Editing invalidates confirmation of the previous conclusion');
    await connection.rpc('deleteSession', { sessionId: validation.id });

    connection.close();
    await server.close();
    server = new DaemonServer(data);
    connection = await DaemonConnection.open(await server.listen(), () => {});
    const restored = await investigate<InvestigationExperience>({ action: 'getExperience', taskId: sourceId });
    assert.equal(restored.referenceCount, 1);
    assert.equal(restored.validationResults[0].exitCode, 7, 'The validation summary outlives the raw run and session');
    await investigate({ action: 'referenceExperience', taskId: targetId, sourceId, linked: false });
    assert.equal((await search('内存泄漏')).items.find(entry => entry.taskId === sourceId)?.referenceCount, 0);
  } finally {
    connection.close();
    await server.close();
  }
});
