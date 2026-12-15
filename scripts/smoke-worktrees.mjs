import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { cleanupSmoke } from './smoke-cleanup.mjs';
import {openRightSidebar} from './smoke-navigation.mjs';
const execute=promisify(execFile);
const git=async(cwd,...args)=>(await execute('git',['-c','commit.gpgsign=false','-C',cwd,...args],{windowsHide:true})).stdout.trim();

export async function checkWorktrees(page,{folder,root,project,session,run,packaged=false}){
  console.log('Worktree smoke: create dialogs, remote branches and nested session picker');
  const remote=path.join(folder,'worktree-remote.git'),publisher=path.join(folder,'worktree-publisher');
  await git(folder,'clone','--bare',root,remote);await git(root,'remote','add','origin',remote);await git(folder,'clone',remote,publisher);
  await git(publisher,'config','user.name','Worktree smoke');await git(publisher,'config','user.email','smoke@example.invalid');
  await git(publisher,'switch','-c','feature/remote-worktree');await writeFile(path.join(publisher,'from-remote.txt'),'WORKTREE_REMOTE_CONTENT\n');
  await git(publisher,'add','.');await git(publisher,'commit','-m','remote fixture');await git(publisher,'push','-u','origin','feature/remote-worktree');
  const ids=await page.evaluate(()=>window.berth.rpc('state').then(s=>s.sessions.map(s=>s.id)));
  const beforeHead=await git(root,'rev-parse','HEAD');
  await openRightSidebar(page,'Worktree');
  const manager=page.locator('.worktree-manager');await manager.getByText('主工作区',{exact:true}).waitFor();
  await manager.getByRole('button',{name:'＋ 新建 Worktree',exact:true}).click();
  const create=()=>page.getByRole('dialog',{name:'创建 Worktree',exact:true});
  await create().getByLabel('新分支名称',{exact:true}).fill('invalid..branch');
  await create().getByRole('button',{name:'创建 Worktree',exact:true}).click();await create().getByRole('alert').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.berth.rpc('state').then(s=>s.sessions.map(s=>s.id))),ids,'A failed worktree creation leaves the dialog open without creating a session');
  await create().getByLabel('新分支名称',{exact:true}).fill('feature/sidebar-worktree');
  await create().getByLabel('新分支名称',{exact:true}).press('Enter');await create().waitFor({state:'hidden'});
  const row=manager.locator('.worktree-row').filter({has:page.getByText('feature/sidebar-worktree',{exact:true})});await row.waitFor();
  assert.deepEqual(await page.evaluate(()=>window.berth.rpc('state').then(s=>s.sessions.map(s=>s.id))),ids);
  await row.getByRole('button',{name:'删除',exact:true}).click();await row.waitFor({state:'hidden'});
  console.log('Worktree smoke: sidebar creation, visible errors and removal passed');
  await manager.locator('.worktree-row').filter({has:page.getByText('主工作区',{exact:true})}).getByRole('button',{name:'新建终端',exact:true}).click();
  const outer=page.getByRole('dialog',{name:'新建项目会话',exact:true});await outer.getByLabel('Agent 类型',{exact:true}).selectOption('shell');
  await outer.getByLabel('会话名称',{exact:true}).fill('Remote Worktree shell');await outer.getByLabel('创建后立即启动',{exact:true}).uncheck();
  await outer.getByRole('button',{name:'新建 Worktree…',exact:true}).click();await create().waitFor();
  assert.equal(await page.locator('form form').count(),0,'Worktree form must never be nested inside the session form');
  await page.keyboard.press('Escape');await create().waitFor({state:'hidden'});await outer.waitFor();
  assert.equal(await outer.getByRole('button',{name:'新建 Worktree…',exact:true}).evaluate(el=>el===document.activeElement),true,'Closing the inner dialog restores focus in the session dialog');
  await outer.getByRole('button',{name:'新建 Worktree…',exact:true}).click();
  await create().getByLabel('分支来源',{exact:true}).selectOption('remote');
  await create().getByRole('button',{name:'获取远端分支',exact:true}).click();
  // Fetch includes several real Git processes; Windows runners can exceed the normal UI timeout.
  await page.waitForFunction(()=>document.querySelector('.worktree-create-form button[aria-label="获取远端分支"]')?.getAttribute('aria-busy')==='false',null,{timeout:135000});
  assert.equal(await create().getByRole('alert').count(),0,await create().innerText());
  const remoteSelect=create().getByLabel('远端分支',{exact:true});
  await remoteSelect.locator('option').filter({hasText:'origin/feature/remote-worktree'}).waitFor({state:'attached'});
  await remoteSelect.selectOption({label:'origin/feature/remote-worktree'});
  await create().getByLabel('本地分支名称',{exact:true}).fill('feature/session-remote');
  await page.screenshot({animations:'disabled',path:`test-results/${packaged?'packaged-':''}worktree-remote-dialog.png`});
  await create().getByRole('button',{name:'创建 Worktree',exact:true}).click();await create().waitFor({state:'hidden'});await outer.waitFor();
  assert.equal(await page.locator('form form').count(),0);
  assert.deepEqual(await page.evaluate(()=>window.berth.rpc('state').then(s=>s.sessions.map(s=>s.id))),ids,'Creating a worktree must not submit the session dialog');
  const worktrees=await page.evaluate(id=>window.berth.rpc('gitWorktrees',{projectId:id}),project.id),created=worktrees.find(w=>w.branch==='feature/session-remote');assert.ok(created);
  assert.equal(await outer.getByLabel('Git 工作区',{exact:true}).inputValue(),created.workingPath);
  console.log('Worktree smoke: nested dialog, remote fetch and selection passed');
  await outer.getByRole('button',{name:'创建会话',exact:true}).click();await outer.waitFor({state:'hidden'});
  const createdSession=await page.evaluate(()=>window.berth.rpc('state').then(s=>s.sessions.find(s=>s.title==='Remote Worktree shell')));assert.equal(createdSession.worktreePath,created.workingPath);
  assert.equal(await git(created.workingPath,'rev-parse','--abbrev-ref','@{upstream}'),'origin/feature/remote-worktree');
  assert.equal((await readFile(path.join(created.workingPath,'from-remote.txt'),'utf8')).replace(/\r\n/g,'\n'),'WORKTREE_REMOTE_CONTENT\n');
  const started=await page.evaluate(id=>window.berth.rpc('start',{sessionId:id,cols:160,rows:25}),createdSession.id);
  await page.evaluate(id=>window.berth.rpc('attach',{sessionId:id}),createdSession.id);
  const expected=created.workingPath;
  const command=process.platform==='win32'?`if((Get-Location).Path -eq '${expected.replaceAll("'","''")}'){Write-Output ('WORKTREE_'+'CWD_OK')}\r`:`if test "$PWD" = '${expected.replaceAll("'","'\\''")}'; then printf 'WORKTREE_%s_OK\\n' CWD; fi\r`;
  await page.evaluate(({id,runId,data})=>window.berth.rpc('input',{sessionId:id,runId,data}),{id:createdSession.id,runId:started.id,data:command});
  await page.waitForFunction(async id=>(await window.berth.rpc('attach',{sessionId:id})).snapshot.includes('WORKTREE_CWD_OK'),createdSession.id);
  await page.evaluate(id=>window.berth.rpc('stop',{sessionId:id}),createdSession.id);
  await page.evaluate(({projectId,path})=>window.berth.rpc('gitRemoveWorktree',{projectId,path,deleteSessions:true}),{projectId:project.id,path:created.path});
  const original=await page.evaluate(id=>window.berth.rpc('state').then(s=>s.sessions.find(s=>s.id===id).latestRun),session.id);
  assert.equal(original.id,run.id);assert.equal(original.pid,run.pid);assert.equal(original.status,'running');
  assert.equal(await git(root,'rev-parse','HEAD'),beforeHead);assert.equal(await git(root,'branch','--show-current'),'main');
  console.log('Worktree smoke: sidebar create, nested dialog/Enter protection, fetch, tracking, session cwd and live-terminal preservation passed');
}

async function checkInvestigations(page, { folder, root, project, session, run }) {
  const second = path.join(folder, 'diagnostics');
  await mkdir(second);
  await git(second, 'init', '--initial-branch=main');
  await git(second, 'config', 'user.name', 'Worktree smoke');
  await git(second, 'config', 'user.email', 'smoke@example.invalid');
  await writeFile(path.join(second, 'check.txt'), 'checks');
  await git(second, 'add', '.');
  await git(second, 'commit', '-m', 'diagnostics fixture');
  const rpc = (method, params) => page.evaluate(({ method, params }) => window.berth.rpc(method, params), { method, params });
  async function until(read, description) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const result = await read();
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    throw new Error('Timed out waiting for ' + description);
  }
  const tools = await rpc('createProject', { name: 'Diagnostics fixture', path: second });
  const board = () => page.getByRole('region', { name: '排查任务', exact: true });
  const open = async () => {
    await page.getByRole('button', { name: '排查任务', exact: true }).click();
    await board().waitFor();
  };
  const detail = () => board().getByRole('article', { name: 'Inspect memory', exact: true });
  await open();
  await board().getByRole('button', { name: '＋ 新建排查任务', exact: true }).click();
  const form = page.getByRole('dialog', { name: '新建排查任务', exact: true });
  await form.getByLabel('任务名称').fill('Inspect memory');
  await form.getByLabel('添加仓库').selectOption(project.id);
  await form.getByLabel('添加仓库').selectOption(tools.id);
  await form.getByRole('button', { name: '创建排查任务', exact: true }).click();
  await form.waitFor({ state: 'hidden' });
  const codeRepo = () => detail().getByRole('region', { name: 'Worktree fixture', exact: true });
  const toolsRepo = () => detail().getByRole('region', { name: 'Diagnostics fixture', exact: true });
  await Promise.all([codeRepo(), toolsRepo()].map(repo => repo.getByRole('button', { name: '新建 CLI 会话', exact: true }).waitFor({ timeout: 60000 })));

  const task = (await rpc('investigations', { action: 'list' })).find(item => item.title === 'Inspect memory');
  const checkout = task.repos.find(item => item.projectId === project.id).checkout.path;
  await codeRepo().getByRole('button', { name: '新建 CLI 会话', exact: true }).click();
  const cli = page.getByRole('dialog', { name: '新建排查会话' });
  await cli.getByLabel('会话名称').fill('Isolation CLI');
  await cli.getByRole('button', { name: '创建并启动' }).click();
  await cli.waitFor({ state: 'hidden' });
  const terminal = await until(async () => (await rpc('state', {})).sessions.find(
    item => item.title === 'Isolation CLI' && item.latestRun?.status === 'running'
  ), 'the task CLI to start');
  const id = terminal.id;
  assert.equal(terminal.worktreePath, checkout);
  await page.waitForFunction(id => document.querySelector('.workbench-header')?.getAttribute('data-session-id') === id, id);

  await open();
  await codeRepo().getByRole('button', { name: /Isolation CLI.*运行中/ }).click();
  await page.waitForFunction(id => document.querySelector('.workbench-header')?.getAttribute('data-session-id') === id, id);
  assert.equal((await rpc('state', {})).sessions.find(item => item.id === id).latestRun.id, terminal.latestRun.id);
  await writeFile(path.join(checkout, 'base.txt'), 'task modification');
  await open();
  await codeRepo().getByRole('button', { name: '查看改动', exact: true }).click();
  await board().waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '查看未暂存差异 base.txt', exact: true }).waitFor();
  assert.equal(await readFile(path.join(root, 'base.txt'), 'utf8'), 'base');

  await page.getByRole('button', { name: '返回排查任务', exact: true }).click();
  await detail().waitFor();
  const taskSearch = board().getByRole('textbox', { name: '搜索排查任务', exact: true });
  await taskSearch.fill('unmatched query');
  await board().getByText('没有匹配的任务', { exact: true }).waitFor();
  await taskSearch.fill('Diagnostics');
  await detail().waitFor();
  assert.equal(await board().evaluate(node => node.scrollWidth <= node.clientWidth + 1), true, 'Long worktree paths must fit the task board');
  await toolsRepo().getByRole('button', { name: '运行验证', exact: true }).click();
  const validation = page.getByRole('dialog', { name: '运行验证', exact: true });
  await validation.getByLabel('启动命令').fill('exit 7');
  await validation.getByRole('button', { name: '创建并启动', exact: true }).click();
  await validation.waitFor({ state: 'hidden' });
  await open();
  await toolsRepo().getByRole('button', { name: /退出码 7/ }).waitFor();
  await detail().getByLabel('排查笔记').fill('Needs follow-up');
  await detail().getByLabel('排查笔记').press('Control+s');
  await until(async () => (await rpc('investigations', { action: 'list' })).some(item => item.id === task.id && item.notes === 'Needs follow-up'), 'saved task notes');
  await detail().getByLabel('排查笔记').fill('缓存误命中，重查索引配置。');
  const confirm = page.waitForEvent('dialog');
  const archive = detail().getByRole('button', { name: '归档任务', exact: true }).click();
  const dialog = await confirm;
  assert.match(dialog.message(), /仍有 1 个运行中的会话/);
  await dialog.accept();
  await archive;
  await detail().waitFor({ state: 'hidden' });
  await board().getByRole('button', { name: '已归档', exact: true }).click();
  await detail().getByRole('button', { name: '重新打开任务', exact: true }).waitFor();
  await board().getByRole('button', { name: '排查经验', exact: true }).click();
  const experience = page.getByRole('dialog', { name: '排查经验', exact: true });
  await experience.getByRole('textbox', { name: '搜索经验' }).fill('缓存误命中');
  await experience.getByRole('button', { name: /Inspect memory.*待验证线索/ }).click();
  await experience.getByText('缓存误命中，重查索引配置。', { exact: true }).waitFor();
  await experience.getByText('失败 · 退出码 7', { exact: true }).waitFor();
  await experience.getByRole('button', { name: '查看来源任务', exact: true }).click();
  await experience.waitFor({ state: 'hidden' });
  await detail().getByRole('button', { name: '将笔记标为已确认', exact: true }).click();
  await detail().getByRole('button', { name: '撤回结论确认', exact: true }).waitFor();
  await board().getByRole('button', { name: '＋ 新建排查任务', exact: true }).click();
  await form.getByLabel('任务名称').fill('Inspect memory again');
  await form.getByLabel('添加仓库').selectOption(project.id);
  await form.getByRole('button', { name: '创建排查任务', exact: true }).click();
  await form.waitFor({ state: 'hidden' });
  const related = board().getByRole('region', { name: '可复用的排查经验', exact: true });
  await related.getByRole('button', { name: 'Inspect memory', exact: true }).click();
  await experience.getByRole('button', { name: '引用到当前任务', exact: true }).click();
  await experience.getByRole('button', { name: '移除引用', exact: true }).waitFor();
  await experience.getByRole('button', { name: '关闭对话框', exact: true }).click();
  await related.getByRole('heading', { name: '已引用经验', exact: true }).waitFor();
  assert.equal(await readFile(path.join(checkout, 'base.txt'), 'utf8'), 'task modification');
  const latest = (await rpc('state', {})).sessions.find(item => item.id === session.id).latestRun;
  assert.equal(latest.id, run.id);
  assert.equal(latest.status, 'running');

  const workingDirectory = path.join(folder, 'investigation clones');
  const remote = path.join(folder, 'worktree-remote.git');
  await mkdir(workingDirectory);
  await board().getByRole('button', { name: '＋ 新建排查任务', exact: true }).click();
  await form.getByLabel('任务名称').fill('Inspect remote branch');
  await form.getByRole('button', { name: '从仓库地址克隆', exact: true }).click();
  await form.getByLabel('工作目录', { exact: true }).fill(workingDirectory);
  await form.getByLabel('代码仓地址', { exact: true }).fill(remote);
  await form.getByLabel('排查分支', { exact: true }).fill('feature/remote-worktree');
  await form.getByRole('button', { name: '创建排查任务', exact: true }).click();
  await form.waitFor({ state: 'hidden' });
  const cloned = board().getByRole('article', { name: 'Inspect remote branch', exact: true });
  await cloned.getByText('feature/remote-worktree', { exact: false }).first().waitFor();
  await cloned.getByRole('button', { name: '新建 CLI 会话', exact: true }).click();
  await cli.getByLabel('会话名称').fill('Cloned branch CLI');
  await cli.getByRole('button', { name: '创建并启动' }).click();
  await cli.waitFor({ state: 'hidden' });
  const cloneTask = (await rpc('investigations', { action: 'list' })).find(item => item.title === 'Inspect remote branch');
  const clonePath = cloneTask.repos[0].checkout.path;
  assert.match(path.relative(await realpath(workingDirectory), path.dirname(clonePath)), /^berth-[a-f0-9]{8}-[^\\/]+$/);
  assert.equal(await git(clonePath, 'branch', '--show-current'), 'feature/remote-worktree');
  assert.equal((await readFile(path.join(clonePath, 'from-remote.txt'), 'utf8')).trim(), 'WORKTREE_REMOTE_CONTENT');
  await page.locator('.workbench-header').getByRole('img', { name: '运行中', exact: true }).waitFor();
  const cloneSession = (await rpc('state', {})).sessions.find(item => item.title === 'Cloned branch CLI');
  assert.equal(cloneSession.latestRun.status, 'running');
  assert.equal(cloneSession.worktreePath, clonePath);
  assert.equal((await rpc('state', {})).sessions.find(item => item.id === session.id).latestRun.id, run.id);
  console.log('Investigation smoke: isolated Git changes, experience reuse, branch clone and concurrent CLI sessions passed');
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===path.resolve(process.argv[1])){
  const packaged=process.argv.includes('--packaged');
  if(packaged&&process.platform!=='win32')throw new Error('Packaged worktree smoke requires Windows');
  const folder=await mkdtemp(path.join(os.tmpdir(),'berth-worktree-smoke-')),root=path.join(folder,'project');await mkdir(root);await mkdir('test-results',{recursive:true});
  await git(root,'init','--initial-branch=main');await git(root,'config','user.name','Worktree smoke');await git(root,'config','user.email','smoke@example.invalid');await writeFile(path.join(root,'base.txt'),'base');await git(root,'add','.');await git(root,'commit','-m','initial');
  await Promise.all(Array.from({length:205},(_,i)=>writeFile(path.join(root,`untracked-${i}.txt`),'large source-control list\n')));
  let app,daemonPid,failure;
  try{
    const args=[...(process.env.AGENTBERTH_TEST_PRELOAD?['-r',process.env.AGENTBERTH_TEST_PRELOAD]:[]),...(packaged?[]:[path.resolve('.')]),'--user-data-dir='+path.join(folder,'profile'),'--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader'];if(process.platform==='linux'&&process.getuid?.()===0)args.push('--no-sandbox');const env={...process.env,AGENTBERTH_DATA_DIR:path.join(folder,'data')};delete env.ELECTRON_RUN_AS_NODE;
    app=await electron.launch({executablePath:packaged?path.resolve('release/win-unpacked/AgentBerth.exe'):undefined,args,env,timeout:20000});const page=await app.firstWindow();page.setDefaultTimeout(12000);await page.getByRole('button',{name:'添加第一个项目'}).waitFor();
    daemonPid=JSON.parse(await readFile(path.join(folder,'data','runtime.json'),'utf8')).pid;
    const project=await page.evaluate(root=>window.berth.rpc('createProject',{name:'Worktree fixture',path:root}),root),session=await page.evaluate(projectId=>window.berth.rpc('createSession',{projectId,title:'Original shell',agent:'shell'}),project.id),run=await page.evaluate(sessionId=>window.berth.rpc('start',{sessionId,cols:120,rows:25}),session.id);
    page.on('pageerror',error=>console.error(error));await checkWorktrees(page,{folder,root,project,session,run,packaged});
    await checkInvestigations(page,{folder,root,project,session,run});
  }catch(error){failure=error;if(app){const page=await app.firstWindow();console.error(await page.locator('body').innerText());await page.screenshot({path:`test-results/${packaged?'packaged-':''}worktree-failure.png`}).catch(()=>{});}console.error('Worktree smoke failure:',error);console.error('Daemon log:',await readFile(path.join(folder,'data','logs','daemon.log'),'utf8').then(text=>text.slice(-6000)).catch(()=>''));throw error;}
  finally{try{await cleanupSmoke(app,daemonPid,folder);}catch(error){if(failure)console.error('Worktree smoke cleanup:',error);else throw error;}}
}
