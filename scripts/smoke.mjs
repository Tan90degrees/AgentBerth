import { _electron as electron } from 'playwright';
import headless from '@xterm/headless';
import unicode11 from '@xterm/addon-unicode11';
import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {openRightSidebar,selectProjectForSessions,openNotifications} from './smoke-navigation.mjs';

const { Terminal: HeadlessTerminal } = headless;
const { Unicode11Addon } = unicode11;
const execute = promisify(execFile);
const step = text => console.log(`Smoke: ${text}`);
async function settingsCategory(page, category) {
  await page.getByRole('navigation', {name:'设置分类',exact:true}).getByRole('button', {name:category,exact:true}).click();
}
async function openSettings(page) {
  await page.getByRole('button', {name:'设置',exact:true}).click();
  await settingsCategory(page, '常用设置');
}
async function pluginSettings(page,id){
  const category=({appearance:'外观',agents:'Agent 与 Skills',ssh:'SSH 与 MCP'})[id];
  if(!category)throw new Error('Unknown core settings category: '+id);
  await page.locator('.activity-bar').getByRole('button',{name:'设置',exact:true}).click();
  await settingsCategory(page,category);
  return null;
}
async function closePluginSettings(page){ /* Core settings stay in the settings page; no plugin dialog is opened. */ }

async function assertTerminalGutter(page) {
  await page.waitForFunction(() => {
    const screen = document.querySelector('.terminal-mount .xterm-screen'), bar = document.querySelector('.terminal-mount .scrollbar.vertical'), mount = document.querySelector('.terminal-mount');
    if (!screen || !bar || !mount) return false;
    const s = screen.getBoundingClientRect(), b = bar.getBoundingClientRect(), m = mount.getBoundingClientRect();
    const rows = Number(mount.dataset.rows), rowHeight = rows ? s.height / rows : 0;
    return s.width > 0 && b.width >= 12 && s.right <= b.left + 1 && s.bottom <= m.bottom + 1 && b.right <= m.right + 1 && rowHeight > 0 && m.bottom - s.bottom < rowHeight + 1;
  });
}
async function findTerminalText(page, text) {
  await page.getByRole('button', { name: '查找', exact: true }).click();
  await page.getByLabel('查找终端文字', { exact: true }).fill(text);
  await eventually(async () => {
    await page.getByRole('button', { name: '下一个匹配', exact: true }).click();
    return (await page.getByRole('search').getByRole('status').innerText()).includes('已定位');
  }, 'Terminal text did not arrive: ' + text);
  await page.getByRole('button', { name: '关闭终端查找', exact: true }).click();
  await page.getByRole('button', { name: '到底部', exact: true }).click();
}
async function assertContinuousTuiBar(page, application) {
  const metrics = await page.locator('.terminal-mount').evaluate(mount => {
    const screen = mount.querySelector('.xterm-screen').getBoundingClientRect();
    return { x: screen.x, y: screen.y, width: screen.width, height: screen.height, cols: Number(mount.dataset.cols), rows: Number(mount.dataset.rows), renderer: mount.dataset.renderer };
  });
  assert.equal(metrics.renderer, 'webgl', 'Pixel regression requires the accelerated renderer');
  // The fixture paints column 10 on rows 3 through rows - 2. Sample from
  // cell center to cell center so fractional layout offsets cannot include
  // the blank rows bordering the bar. Every interior seam is still checked.
  const rowHeight = metrics.height / metrics.rows;
  const top = Math.ceil(metrics.y + rowHeight * 2.5);
  const bottom = Math.floor(metrics.y + rowHeight * (metrics.rows - 2.5));
  const strip = { x: Math.round(metrics.x + metrics.width / metrics.cols * 9.5), y: top, width: 1, height: bottom - top };
  assert.ok(strip.height > 0, 'TUI pixel sample spans multiple rows');
  let lastCapture;
  await eventually(async () => {
    lastCapture = await application.evaluate(async ({ BrowserWindow }, rect) => {
      const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage(rect), bytes = image.toBitmap();
      let gaps = 0, firstGap = null;
      for (let i = 0; i < bytes.length; i += 4) {
        const [blue, green, red] = bytes.subarray(i, i + 3);
        if (red > 180 && green > 50 && green < 170 && blue < 90) continue;
        gaps++;
        firstGap ??= { pixel: i / 4, rgb: [red, green, blue] };
      }
      return { size: image.getSize(), pixels: bytes.length / 4, gaps, firstGap };
    }, strip);
    return lastCapture.pixels > 0 && lastCapture.gaps === 0;
  }, 'TUI block scrollbar contains visible gaps between terminal rows').catch(error => {
    console.error('TUI pixel diagnostic:', { metrics, strip, lastCapture });
    throw error;
  });
}
async function eventually(check, description, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (!await check()) { assert.ok(Date.now() < deadline, description); await new Promise(resolve => setTimeout(resolve, 70)); }
}
async function contextItem(page, label, kind = 'session', title) {
  // Async create/delete handlers select their result before dismissing the
  // dialog. Do not open the previous row's menu while that request is pending.
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  if (await page.getByRole('menu').count()) await page.keyboard.press('Escape');
  const row = title ? page.locator(kind === 'project' ? '.project-item' : '.session-item').filter({ hasText: title }) : page.locator(kind === 'project' ? '.project-row.current-project .project-item' : '.session-item.selected');
  await row.click({ button: 'right' });
  const item = page.getByRole('menuitem', { name: label, exact: true }); await item.waitFor(); return item;
}
async function menuAction(page, label, kind = 'session', title) { await (await contextItem(page, label, kind, title)).click(); }
async function waitRunState(page, running) {
  await eventually(async () => {
    const id = await page.locator('.workbench-header').getAttribute('data-session-id');
    const status = await page.evaluate(id => window.berth.rpc('state').then(value => value.sessions.find(item => item.id === id)?.latestRun?.status), id);
    return running ? status === 'running' : !['running', 'stopping'].includes(status ?? '');
  }, 'Run status did not update');
}
async function fileExists(file) { try { await stat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
function shellCommand(script) {
  return process.platform === 'win32' ? `"${process.execPath}" "${script}"` : `'${process.execPath.replaceAll("'", "'\\''")}' '${script.replaceAll("'", "'\\''")}'`;
}
// Read the independent daemon while the renderer is hidden and may be suspended.
async function readDaemonState(runtimeFile) {
  const runtime=JSON.parse(await readFile(runtimeFile,'utf8')),requestId=randomUUID();
  return new Promise((resolve,reject)=>{
    const socket=new WebSocket(`ws://127.0.0.1:${runtime.port}/rpc`,{headers:{Authorization:'Bearer '+runtime.token},perMessageDeflate:false});
    let settled=false;
    const finish=(error,value)=>{if(settled)return;settled=true;clearTimeout(timer);socket.close();if(error)reject(error);else resolve(value);};
    const timer=setTimeout(()=>{socket.terminate();finish(new Error('Hidden-workbench daemon did not answer'));},15000);
    socket.on('open',()=>socket.send(JSON.stringify({id:requestId,method:'state',params:{}})));
    socket.on('message',bytes=>{const response=JSON.parse(bytes.toString());if(response.id===requestId)finish(response.error?new Error(response.error):null,response.result);});
    socket.on('error',error=>finish(error));socket.on('close',()=>{if(!settled)finish(new Error('Hidden-workbench daemon connection closed'));});
  });
}
async function closeApplication(app) {
  if (!app) return;
  const launcherProcess = app.process();
  // A detached daemon may retain inherited pipe handles. Node's child "close"
  // event can then arrive after "exit"; wait for the actual launcher exit.
  let onExit;
  const exited = launcherProcess.exitCode !== null || launcherProcess.signalCode !== null ? Promise.resolve() : new Promise(resolve => { onExit = resolve; launcherProcess.once('exit', onExit); });
  let timer;
  try {
    await Promise.race([exited, app.close(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Electron workbench did not exit within 20s')), 20000); })]);
  } finally { clearTimeout(timer); if (onExit) launcherProcess.removeListener('exit', onExit); }
}
async function forceCleanup(app) {
  if (!app) return;
  const pid = app.process().pid;
  try {
    if (process.platform === 'win32') await execute('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
    else app.process().kill('SIGKILL');
  } catch {}
}

const packaged = process.argv.includes('--packaged');
if (packaged && process.platform !== 'win32') throw new Error('Packaged smoke requires the Windows package built on Windows');
const executablePath = packaged ? path.resolve('release/win-unpacked/AgentBerth.exe') : undefined;
if (executablePath) await stat(executablePath);
// Exercise real canvas glyphs on CI hosts without a physical GPU. Production chooses its native driver.
const launchArgs = [...(process.env.AGENTBERTH_TEST_PRELOAD?['-r',process.env.AGENTBERTH_TEST_PRELOAD]:[]),...(packaged ? [] : [path.resolve('.')]), '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];
if (process.platform === 'linux' && process.getuid?.() === 0) launchArgs.push('--no-sandbox');
const folder = await mkdtemp(path.join(os.tmpdir(), 'berth-desktop-'));
await mkdir('test-results', { recursive: true });
let application;
let daemonPid;
try {
  launchArgs.push('--user-data-dir=' + path.join(folder, 'profile'));
  const env = { ...process.env, AGENTBERTH_DATA_DIR: path.join(folder, 'data') };
  delete env.ELECTRON_RUN_AS_NODE;
  // Own the readiness prompt: ConPTY 1.23 may clip a long temporary cwd
  // while CMD enters ReadConsole in the narrow pane left by the Git tests.
  // Keep real command/output and all later resize/quit assertions unchanged.
  if(process.platform==='win32'){for(const key of Object.keys(env))if(key.toLowerCase()==='prompt')delete env[key];env.PROMPT='BERTH$G';}
  step(`launch ${packaged ? executablePath : 'development application'}`);
  application = await electron.launch({ executablePath, args: launchArgs, env, timeout: 20000 });
  application.on('console', message => console.log(`Main: ${message.text()}`));
  step('wait for window');
  let page = await application.firstWindow({ timeout: 20000 });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') console.error(`Renderer: ${message.text()}`); });
  step('verify application branding and native icons, including the packaged Windows executable');
  const nativeIcons = await application.evaluate(async ({ app, nativeImage }) => {
    const iconPath = (app.isPackaged ? process.resourcesPath : process.cwd()) + '/assets/' + (process.platform === 'win32' ? 'app.ico' : 'app.png');
    function inspect(image) {
      if (image.isEmpty()) return { empty: true, mint: 0 };
      const bitmap = image.toBitmap(); let mint = 0;
      for (let i=0;i<bitmap.length;i+=4) if (bitmap[i+3]>128 && bitmap[i+1]>bitmap[i]+15 && bitmap[i+1]>bitmap[i+2]+15) mint++;
      return { empty: false, mint, size: image.getSize() };
    }
    return { asset: inspect(nativeImage.createFromPath(iconPath)), executable: app.isPackaged && process.platform === 'win32' ? inspect(await app.getFileIcon(process.execPath, { size: 'large' })) : null };
  });
  console.log('Native icon inspection:', JSON.stringify(nativeIcons));
  assert.equal(nativeIcons.asset.empty, false); assert.ok(nativeIcons.asset.mint > 5, 'Native icon has no visible mint brand mark');
  if (nativeIcons.executable) { assert.equal(nativeIcons.executable.empty, false); assert.ok(nativeIcons.executable.mint > 5, 'Packaged EXE retained a missing/default icon'); }
  await page.waitForFunction(() => { const image = document.querySelector('img.brand-mark'); return image?.complete && image.naturalWidth === 512; });
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  assert.equal(await page.evaluate(() => localStorage.getItem('berth.appearance')), null);
  step('create project and session');
  await page.getByRole('button', { name: '添加第一个项目' }).waitFor();
  await page.getByRole('button', { name: '添加第一个项目' }).click();
  await page.getByLabel('项目名称', { exact: true }).fill('AgentBerth 开发');
  await page.locator('.dialog input').nth(1).fill(folder);
  await page.getByRole('dialog').getByRole('button', { name: '添加项目', exact: true }).click();
  step('edit and search project');
  await menuAction(page, '编辑项目', 'project');
  await page.getByLabel('项目名称', { exact: true }).fill('AgentBerth 易用性');
  await page.getByRole('button', { name: '保存项目', exact: true }).click();
  await page.getByRole('heading', { name: 'AgentBerth 易用性', exact: true }).waitFor();
  await page.getByLabel('搜索项目和会话', { exact: true }).fill('不存在的项目');
  await page.locator('.projects .project-item').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.projects .project-item').count(), 0);
  await page.getByLabel('搜索项目和会话', { exact: true }).fill('易用性');
  await page.locator('.projects .project-item').waitFor();
  await page.getByLabel('搜索项目和会话', { exact: true }).fill('');
  step('manage a real Git repository: fetch, fast-forward pull, push, branch switch and first publication');
  const gitFixture=path.join(folder,'.git-fixture');await mkdir(gitFixture);
  const gitRemote=path.join(gitFixture,'remote.git'),gitPeer=path.join(gitFixture,'peer');
  const runGit=async(cwd,args)=>(await execute('git',['-c','commit.gpgsign=false','-C',cwd,...args],{encoding:'utf8',windowsHide:true})).stdout.trim();
  await runGit(folder,['init','--bare','--initial-branch=main',gitRemote]);
  await runGit(folder,['init','--initial-branch=main']);
  await runGit(folder,['config','user.name','Desktop Fixture']);await runGit(folder,['config','user.email','desktop@example.invalid']);await runGit(folder,['config','core.autocrlf','false']);
  await writeFile(path.join(folder,'.gitignore'),'*\n!.gitignore\n!tracked.txt\n!remote.txt\n!local.txt\n');
  await writeFile(path.join(folder,'tracked.txt'),'tracked\n');await runGit(folder,['add','.']);await runGit(folder,['commit','-m','initial']);
  await runGit(folder,['remote','add','origin',gitRemote]);await runGit(folder,['push','-u','origin','main']);await runGit(folder,['clone',gitRemote,gitPeer]);
  await runGit(gitPeer,['config','user.name','Desktop Peer']);await runGit(gitPeer,['config','user.email','peer@example.invalid']);await runGit(gitPeer,['config','core.autocrlf','false']);
  await page.getByRole('button',{name:'Git 管理 AgentBerth 易用性',exact:true}).click();
  let gitDialog=page.getByRole('region',{name:'源代码管理 AgentBerth 易用性',exact:true});
  await eventually(async()=>await gitDialog.locator('.git-heading>strong').innerText()==='main','Git branch was not displayed');
  await gitDialog.getByText('分支与远端',{exact:true}).click();
  await gitDialog.getByText('上游 origin/main · 领先 0 / 落后 0',{exact:true}).waitFor();
  await writeFile(path.join(gitPeer,'remote.txt'),'REMOTE_GIT_READY');await runGit(gitPeer,['add','.']);await runGit(gitPeer,['commit','-m','remote']);await runGit(gitPeer,['push']);
  await gitDialog.getByRole('button',{name:'获取远端',exact:true}).click();
  await gitDialog.getByText('上游 origin/main · 领先 0 / 落后 1',{exact:true}).waitFor();
  await gitDialog.getByRole('button',{name:'拉取',exact:true}).click();await gitDialog.getByText('已快进拉取远端提交',{exact:true}).waitFor();
  assert.equal(await readFile(path.join(folder,'remote.txt'),'utf8'),'REMOTE_GIT_READY');
  await writeFile(path.join(folder,'tracked.txt'),'dirty');await gitDialog.getByRole('button',{name:'刷新状态',exact:true}).click();
  await gitDialog.getByText('未暂存 1',{exact:true}).waitFor();await gitDialog.getByRole('button',{name:'拉取',exact:true}).click();await gitDialog.getByText('已快进拉取远端提交',{exact:true}).waitFor();assert.equal(await readFile(path.join(folder,'tracked.txt'),'utf8'),'dirty');
  await writeFile(path.join(folder,'tracked.txt'),'tracked\n');await writeFile(path.join(folder,'local.txt'),'LOCAL_GIT_READY');await runGit(folder,['add','.']);await runGit(folder,['commit','-m','local']);
  await gitDialog.getByRole('button',{name:'刷新状态',exact:true}).click();await gitDialog.getByText('上游 origin/main · 领先 1 / 落后 0',{exact:true}).waitFor();
  await gitDialog.getByRole('button',{name:'推送',exact:true}).click();await gitDialog.getByText('上游 origin/main · 领先 0 / 落后 0',{exact:true}).waitFor();
  assert.equal(await runGit(gitRemote,['rev-parse','refs/heads/main']),await runGit(folder,['rev-parse','HEAD']));
  await runGit(folder,['branch','feature/ui']);await gitDialog.getByRole('button',{name:'刷新状态',exact:true}).click();
  await gitDialog.getByLabel('切换 Git 分支',{exact:true}).selectOption('feature/ui');await gitDialog.getByRole('button',{name:'切换分支',exact:true}).click();
  await eventually(async()=>await gitDialog.locator('.git-heading>strong').innerText()==='feature/ui','Git branch switch did not refresh');
  step('Git background refresh during pointer activation does not swallow publication');
  const publication=gitDialog.getByRole('button',{name:'发布当前分支',exact:true});
  await eventually(()=>publication.isEnabled(),'Git publication did not become ready');
  await publication.scrollIntoViewIfNeeded();
  const publicationBox=await publication.boundingBox();
  await page.mouse.move(publicationBox.x+publicationBox.width/2,publicationBox.y+publicationBox.height/2);
  await page.mouse.down();
  await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
  assert.equal(await publication.isEnabled(),true,'Background refresh disabled a ready Git action');
  await page.mouse.up();
  await gitDialog.getByText('上游 origin/feature/ui · 领先 0 / 落后 0',{exact:true}).waitFor();
  await gitDialog.getByLabel('切换 Git 分支',{exact:true}).selectOption('main');await gitDialog.getByRole('button',{name:'切换分支',exact:true}).click();
  await eventually(async()=>await gitDialog.locator('.git-heading>strong').innerText()==='main','Git branch switch back failed');
  await page.screenshot({ animations: 'disabled',path:`test-results/${packaged?'packaged-git-manager':'git-manager'}.png`});
  await page.locator('.activity-bar').getByRole('button',{name:'会话',exact:true}).click();
  step('save shell and default Agent settings');
  await openSettings(page);
  step('categorized settings search, empty results, cross-category drafts and hidden-field validation');
  const settingsNav=page.getByRole('navigation',{name:'设置分类',exact:true});
  const settingsSearch=page.getByRole('textbox',{name:'搜索设置',exact:true});
  assert.equal(await settingsNav.getByRole('button',{name:'文件预览',exact:true}).count(),1,'File preview belongs to core settings');
  assert.equal(await settingsNav.getByRole('button',{name:'Agent 与 Skills',exact:true}).count(),1,'Agent registry and Skills belong to core settings');
  assert.equal(await settingsNav.getByRole('button',{name:'SSH 与 MCP',exact:true}).count(),1,'SSH and MCP belong to core settings');
  assert.equal(await settingsNav.getByRole('button',{name:'桌宠',exact:true}).count(),0,'Optional pet configuration stays in Extensions');
  await page.keyboard.press('Control+f');
  assert.equal(await settingsSearch.evaluate(element=>element===document.activeElement),true);
  await settingsSearch.fill('SSH 会话上限');
  await page.getByRole('heading',{name:'搜索结果',exact:true}).waitFor();
  assert.equal(await page.locator('.settings-entry:visible').count(),1,'SSH session limit is a searchable core setting');
  await settingsCategory(page,'终端');
  await page.getByRole('heading',{name:'没有匹配的设置',exact:true}).waitFor();
  await page.getByRole('button',{name:'查看全部设置',exact:true}).click();
  const initialSettings=(await page.evaluate(()=>window.berth.rpc('state'))).settings;
  await settingsCategory(page,'终端');
  await page.getByLabel('终端字号',{exact:true}).fill('17');
  await settingsCategory(page,'后台服务');
  assert.equal(await page.getByLabel('终端字号',{exact:true}).isVisible(),false);
  assert.equal((await page.evaluate(()=>window.berth.rpc('state'))).settings.fontSize,initialSettings.fontSize);
  await settingsCategory(page,'终端');
  assert.equal(await page.getByLabel('终端字号',{exact:true}).inputValue(),'17');
  await page.getByRole('button',{name:'重置终端字号',exact:true}).click();
  assert.equal(await page.getByLabel('终端字号',{exact:true}).inputValue(),String(initialSettings.fontSize));
  await page.getByLabel('终端字号',{exact:true}).fill('17');
  await page.getByRole('button',{name:'取消修改',exact:true}).click();
  await page.getByLabel('默认终端',{exact:true}).selectOption('custom');
  await settingsCategory(page,'后台服务');
  await page.getByRole('button',{name:'保存设置',exact:true}).click();
  await page.getByLabel('终端程序',{exact:true}).waitFor();
  assert.equal(await settingsNav.getByRole('button',{name:'终端',exact:true}).getAttribute('aria-current'),'page');
  await page.getByRole('button',{name:'取消修改',exact:true}).click();
  await settingsCategory(page,'常用设置');
  step('appearance follows system, supports keyboard choice and explicit override');
  await pluginSettings(page,'appearance');
  await page.getByRole('radio', { name: '跟随系统', exact: true }).click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.getByRole('radio', { name: '浅色', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await page.getByRole('radio', { name: '深色', exact: true }).getAttribute('aria-checked'), 'true');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.emulateMedia({ colorScheme: 'light' });
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-' : ''}settings-dark.png` });
  await page.getByRole('radio', { name: '浅色', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-' : ''}settings-light.png` });
  await closePluginSettings(page);
  await openSettings(page);
  await settingsCategory(page, '关于与支持');
  step('show version, copy bounded diagnostics, open data directory and use developer help while disconnected');
  const appInfo = await page.evaluate(() => window.berth.appInfo());
  assert.equal(appInfo.version, JSON.parse(await readFile('package.json','utf8')).version); assert.equal(appInfo.packaged, packaged);
  await page.getByText(`AgentBerth · 泊栈 v${appInfo.version}`, { exact: true }).waitFor();
  await page.getByRole('button', { name: '复制诊断信息', exact: true }).click();
  await page.getByText('诊断信息已复制', { exact: true }).waitFor();
  const diagnostic = await application.evaluate(({ clipboard }) => clipboard.readText());
  assert.ok(diagnostic.includes(appInfo.version) && diagnostic.includes('Electron:') && diagnostic.includes('后台 API:'));
  assert.ok(!diagnostic.includes(folder) && !diagnostic.includes('AgentBerth 易用性'));
  const runtimeToken = JSON.parse(await readFile(path.join(folder, 'data', 'runtime.json'),'utf8')).token;
  assert.ok(!diagnostic.includes(runtimeToken));
  await application.evaluate(({ shell }) => { globalThis.smokeDataOriginal = shell.openPath; globalThis.smokeDataOpened = ''; globalThis.smokeDataCalls=0; shell.openPath = async folder => { globalThis.smokeDataCalls++;globalThis.smokeDataOpened = folder;await new Promise(resolve=>globalThis.smokeDataRelease=resolve);return ''; }; });
  const dataAction=page.getByRole('button',{name:'打开数据目录',exact:true}),dataBox=await dataAction.boundingBox();
  await page.mouse.move(dataBox.x+dataBox.width/2,dataBox.y+dataBox.height/2);await page.mouse.down();
  assert.notEqual(await dataAction.evaluate(button=>getComputedStyle(button).filter),'none','Settings actions show a pressed state');
  await page.mouse.up();
  await page.waitForFunction(()=>document.querySelector('.about-actions button[aria-label="打开数据目录"]')?.getAttribute('aria-busy')==='true');
  assert.equal(await dataAction.isEnabled(),false);await dataAction.dispatchEvent('click');
  await eventually(async()=>(await application.evaluate(()=>globalThis.smokeDataCalls))===1,'Pending actions must not run twice');
  await application.evaluate(()=>globalThis.smokeDataRelease());
  await page.waitForFunction(()=>document.querySelector('.about-actions button[aria-label="打开数据目录"]')?.dataset.feedback==='success');
  await eventually(async () => (await application.evaluate(() => globalThis.smokeDataOpened)) === path.join(folder, 'data'), 'Data directory opener did not target application data');
  await application.evaluate(({ shell }) => { shell.openPath = globalThis.smokeDataOriginal; });
  await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-about' : 'about'}.png` });
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('berth:event', { event: 'connection', data: { connected: false } }));
  await page.locator('.sidebar-bottom').getByText('后台未连接', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '保存设置', exact: true }).isEnabled(), false);
  assert.equal(await page.locator('[data-setting-id="plugins"]').count(),0,'Core settings must not manage plugins');
  assert.equal(await page.locator('[data-setting-id="default-agent"]').count(),1,'Default Agent selection belongs to core settings');
  await page.locator('.activity-bar').getByRole('button',{name:'扩展管理',exact:true}).click();
  await page.getByRole('navigation',{name:'插件分类'}).getByRole('button',{name:/Agent 接入/}).click();
  await page.getByRole('heading',{name:'插件中心'}).waitFor();
  await page.getByRole('navigation',{name:'插件分类'}).getByRole('button',{name:/Agent 接入/}).getAttribute('aria-current').then(value=>assert.equal(value,'page'));
  assert.equal(await page.getByRole('button', { name: '导出插件开发套件并复制指令', exact: true }).count(),0,'Developer tools belong to plugin settings');
  await page.locator('.extension-list').getByRole('button',{name:'配置',exact:true}).first().click();
  const developerSettings=page.getByRole('dialog',{name:/配置插件/});await developerSettings.locator('.plugin-development > summary').click();
  await developerSettings.getByRole('button',{name:'导出插件开发套件并复制指令',exact:true}).waitFor();
  assert.equal(await page.getByRole('button', { name: '复制 Agent 开发指令', exact: true }).count(), 0);
  const cordisPrompt = await page.evaluate(() => window.berth.pluginDevelopmentPrompt());
  assert.ok(cordisPrompt.includes('Cordis') && cordisPrompt.includes('不要生成旧版 Agent JSON'), 'Developer help must use the Cordis-only plugin architecture');
  await developerSettings.getByRole('button',{name:'关闭对话框',exact:true}).click();
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('berth:event', { event: 'connection', data: { connected: true } }));
  await page.locator('.sidebar-bottom').getByText('后台已连接', { exact: true }).waitFor();
  await page.locator('.activity-bar').getByRole('button',{name:'设置',exact:true}).click();
  await settingsCategory(page, '常用设置');
  if (process.platform === 'win32') {
    step('auto-detect PowerShell 7 and launch its real executable');
    await page.getByLabel('默认终端', { exact: true }).selectOption('pwsh');
    assert.equal(await page.getByLabel('PowerShell 7 程序', { exact: true }).inputValue(), '');
    await page.getByRole('button', { name: '保存设置', exact: true }).click();
    await page.getByText('设置已保存', { exact: true }).waitFor();
    await selectProjectForSessions(page,page.locator('.projects .project-item'));
    await menuAction(page, '新建会话', 'project');
    await page.getByLabel('会话名称', { exact: true }).fill('PowerShell 检测验证');
    await page.getByLabel('Agent 类型', { exact: true }).selectOption('shell');
    await page.getByRole('button', { name: '创建并启动', exact: true }).click();
    await waitRunState(page, true);
    const psSession = (await page.evaluate(() => window.berth.rpc('state'))).sessions[0];
    assert.match(psSession.latestRun.shell, /pwsh\.exe$/i);
    await page.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type('Write-Output ("REAL_PWSH_" + $PSVersionTable.PSEdition)'); await page.keyboard.press('Enter');
    const deadline = Date.now() + 12000;
    while (!(await page.evaluate(id => window.berth.rpc('attach', { sessionId: id }), psSession.id)).snapshot.includes('REAL_PWSH_Core')) { assert.ok(Date.now() < deadline); await page.waitForTimeout(80); }
    await assertTerminalGutter(page);
    await menuAction(page, '停止终端', 'session');
    await page.getByRole('dialog').getByRole('button', { name: '停止终端', exact: true }).click();
    await page.getByRole('heading', { name: '终端已停止', exact: true }).waitFor();
    assert.equal(await page.locator('.terminal-mount').count(), 0);
    await menuAction(page, '删除会话', 'session');
    await page.getByRole('button', { name: '确认删除会话', exact: true }).click();
    await openSettings(page);
  }
  await page.getByLabel('默认终端', { exact: true }).selectOption(process.platform === 'win32' ? 'cmd' : 'bash');
  await page.getByLabel('终端字号', { exact: true }).fill('16');
  await page.getByLabel('本机终端上限', { exact: true }).fill('24');
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.getByText('设置已保存', { exact: true }).waitFor();
  await pluginSettings(page,'agents');
  await page.getByLabel('默认 Agent',{exact:true}).selectOption('opencode');
  await closePluginSettings(page);
  await pluginSettings(page,'ssh');
  await page.getByLabel('SSH 会话上限',{exact:true}).fill('8');
  await page.getByRole('button',{name:'保存设置',exact:true}).click();
  await page.getByText('设置已保存',{exact:true}).waitFor();
  await eventually(async()=>(await page.evaluate(()=>window.berth.rpc('state'))).maxSshTerminals===8,'Core SSH limit setting did not save');
  await closePluginSettings(page);
  const limits=await page.evaluate(()=>window.berth.rpc('state'));
  assert.equal(limits.maxActiveTerminals,24);assert.equal(limits.maxSshTerminals,8);
  await selectProjectForSessions(page,page.locator('.projects .project-item'));
  await menuAction(page, '新建会话', 'project');
  assert.equal(await page.getByLabel('Agent 类型', { exact: true }).inputValue(), 'opencode');
  await page.getByLabel('会话名称', { exact: true }).fill('后台驻留验证');
  await page.getByLabel('Agent 类型', { exact: true }).selectOption('shell');
  await page.getByRole('button', { name: '创建并启动' }).click();
  await waitRunState(page, true);
  const shellSession=(await page.evaluate(()=>window.berth.rpc('state'))).sessions[0];
  // A live PTY can precede the initial ConPTY prompt; wait for the shell, not a fixed delay.
  await eventually(async()=>{const value=await page.evaluate(id=>window.berth.rpc('attach',{sessionId:id}),shellSession.id);return process.platform==='win32'?value.snapshot.includes('>'):/[#$]/.test(value.snapshot);},'Shell prompt did not become ready');
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('echo DESKTOP_SMOKE_READY');
  await page.keyboard.press('Enter');
  await eventually(async()=>(await page.evaluate(id=>window.berth.rpc('attach',{sessionId:id}),shellSession.id)).snapshot.split('DESKTOP_SMOKE_READY').length>=3,'Shell did not execute its initial command');
  const before = await page.evaluate(() => window.berth.rpc('state'));
  const original = before.sessions[0].latestRun;
  assert.equal(original.status, 'running');
  if (process.platform === 'win32') assert.deepEqual(before.windowsPty, { backend: 'conpty', buildNumber: Number(os.release().split('.')[2]) });
  assert.match(original.shell, process.platform === 'win32' ? /cmd\.exe$/i : /bash$/);
  step('switch and dismiss cross-project tabs without stopping their terminal processes');
  {
    const rpc = (method, params) => page.evaluate(input => window.berth.rpc(input.method, input.params), { method, params });
    const secondFolder = path.join(folder, 'session-tab-project');
    await mkdir(secondFolder);
    const secondProject = await rpc('createProject', { name: 'Second workspace', path: secondFolder });
    const second = await rpc('createSession', { projectId: secondProject.id, title: 'Cross-project CLI', agent: 'shell' });
    const secondRun = await rpc('start', { sessionId: second.id, cols: 90, rows: 24 });
    const openTabs = page.getByRole('tablist', { name: '已打开会话', exact: true });
    const mainTab = openTabs.getByRole('tab', { name: /^后台驻留验证 · AgentBerth 易用性 · 运行中/ });
    const secondTab = openTabs.getByRole('tab', { name: /^Cross-project CLI · Second workspace · 运行中/ });
    const picker = page.getByRole('combobox', { name: '所有打开或在后台运行的会话', exact: true });
    const current = tab => tab.and(page.locator('[aria-selected="true"]'));
    await secondTab.waitFor();
    await page.getByLabel('搜索项目和会话', { exact: true }).fill('missing sidebar result');
    await page.getByText('没有匹配的项目或会话', { exact: true }).waitFor();
    assert.equal(await page.locator('.projects .project-item').count(), 0);
    await mainTab.focus();
    await page.keyboard.press('ArrowRight');
    await current(secondTab).waitFor();
    await page.keyboard.press('Delete');
    await current(mainTab).waitFor();
    await secondTab.waitFor({ state: 'detached' });
    await picker.locator('optgroup[label="后台运行"] option').filter({ hasText: 'Cross-project CLI' }).waitFor({ state: 'attached' });
    await page.reload();
    await current(mainTab).waitFor();
    assert.equal(await secondTab.count(), 0, 'A dismissed run must stay in the background after reload');
    await picker.selectOption(second.id);
    await current(secondTab).waitFor();
    const sameRun = (await rpc('state')).sessions.find(item => item.id === second.id).latestRun;
    assert.equal(sameRun.id, secondRun.id);
    assert.equal(sameRun.pid, secondRun.pid);
    await page.getByRole('button', { name: /^关闭标签 · 后台驻留验证/ }).click();
    await current(secondTab).waitFor();
    await page.getByRole('button', { name: /^关闭标签 · Cross-project CLI/ }).click();
    await page.getByRole('heading', { name: '选择会话', exact: true }).waitFor();
    assert.equal(await openTabs.getByRole('tab').count(), 0);
    assert.equal(await picker.evaluate(node => node === document.activeElement), true);
    await picker.selectOption(shellSession.id);
    await current(mainTab).waitFor();
    const stopSecond = async () => {
      await rpc('stop', { sessionId: second.id });
      const state = await rpc('state');
      assert.equal(state.sessions.find(item => item.id === second.id).latestRun.status, 'stopped');
    };
    await stopSecond();
    await rpc('start', { sessionId: second.id, cols: 90, rows: 24 });
    await secondTab.waitFor();
    await stopSecond();
    await rpc('deleteProject', { projectId: secondProject.id });
    await openTabs.getByRole('tab', { name: /^Cross-project CLI/ }).waitFor({ state: 'detached' });
  }
  step('Git pull, sync and branch switching remain available with a live terminal and preserve PTY/input/output');
  await runGit(gitPeer,['pull','--ff-only']);await writeFile(path.join(gitPeer,'remote.txt'),'LIVE_REMOTE_GIT_READY');await runGit(gitPeer,['add','.']);await runGit(gitPeer,['commit','-m','live remote']);await runGit(gitPeer,['push']);
  await page.getByRole('button',{name:'Git 管理 AgentBerth 易用性',exact:true}).click();
  gitDialog=page.getByRole('region',{name:'源代码管理 AgentBerth 易用性',exact:true});
  await gitDialog.getByText('分支与远端',{exact:true}).click();
  await gitDialog.getByRole('button',{name:'拉取',exact:true}).click();await gitDialog.getByText('已快进拉取远端提交',{exact:true}).waitFor();
  assert.equal(await readFile(path.join(folder,'remote.txt'),'utf8'),'LIVE_REMOTE_GIT_READY');
  await runGit(folder,['branch','feature/live']);await gitDialog.getByRole('button',{name:'刷新状态',exact:true}).click();
  await gitDialog.getByLabel('切换 Git 分支',{exact:true}).selectOption('feature/live');await gitDialog.getByRole('button',{name:'切换分支',exact:true}).click();
  await gitDialog.getByRole('button',{name:'同步远端',exact:true}).click();await gitDialog.getByText('上游 origin/feature/live · 领先 0 / 落后 0',{exact:true}).waitFor();
  await gitDialog.getByLabel('切换 Git 分支',{exact:true}).selectOption('main');await gitDialog.getByRole('button',{name:'切换分支',exact:true}).click();
  await eventually(async()=>await gitDialog.locator('.git-heading>strong').innerText()==='main','Live branch switch back failed');
  step('browse and filter remote branches, create tracking branches and reuse them without restarting the live terminal');
  await page.evaluate(() => { window.remoteBranchTerminal = document.querySelector('.xterm'); });
  await runGit(gitPeer,['push','origin','HEAD:refs/heads/feature/remote-ui']);
  await gitDialog.getByRole('button',{name:'获取远端',exact:true}).click();
  await eventually(()=>gitDialog.getByRole('button',{name:'获取远端',exact:true}).isEnabled(),'Remote fetch did not complete');
  await gitDialog.getByRole('tab',{name:'远端分支',exact:true}).click();
  await gitDialog.getByLabel('筛选 Git 分支',{exact:true}).fill('remote-ui');
  const remoteSelector = gitDialog.getByLabel('切换 Git 分支',{exact:true});
  await eventually(async()=>await remoteSelector.locator('option').count()===2,'Remote branch filter did not match one branch');
  await remoteSelector.selectOption('refs/remotes/origin/feature/remote-ui');
  assert.equal(await gitDialog.getByLabel('远端分支的本地名称',{exact:true}).inputValue(),'feature/remote-ui');
  await gitDialog.getByRole('button',{name:'切换分支',exact:true}).click();
  await gitDialog.getByText('上游 origin/feature/remote-ui · 领先 0 / 落后 0',{exact:true}).waitFor();
  assert.equal(await runGit(folder,['symbolic-ref','--short','HEAD']),'feature/remote-ui');
  await gitDialog.getByRole('tab',{name:'本地分支',exact:true}).click();
  await gitDialog.getByLabel('切换 Git 分支',{exact:true}).selectOption('main'); await gitDialog.getByRole('button',{name:'切换分支',exact:true}).click();
  await eventually(async()=>await gitDialog.locator('.git-heading>strong').innerText()==='main','Remote checkout did not return to main');
  await gitDialog.getByRole('tab',{name:'远端分支',exact:true}).click();
  await gitDialog.getByLabel('筛选 Git 分支',{exact:true}).fill('remote-ui');
  await remoteSelector.selectOption('refs/remotes/origin/feature/remote-ui');
  await gitDialog.getByText('切换到已有跟踪分支，保留其本地提交。',{exact:true}).waitFor();
  await gitDialog.getByRole('button',{name:'切换分支',exact:true}).click();
  await gitDialog.getByText('上游 origin/feature/remote-ui · 领先 0 / 落后 0',{exact:true}).waitFor();
  await page.screenshot({animations:'disabled',path:`test-results/${packaged?'packaged-git-remote-branches':'git-remote-branches'}.png`});
  await gitDialog.getByRole('tab',{name:'本地分支',exact:true}).click();
  await gitDialog.getByLabel('切换 Git 分支',{exact:true}).selectOption('main'); await gitDialog.getByRole('button',{name:'切换分支',exact:true}).click();
  await eventually(async()=>await gitDialog.locator('.git-heading>strong').innerText()==='main','Remote reuse did not return to main');
  assert.ok(await page.evaluate(()=>window.remoteBranchTerminal===document.querySelector('.xterm')),'Remote switching remounted the terminal');
  const gitRun=(await page.evaluate(()=>window.berth.rpc('state'))).sessions[0].latestRun;
  assert.equal(gitRun.id,original.id);assert.equal(gitRun.pid,original.pid);assert.equal(gitRun.status,'running');
  await eventually(async()=>await gitDialog.getByRole('button',{name:'刷新状态',exact:true}).isEnabled(),'Git operation did not complete');
  await gitDialog.evaluate(element=>{element.scrollTop=0;});
  await page.screenshot({ animations: 'disabled',path:`test-results/${packaged?'packaged-git-live-terminal':'git-live-terminal'}.png`});
  await page.locator('.activity-bar').getByRole('button',{name:'会话',exact:true}).click();
  await page.locator('.xterm-helper-textarea').focus();await page.keyboard.type('echo LIVE_GIT_IO_READY');await page.keyboard.press('Enter');
  await eventually(async()=>(await page.evaluate(id=>window.berth.rpc('attach',{sessionId:id}),before.sessions[0].id)).snapshot.split('LIVE_GIT_IO_READY').length>=3,'Terminal I/O stopped after Git changes');

  step('compact session, project and whole-workbench CPU/memory include process trees without remounting the terminal');
  await page.evaluate(()=>{window.resourceTerminal=document.querySelector('.xterm');});
  const sessionResource=page.locator('.workbench-header [data-resource-scope="session"]');
  const projectResource=page.locator('.project-row [data-resource-scope="project"]');
  const workspaceResource=page.locator('.workspace-resources [data-resource-scope="workspace"]');
  await eventually(async()=>await sessionResource.getAttribute('data-resource-ready')==='true'&&await projectResource.first().getAttribute('data-resource-ready')==='true'&&await workspaceResource.getAttribute('data-resource-ready')==='true','Three resource levels did not receive memory readings');
  await eventually(async()=>{const r=await page.evaluate(()=>window.berth.rpc('resources'));return r.workspace.cpuPercent!==null&&r.sessions[before.sessions[0].id]?.cpuPercent!==null;},'CPU sampling did not warm up');
  const resources=await page.evaluate(()=>window.berth.rpc('resources'));
  assert.equal(resources.desktopIncluded,true);assert.ok(resources.sessions[before.sessions[0].id].memoryBytes>0);
  assert.ok(resources.projects[before.sessions[0].projectId].memoryBytes>=resources.sessions[before.sessions[0].id].memoryBytes);
  assert.ok(resources.workspace.memoryBytes>=resources.projects[before.sessions[0].projectId].memoryBytes);
  assert.match(await workspaceResource.getAttribute('title'),/包含桌面/);
  assert.ok((await page.locator('.workbench-header').boundingBox()).height<=44,'Resources enlarged the flat workspace header');
  assert.ok((await page.locator('.workspace-resources').boundingBox()).height<=22,'Workspace resource display takes too much height');
  assert.ok(await page.evaluate(()=>window.resourceTerminal===document.querySelector('.xterm')),'Resource samples remounted the terminal');
  assert.equal((await page.evaluate(()=>window.berth.rpc('state'))).sessions[0].latestRun.pid,original.pid);
  await page.screenshot({ animations: 'disabled',path:`test-results/${packaged?'packaged-resources':'resources'}.png`});

  step('switch live terminal appearance in place without losing PID, grid, buffer or I/O');
  await page.evaluate(() => { window.themeTerminal = document.querySelector('.terminal-mount .xterm'); });
  const themeGrid = await page.evaluate(id => window.berth.rpc('attach', { sessionId: id }), shellSession.id);
  for (const [theme, label, background] of [['dark', '深色', 'rgb(33, 33, 33)'], ['light', '浅色', 'rgb(255, 255, 255)']]) {
    await page.getByRole('button', { name: `切换为${label}模式`, exact: true }).click();
    await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
    await eventually(async () => await application.evaluate(({ nativeTheme }) => nativeTheme.themeSource) === theme, 'Native chrome did not match explicit theme');
    assert.ok(await page.evaluate(() => window.themeTerminal === document.querySelector('.terminal-mount .xterm')), 'Appearance remounted the PTY view');
    assert.equal(await page.locator('.terminal-host').evaluate(el => getComputedStyle(el).backgroundColor), background);
    const themed = await page.evaluate(id => window.berth.rpc('attach', { sessionId: id }), shellSession.id);
    assert.equal(themed.cols, themeGrid.cols); assert.equal(themed.rows, themeGrid.rows);
    assert.ok(themed.snapshot.includes('LIVE_GIT_IO_READY'));
    const run = (await page.evaluate(() => window.berth.rpc('state'))).sessions.find(item => item.id === shellSession.id).latestRun;
    assert.equal(run.id, original.id); assert.equal(run.pid, original.pid);
    await assertTerminalGutter(page);
    await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-' : ''}theme-${theme}.png` });
  }
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.type('echo APPEARANCE_IO_READY'); await page.keyboard.press('Enter');
  await eventually(async () => (await page.evaluate(id => window.berth.rpc('attach', { sessionId: id }), shellSession.id)).snapshot.split('APPEARANCE_IO_READY').length >= 3, 'Terminal I/O stopped after theme switch');

  assert.equal(await (await contextItem(page, '删除会话')).isEnabled(), false);
  assert.equal(await (await contextItem(page, '删除项目', 'project')).isEnabled(), false);
  await page.keyboard.press('Escape');
  await assertTerminalGutter(page);
  step('flat workspace context keeps the terminal mounted without a fold control');
  const layout = await page.locator('.terminal-mount').evaluate(el => {
    const app = el.closest('.app').getBoundingClientRect();
    const titleBar = document.querySelector('.window-titlebar')?.getBoundingClientRect();
    const sessionTabs = document.querySelector('.session-tabbar')?.getBoundingClientRect();
    // The native title was outside the viewport before adding the colorable
    // overlay. Measure workspace chrome from the same content boundary.
    return { terminalTop: el.getBoundingClientRect().top - app.top, tabBarHeight: sessionTabs?.height ?? 0, appTop: app.top, titleBarBottom: titleBar?.bottom ?? 0 };
  });
  assert.ok(layout.tabBarHeight > 0 && layout.tabBarHeight <= 52, 'Session tabs should fit on one compact row: ' + layout.tabBarHeight);
  const terminalTopWithoutSessionTabs = layout.terminalTop - layout.tabBarHeight;
  assert.ok(terminalTopWithoutSessionTabs <= 150, 'Flat terminal top excluding the session tab row: ' + terminalTopWithoutSessionTabs);
  assert.equal(layout.appTop, layout.titleBarBottom, 'The title bar must not cover the workbench');
  assert.equal(await page.getByRole('button',{name:'折叠顶部信息',exact:true}).count(),0);
  assert.equal(await page.getByRole('button',{name:'展开顶部信息',exact:true}).count(),0);
  assert.equal(await page.locator('.main>.workbench-header').count(),1);
  assert.equal(await page.locator('.project-header,.session-header').count(),0);
  assert.equal((await page.evaluate(() => window.berth.rpc('state'))).sessions[0].latestRun.pid, original.pid);
  await assertTerminalGutter(page);
  await page.screenshot({animations:'disabled',path:`test-results/${packaged?'packaged-':''}compact-workspace.png`});
  step('explicit clipboard paste preserves large Unicode input, order and bracketed paste');
  const pasteScript = path.join(folder, 'paste-reader.cjs'), pasteReady = path.join(folder, 'paste.ready'), pasteResult = path.join(folder, 'paste.json');
  await writeFile(pasteScript, `const fs=require('node:fs');process.stdin.setRawMode(true);process.stdin.setEncoding('utf8');let text='';process.stdin.on('data',data=>{text+=data;if(text.endsWith('\\x1b[201~')){const end=text.indexOf('|BERTH_PASTE_END|');fs.writeFileSync(${JSON.stringify(pasteResult)},JSON.stringify({text:text.slice(6,end),bracketed:text.startsWith('\\x1b[200~')&&end>=6}));process.stdout.write('\\x1b[?2004l');process.stdin.setRawMode(false);process.exit(0);}});process.stdout.write('\\x1b[?2004hPASTE_READER_READY\\r\\n');fs.writeFileSync(${JSON.stringify(pasteReady)},'ready');`);
  await page.evaluate(({ sessionId, runId, data }) => window.berth.rpc('input', { sessionId, runId, data }), { sessionId: before.sessions[0].id, runId: original.id, data: shellCommand(pasteScript) + '\r' });
  await eventually(() => fileExists(pasteReady), 'Paste reader did not start');
  await findTerminalText(page, 'PASTE_READER_READY');
  const pasteText = '中🙂文'.repeat(15000);
  await application.evaluate(async ({ clipboard }, text) => { await clipboard.writeText(text); }, pasteText + '|BERTH_PASTE_END|');
  await page.getByRole('button', { name: '粘贴', exact: true }).click();
  await eventually(() => fileExists(pasteResult), 'Large paste did not reach the real PTY');
  const receivedPaste = JSON.parse(await readFile(pasteResult, 'utf8'));
  assert.equal(receivedPaste.text, pasteText); assert.equal(receivedPaste.bracketed, true);
  assert.equal((await page.evaluate(() => window.berth.rpc('state'))).sessions[0].latestRun.pid, original.pid);
  const keyboardResult = path.join(folder, 'keyboard-paste.txt');
  await application.evaluate(async ({ clipboard }, text) => { await clipboard.writeText(text); }, `echo KEYBOARD_PASTE_READY > "${keyboardResult}"`);
  await page.locator('.xterm-helper-textarea').focus(); await page.keyboard.press('Control+Shift+V');
  await page.locator('.terminal-toolbar [role="status"]').filter({ hasText: '已粘贴' }).waitFor();
  await page.keyboard.press('Enter');
  await eventually(async()=>{try{return (await readFile(keyboardResult,'utf8')).includes('KEYBOARD_PASTE_READY');}catch{return false;}}, 'Keyboard paste did not execute and finish writing in the shell');
  step('search and copy Chinese, emoji, wrapped output and case-sensitive matches');
  const searchScript = path.join(folder, 'search-output.cjs'), wrappedText = 'WRAP_' + '中文🙂'.repeat(45) + '_END', webUrl = 'https://example.com/berth';
  await writeFile(searchScript, `console.log('TERMINAL_SEARCH_UPPER');console.log('terminal_search_upper');console.log('中文🙂查找结果');console.log(${JSON.stringify(wrappedText)});console.log(${JSON.stringify(wrappedText)});console.log(${JSON.stringify(webUrl)});`);
  await page.evaluate(({ sessionId, runId, data }) => window.berth.rpc('input', { sessionId, runId, data }), { sessionId: before.sessions[0].id, runId: original.id, data: shellCommand(searchScript) + '\r' });
  await eventually(async () => (await page.evaluate(id => window.berth.rpc('attach', { sessionId: id }), before.sessions[0].id)).snapshot.includes(webUrl), 'Search output did not arrive');
  const searchHostHeight = (await page.locator('.terminal-mount').boundingBox()).height;
  await page.locator('.xterm-helper-textarea').focus(); await page.keyboard.press('Control+Shift+F');
  const searchBar = page.getByRole('search', { name: '终端查找', exact: true });
  await page.getByLabel('查找终端文字', { exact: true }).fill('中文🙂查找结果');
  assert.equal((await page.locator('.terminal-mount').boundingBox()).height, searchHostHeight, 'Search resized the PTY viewport');
  await searchBar.getByRole('status').filter({ hasText: '已定位' }).waitFor();
  await page.getByRole('button', { name: '复制选中', exact: true }).click();
  await eventually(async () => await application.evaluate(({ clipboard }) => clipboard.readText()) === '中文🙂查找结果', 'Selection copy did not reach clipboard');
  await application.evaluate(async ({ clipboard }) => { await clipboard.writeText('RESET'); });
  await page.locator('.xterm-helper-textarea').focus(); await page.keyboard.press('Control+Shift+C');
  await eventually(async () => await application.evaluate(({ clipboard }) => clipboard.readText()) === '中文🙂查找结果', 'Keyboard copy failed');
  await page.getByLabel('查找终端文字', { exact: true }).fill(wrappedText);
  try { await searchBar.getByRole('status').filter({ hasText: '已定位' }).waitFor(); }
  catch (reason) {
    const attachment = await page.evaluate(id => window.berth.rpc('attach', { sessionId: id }), before.sessions[0].id);
    const raw = await page.evaluate(runId => window.berth.rpc('output', { runId }), original.id);
    console.error('Terminal search diagnostics: ' + JSON.stringify({ windowsPty: before.windowsPty, cols: attachment.cols, rows: attachment.rows, snapshot: attachment.snapshot, raw: raw.slice(-20000) }));
    throw reason;
  }
  await page.getByRole('button', { name: '下一个匹配', exact: true }).click();
  await page.getByRole('button', { name: '上一个匹配', exact: true }).click();
  await page.getByRole('button', { name: '复制选中', exact: true }).click();
  await eventually(async () => await application.evaluate(({ clipboard }) => clipboard.readText()) === wrappedText, 'Wrapped Unicode selection was altered');
  await page.getByLabel('查找终端文字', { exact: true }).fill('TERMINAL_SEARCH_upper');
  await page.getByRole('button', { name: '区分大小写', exact: true }).click();
  await searchBar.getByRole('status').filter({ hasText: '未找到' }).waitFor();
  await page.getByRole('button', { name: '区分大小写', exact: true }).click();
  await searchBar.getByRole('status').filter({ hasText: '已定位' }).waitFor();
  await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-terminal-search' : 'terminal-search'}.png` });
  await page.getByLabel('查找终端文字', { exact: true }).focus(); await page.keyboard.press('Escape');
  await searchBar.waitFor({ state: 'hidden' });
  assert.equal((await page.locator('.terminal-mount').boundingBox()).height, searchHostHeight);
  await page.getByRole('button', { name: '到底部', exact: true }).click();
  await assertTerminalGutter(page);
  step('Ctrl-click opens terminal web links through trusted main-process IPC');
  await application.evaluate(({ shell }) => { globalThis.smokeLinks = []; globalThis.smokeOpenExternal = shell.openExternal; shell.openExternal = async url => { globalThis.smokeLinks.push(url); }; });
  const invalidLinks = await page.evaluate(async () => Promise.all(['file:///C:/Windows/notepad.exe', 'javascript:alert(1)', 'https://user:password@example.com'].map(url => window.berth.openExternal(url).then(() => false, () => true))));
  assert.ok(invalidLinks.every(Boolean));
  const linkSnapshot = await page.evaluate(id => window.berth.rpc('attach', { sessionId: id }), before.sessions[0].id);
  const linkGrid = new HeadlessTerminal({ cols: linkSnapshot.cols, rows: linkSnapshot.rows, allowProposedApi: true, windowsPty: before.windowsPty });
  linkGrid.loadAddon(new Unicode11Addon()); linkGrid.unicode.activeVersion = '11';
  await new Promise(resolve => linkGrid.write(linkSnapshot.snapshot, resolve));
  let linkCell;
  for (let y=0; y<linkGrid.rows; y++) { const text=linkGrid.buffer.active.getLine(linkGrid.buffer.active.baseY+y)?.translateToString(true) ?? ''; const x=text.indexOf(webUrl); if(x>=0)linkCell={x:x+10,y}; }
  assert.ok(linkCell, 'Visible link row missing'); linkGrid.dispose();
  const linkPosition = await page.locator('.terminal-mount').evaluate((mount, cell) => {
    const screen=mount.querySelector('.xterm-screen').getBoundingClientRect();
    return { x:screen.x+(cell.x+.5)*screen.width/Number(mount.dataset.cols), y:screen.y+(cell.y+.5)*screen.height/Number(mount.dataset.rows) };
  }, linkCell);
  await page.mouse.move(linkPosition.x, linkPosition.y); await page.waitForTimeout(100);
  await page.mouse.click(linkPosition.x, linkPosition.y);
  assert.deepEqual(await application.evaluate(() => globalThis.smokeLinks), []);
  await page.keyboard.down('Control'); await page.mouse.click(linkPosition.x, linkPosition.y); await page.keyboard.up('Control');
  await eventually(async () => (await application.evaluate(() => globalThis.smokeLinks)).length === 1, 'Ctrl-click did not open a web link');
  assert.deepEqual(await application.evaluate(() => globalThis.smokeLinks), [webUrl]);
  await application.evaluate(({ shell }) => { shell.openExternal = globalThis.smokeOpenExternal; });
  step('keyboard switcher keeps PTY focus and copies configuration without launching');
  await page.keyboard.press('Control+Shift+P');
  await page.getByRole('dialog', { name: '快速切换', exact: true }).waitFor();
  await page.getByRole('combobox', { name: '搜索项目、会话和操作', exact: true }).fill('后台驻留');
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
  await menuAction(page, '复制项目路径', 'project');
  await page.locator('.notification-item').getByText('项目路径已复制', { exact: true }).first().waitFor();
  assert.equal(await application.evaluate(({ clipboard }) => clipboard.readText()), before.projects[0].path);
  await menuAction(page, '复制会话', 'session');
  assert.equal(await page.getByLabel('创建后立即启动', { exact: true }).isChecked(), false);
  assert.equal(await page.getByLabel('Agent 类型', { exact: true }).inputValue(), 'shell');
  await page.getByLabel('会话名称', { exact: true }).fill('切换测试会话');
  await page.getByRole('button', { name: '创建会话', exact: true }).click();
  await page.getByRole('dialog').waitFor({state:'hidden'});
  await page.getByRole('heading', { name: '切换测试会话', exact: true }).waitFor();
  const copied = (await page.evaluate(() => window.berth.rpc('state'))).sessions.find(item => item.title === '切换测试会话');
  assert.equal(copied.latestRun, null); assert.equal(copied.nativeSessionId, null);
  assert.equal((await page.evaluate(() => window.berth.rpc('state'))).sessions.find(item => item.id === before.sessions[0].id).latestRun.pid, original.pid);
  step('cycle sessions by keyboard without changing the running PID or stealing dialogs');
  await page.keyboard.press('Control+Tab');
  await page.getByRole('heading', { name: '后台驻留验证', exact: true }).waitFor();
  await page.waitForFunction(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
  await page.keyboard.press('Control+Shift+Tab');
  await page.getByRole('heading', { name: '切换测试会话', exact: true }).waitFor();
  const treeSearch=page.getByLabel('搜索项目和会话', { exact: true });
  await treeSearch.fill('驻留');
  assert.equal(await treeSearch.inputValue(),'驻留','Tree search input must retain the query after session creation completes');
  await page.waitForFunction(() => document.querySelector('input[aria-label="搜索项目和会话"]')?.value==='驻留'&&document.querySelectorAll('.session-item').length === 1);
  await page.keyboard.press('Control+Tab');
  await page.getByRole('heading', { name: '后台驻留验证', exact: true }).waitFor();
  await page.keyboard.press('Control+Tab');
  await page.getByRole('heading', { name: '后台驻留验证', exact: true }).waitFor();
  await page.getByLabel('搜索项目和会话', { exact: true }).fill('');
  await page.waitForFunction(() => document.querySelectorAll('.session-item').length === 2);
  await page.keyboard.press('Control+Tab');
  await page.getByRole('heading', { name: '切换测试会话', exact: true }).waitFor();
  await page.keyboard.press('Control+Shift+P');
  await page.getByRole('dialog', { name: '快速切换', exact: true }).waitFor();
  await page.keyboard.press('Control+Tab');
  await page.getByRole('heading', { name: '切换测试会话', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  step('dirty form stays intact after Escape, cancel and repeated keyboard navigation');
  await page.keyboard.press('Control+Shift+N');
  await page.getByLabel('会话名称', { exact: true }).fill('保留表单内容');
  await page.keyboard.press('Control+Tab');
  assert.equal(await page.getByLabel('会话名称', { exact: true }).inputValue(), '保留表单内容');
  await page.getByRole('heading', { name: '切换测试会话', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('heading', { name: '放弃未保存的修改？', exact: true }).waitFor();
  await page.getByRole('button', { name: '继续编辑', exact: true }).click();
  assert.equal(await page.getByLabel('会话名称', { exact: true }).inputValue(), '保留表单内容');
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('button', { name: '放弃修改', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  step('remember last selected session separately for each project');
  const otherFolder = path.join(folder, 'other-project'); await mkdir(otherFolder);
  await page.keyboard.press('Control+Shift+O');
  await page.getByLabel('项目名称', { exact: true }).fill('切换测试项目');
  await page.getByLabel('项目目录', { exact: true }).fill(otherFolder);
  await page.getByRole('dialog').getByRole('button', { name: '添加项目', exact: true }).click();
  await page.getByRole('heading', { name: '切换测试项目', exact: true }).waitFor();
  await page.keyboard.press('Control+Shift+N');
  await page.getByLabel('会话名称', { exact: true }).fill('辅助项目会话');
  await page.getByLabel('Agent 类型', { exact: true }).selectOption('shell');
  await page.getByLabel('创建后立即启动', { exact: true }).uncheck();
  await page.getByRole('button', { name: '创建会话', exact: true }).click();
  await page.getByRole('heading', { name: '辅助项目会话', exact: true }).waitFor();
  await selectProjectForSessions(page,page.locator('.projects .project-item').filter({ hasText: 'AgentBerth 易用性' }));
  await page.getByRole('heading', { name: '切换测试会话', exact: true }).waitFor();
  await page.locator('.session-list .session-item').filter({ hasText: '后台驻留验证' }).click();
  await selectProjectForSessions(page,page.locator('.projects .project-item').filter({ hasText: '切换测试项目' }));
  await page.getByRole('heading', { name: '辅助项目会话', exact: true }).waitFor();
  await selectProjectForSessions(page,page.locator('.projects .project-item').filter({ hasText: 'AgentBerth 易用性' }));
  await page.getByRole('heading', { name: '后台驻留验证', exact: true }).waitFor();
  step('context menu targets an unselected session and project without switching or stopping the current terminal');
  const otherState = await page.evaluate(() => window.berth.rpc('state'));
  const otherProject = otherState.projects.find(item => item.name === '切换测试项目');
  const temporarySession = await page.evaluate(projectId => window.berth.rpc('createSession', { projectId, title: '右键临时会话', agent: 'shell' }), otherProject.id);
  const selectedBefore = await page.locator('.workbench-header').getAttribute('data-session-id');
  await menuAction(page, '重命名会话', 'session', '右键临时会话');
  assert.equal(await page.getByLabel('会话名称', { exact: true }).inputValue(), '右键临时会话');
  await page.getByLabel('会话名称', { exact: true }).fill('右键目标已改名');
  await page.getByRole('button', { name: '保存名称', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.workbench-header').getAttribute('data-session-id'), selectedBefore);
  await menuAction(page, '编辑项目', 'project', '切换测试项目');
  assert.equal(await page.getByLabel('项目目录', { exact: true }).inputValue(), otherProject.path);
  await page.getByRole('button', { name: '取消', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.workbench-header').getAttribute('data-session-id'), selectedBefore);
  await menuAction(page, '删除会话', 'session', '右键目标已改名');
  await page.getByRole('button', { name: '确认删除会话', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.ok(!(await page.evaluate(() => window.berth.rpc('state'))).sessions.some(item => item.id === temporarySession.id));
  assert.equal(await page.locator('.workbench-header').getAttribute('data-session-id'), selectedBefore);
  assert.equal((await page.evaluate(() => window.berth.rpc('state'))).sessions.find(item => item.id === before.sessions[0].id).latestRun.pid, original.pid);
  await page.locator('.project-row.current-project .project-item').focus(); await page.keyboard.press('Shift+F10');
  await page.getByRole('menu', { name: '项目操作', exact: true }).waitFor();
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.getByRole('menuitem', { name: '重命名项目', exact: true }).evaluate(element => element === document.activeElement), true);
  await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-sidebar-menu' : 'sidebar-menu'}.png` });
  await page.keyboard.press('Escape');
  await page.locator('.session-list .session-item').filter({ hasText: '切换测试会话' }).click();
  await menuAction(page, '删除会话', 'session');
  await page.getByRole('button', { name: '确认删除会话', exact: true }).click();
  await page.getByRole('heading', { name: '后台驻留验证', exact: true }).waitFor();
  await page.getByRole('button', { name: '快速切换', exact: false }).click();
  await page.getByRole('combobox', { name: '搜索项目、会话和操作', exact: true }).fill('切换测试项目');
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: '辅助项目会话', exact: true }).waitFor();
  await menuAction(page, '删除项目', 'project');
  await page.getByRole('button', { name: '确认删除项目', exact: true }).click();
  await page.getByRole('heading', { name: '后台驻留验证', exact: true }).waitFor();
  step('edit running session name without changing its terminal');
  await menuAction(page, '编辑会话', 'session');
  assert.equal(await page.getByLabel('Agent 类型', { exact: true }).isEnabled(), false);
  await page.getByLabel('会话名称', { exact: true }).fill('后台驻留验证');
  await page.getByRole('button', { name: '保存会话', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  step('single sidebar collapses projects without recreating or stopping the terminal');
  step('new-output labels remain distinct from running status and clear only when the terminal is viewed');
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus());
  await page.getByRole('tab', { name: '运行记录', exact: true }).click();
  await page.evaluate(({sessionId,runId})=>window.berth.rpc('input',{sessionId,runId,data:'echo OUTPUT_BADGE_SMOKE\r'}),{sessionId:before.sessions[0].id,runId:original.id});
  const outputReminder=page.locator(`.session-row[data-session-id="${before.sessions[0].id}"] .output-badge`);
  await outputReminder.waitFor();
  assert.equal(await outputReminder.innerText(),'新输出');
  await page.getByRole('button', { name: '收起项目 AgentBerth 易用性', exact: true }).click();
  await page.locator('.project-row.current-project .output-badge').waitFor();
  await page.getByRole('button', { name: '展开项目 AgentBerth 易用性', exact: true }).click();
  await outputReminder.waitFor();
  await page.getByRole('tab', { name: '终端', exact: true }).click();
  await outputReminder.waitFor({state:'hidden'});
  assert.equal(await page.locator('.session-sidebar').count(), 0);
  await page.evaluate(() => { window.smokeTerminal = document.querySelector('.xterm'); });
  await page.getByRole('button', { name: '收起项目 AgentBerth 易用性', exact: true }).click();
  await page.locator('.session-list .session-item').waitFor({ state: 'hidden' });
  assert.ok(await page.evaluate(() => window.smokeTerminal === document.querySelector('.xterm')));
  assert.equal((await page.evaluate(() => window.berth.rpc('state'))).sessions[0].latestRun.pid, original.pid);
  await page.getByRole('button', { name: '展开项目 AgentBerth 易用性', exact: true }).click();
  await page.locator('.session-list .session-item').waitFor();
  step('keep navigation and resize responsive while real terminal output streams');
  const streamScript = path.join(folder, 'stream.cjs');
  await writeFile(streamScript, "let n=0;const tick=setInterval(()=>{process.stdout.write('FLOW_'+n+' '+'.'.repeat(240)+'\\n');if(++n===400){clearInterval(tick);console.log('FLOW_DONE');}},5);");
  const streamCommand = process.platform === 'win32' ? `"${process.execPath}" "${streamScript}"` : `'${process.execPath.replaceAll("'", "'\\''")}' '${streamScript.replaceAll("'", "'\\''")}'`;
  await page.evaluate(({ sessionId, runId, data }) => window.berth.rpc('input', { sessionId, runId, data }), { sessionId: before.sessions[0].id, runId: original.id, data: streamCommand + '\r' });
  await page.evaluate(() => {
    window.smokeFrameGaps = []; window.smokeMeasureFrames = true;
    let previous = performance.now();
    function sample(now) { window.smokeFrameGaps.push(now - previous); previous = now; if (window.smokeMeasureFrames) requestAnimationFrame(sample); }
    requestAnimationFrame(sample);
  });
  step('drag sidebar, check keyboard/reset controls and persist width');
  const separator = page.getByRole('separator', { name: '调整侧栏宽度', exact: true });
  const handle = await separator.boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + 150);
  await page.mouse.down(); await page.mouse.move(handle.x + 85, handle.y + 150, { steps: 15 }); await page.mouse.up();
  let sidebarWidth = Math.round(await page.locator('.sidebar:not(.sidebar-right)').evaluate(element => element.getBoundingClientRect().width));
  assert.ok(sidebarWidth >= 350 && sidebarWidth <= 380, String(sidebarWidth));
  assert.ok(await page.evaluate(() => window.smokeTerminal === document.querySelector('.xterm')));
  await separator.focus(); await page.keyboard.press('ArrowLeft');
  assert.equal(Number(await separator.getAttribute('aria-valuenow')), sidebarWidth - 10);
  await separator.dblclick();
  assert.equal(Number(await separator.getAttribute('aria-valuenow')), 280);
  await separator.focus(); await page.keyboard.press('ArrowRight');
  sidebarWidth = 290;
  assert.equal(await page.evaluate(() => localStorage.getItem('berth.sidebarWidth')), String(sidebarWidth));
  step('collapse the sidebar to a rail without replacing the terminal, then restore its saved width');
  await page.getByRole('button',{name:'折叠会话侧栏',exact:true}).click();
  assert.equal(await page.getByRole('button',{name:'展开会话侧栏',exact:true}).getAttribute('aria-pressed'),'false');
  assert.equal(Math.round((await page.locator('.sidebar:not(.sidebar-right)').boundingBox()).width),0);
  assert.equal(await separator.isVisible(),false);
  assert.equal(await page.locator('#sidebar-content').isVisible(),false);
  assert.equal(await page.evaluate(()=>window.smokeTerminal===document.querySelector('.xterm')),true);
  assert.equal(await page.evaluate(()=>localStorage.getItem('berth.sidebarWidth')),String(sidebarWidth));
  await page.screenshot({animations:'disabled',path:`test-results/${packaged?'packaged-':''}sidebar-collapsed.png`});
  await openRightSidebar(page,'文件');
  assert.equal(Math.round((await page.locator('.sidebar:not(.sidebar-right)').boundingBox()).width),0,'Opening files must not expand the session sidebar');
  assert.equal(await page.getByRole('tab',{name:'文件',exact:true}).getAttribute('aria-selected'),'true');
  await page.locator('.activity-bar').getByRole('button',{name:'会话',exact:true}).click();
  await page.getByRole('button',{name:'折叠会话侧栏',exact:true}).focus();await page.keyboard.press('ControlOrMeta+b');
  await page.getByRole('button',{name:'展开会话侧栏',exact:true}).waitFor();
  await page.keyboard.press('ControlOrMeta+b');await separator.waitFor();
  assert.equal(Math.round((await page.locator('.sidebar:not(.sidebar-right)').boundingBox()).width),sidebarWidth);
  assert.equal(await page.evaluate(()=>window.smokeTerminal===document.querySelector('.xterm')),true);

  await page.getByLabel('搜索项目和会话', { exact: true }).fill('驻留');
  await page.locator('.session-list .session-item').waitFor();
  await page.getByLabel('搜索项目和会话', { exact: true }).fill('');
  const streamDeadline = Date.now() + 15000;
  while (!(await page.evaluate(id => window.berth.rpc('attach', { sessionId: id }), before.sessions[0].id)).snapshot.includes('FLOW_DONE')) {
    assert.ok(Date.now() < streamDeadline, 'Terminal stream did not finish');
    await page.waitForTimeout(60);
  }
  const frameGaps = await page.evaluate(() => { window.smokeMeasureFrames = false; return window.smokeFrameGaps; });
  const sortedGaps = frameGaps.slice(3).sort((a, b) => a - b), p95 = sortedGaps[Math.floor(sortedGaps.length * .95)] ?? 0;
  console.log(`Interactive stream: ${frameGaps.length} frames, p95 gap ${p95.toFixed(1)}ms`);
  assert.ok(frameGaps.length > 10 && p95 < 350, 'Navigation stalled during output: p95 ' + p95);
  assert.ok(await page.evaluate(() => window.smokeTerminal === document.querySelector('.xterm')));

  await assertTerminalGutter(page);
  step('resize a full-screen Unicode TUI, settle both grids, switch away and restore without restarting');
  const tuiScript = path.join(folder, process.platform === 'win32' ? 'resize-tui.ps1' : 'resize-tui.cjs');
  if (process.platform === 'win32') await writeFile(tuiScript, '\ufeff' + await readFile(new URL('../tests/fixtures/mouse-tui.ps1', import.meta.url), 'utf8'));
  else await writeFile(tuiScript, `let done=false,clicks=0,legacy=false,paused=false;process.stdout.write('\\x1b[?1049h\\x1b[?1000h\\x1b[?1006h');function draw(){const [c,r]=process.stdout.getWindowSize();process.stdout.write('\\x1b[H\\x1b[2JTUI_RESIZE_READY\\x1b[2;1HSIZE_'+c+'x'+r+'\\x1b[3;1H'+('中文🙂'.repeat(Math.max(1,Math.floor((c-6)/6))))+Array.from({length:Math.max(0,r-4)},(_,i)=>'\\x1b['+(i+3)+';10H\\x1b[38;2;255;102;0m█\\x1b[0m').join('')+'\\x1b[4;20HMOUSE_'+(legacy?'LEGACY_':'SGR_')+clicks+(paused?'\\x1b[5;20HCOPY_READY':'')+'\\x1b['+r+';1HTUI_FOOTER\\x1b[K');}draw();process.stdout.on('resize',draw);const timer=setInterval(()=>{if(!paused)draw();},60);function finish(){if(done)return;done=true;clearInterval(timer);process.stdout.removeListener('resize',draw);process.stdin.setRawMode(false);process.stdin.pause();process.stdout.write('\\x1b[?1000l\\x1b[?1006l\\x1b[?1049lTUI_RESIZE_DONE\\r\\n');process.exit(0);}process.stdin.setRawMode(true);process.stdin.resume();process.stdin.on('data',data=>{if(data.includes(3))finish();else if(data.includes(112)){paused=true;draw();}else if(data.includes(114)){paused=false;draw();}else if(data.includes(108)){legacy=true;paused=false;process.stdout.write('\\x1b[?1006l');}else if((!legacy&&/\\x1b\\[<0;[0-9]+;[0-9]+M/.test(data.toString()))||(legacy&&data.includes(Buffer.from('\\x1b[M '))))clicks++;});process.on('SIGINT',finish);setTimeout(finish,60000);`);
  await page.evaluate(({ sessionId, runId, data }) => window.berth.rpc('input', { sessionId, runId, data }), { sessionId: before.sessions[0].id, runId: original.id, data: (process.platform === 'win32' ? `powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "${tuiScript}"` : shellCommand(tuiScript)) + '\r' });
  await findTerminalText(page, 'TUI_RESIZE_READY');
  const bounds = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
  step('stress continuous native resizing and maximize/restore with redraw-on-resize Unicode TUI');
  await page.evaluate(({sessionId,runId}) => window.berth.rpc('input',{sessionId,runId,data:'p'}), {sessionId:before.sessions[0].id,runId:original.id});
  await findTerminalText(page, 'COPY_READY');
  await page.evaluate(() => {
    window.resizeTicks = []; window.resizeLastTick = performance.now();
    window.resizeTimer = setInterval(() => { const now = performance.now(); window.resizeTicks.push(now - window.resizeLastTick); window.resizeLastTick = now; }, 16);
  });
  // Collect a useful sample on both fast and throttled CI compositors.
  const resizeSampleDeadline = Date.now() + 5000; let resizeSamples = 0;
  for (let i = 0; i < 24 || (resizeSamples < 20 && Date.now() < resizeSampleDeadline); i++) {
    await application.evaluate(({ BrowserWindow }, i) => BrowserWindow.getAllWindows()[0].setSize(1030 + (i % 8) * 29, 710 + (i % 5) * 17), i);
    await page.waitForTimeout(12);
    if (i >= 23 && i % 4 === 3) resizeSamples = await page.evaluate(() => window.resizeTicks.length);
  }
  // Xvfb has no window manager; exercise the native maximize state on Windows.
  if (process.platform === 'win32') {
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].maximize());
    await eventually(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized()), 'Native maximize did not finish');
    await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].unmaximize());
    await eventually(() => application.evaluate(({ BrowserWindow }) => !BrowserWindow.getAllWindows()[0].isMaximized()), 'Native restore did not finish');
  }
  // Native window resizing may suspend compositor frames. Timer gaps measure
  // JS responsiveness during the drag; measure rendering again after settling.
  const resizeGaps = await page.evaluate(() => { clearInterval(window.resizeTimer); return window.resizeTicks.slice(3).sort((a,b) => a-b); });
  const resizeP95 = resizeGaps[Math.floor(resizeGaps.length * .95)] ?? 0;
  console.log(`Continuous TUI resize: ${resizeGaps.length} event-loop samples, p95 gap ${resizeP95.toFixed(1)}ms`);
  assert.ok(resizeGaps.length > 5 && resizeP95 < 350, 'Continuous resizing stalled the renderer event loop: p95 ' + resizeP95);
  for (const [width, height] of [[1100, 720], [1280, 820], [1030, 710], [1200, 780]]) {
    await application.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height]);
    await eventually(async () => {
      const native = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentBounds());
      const view = await page.evaluate(() => ({width: innerWidth,height: innerHeight}));
      return native.width === view.width && native.height === view.height;
    }, 'Renderer viewport did not receive the native resize');
    let gridDiagnostic;
    await eventually(async () => {
      const snapshot = await page.evaluate(id => window.berth.rpc('attach', { sessionId: id }), before.sessions[0].id);
      const size = await page.locator('.terminal-mount').evaluate(element => (() => { const cols=Number(element.dataset.cols),rows=Number(element.dataset.rows),screen=element.querySelector('.xterm-screen').getBoundingClientRect();return {cols,rows,renderer:element.dataset.renderer,fitCols:Math.floor((element.clientWidth-14)/(screen.width/cols)),fitRows:Math.floor(element.clientHeight/(screen.height/rows))}; })());
      gridDiagnostic = { window: [width,height], renderer: [size.cols,size.rows], daemon: [snapshot.cols,snapshot.rows], mode: size.renderer, snapshot: snapshot.snapshot.slice(-200) };
      return size.cols === size.fitCols && size.rows === size.fitRows && size.cols === snapshot.cols && size.rows === snapshot.rows && snapshot.snapshot.includes('SIZE_'+size.cols+'x'+size.rows);
    }, 'Renderer/PTY dimensions or full-screen TUI did not settle').catch(error => { console.error('TUI grid diagnostic:',gridDiagnostic); throw error; });
    await eventually(async () => {
      await page.getByRole('button', { name: '查找', exact: true }).click();
      const size=await page.locator('.terminal-mount').evaluate(el=>({cols:el.dataset.cols,rows:el.dataset.rows}));
      await page.getByLabel('查找终端文字', { exact: true }).fill('SIZE_'+size.cols+'x'+size.rows);
      await page.getByRole('button', {name:'下一个匹配',exact:true}).click();
      const found=(await page.getByRole('search').getByRole('status').innerText()).includes('已定位');
      await page.getByRole('button', {name:'关闭终端查找',exact:true}).click();
      return found;
    }, 'Current TUI size was not searchable after resizing');
    await assertContinuousTuiBar(page, application);
    await assertTerminalGutter(page);
  }
  await page.evaluate(() => {
    window.settledResizeFrames = []; let last = performance.now();
    const frame = now => { window.settledResizeFrames.push(now - last); last = now; if (window.settledResizeFrames.length < 16) requestAnimationFrame(frame); };
    requestAnimationFrame(frame);
  });
  await page.waitForFunction(() => window.settledResizeFrames.length >= 16, undefined, { timeout: 5000 });
  const settledGaps = await page.evaluate(() => window.settledResizeFrames.slice(3).sort((a,b) => a-b));
  const settledP95 = settledGaps[Math.floor(settledGaps.length * .95)];
  console.log(`Settled TUI resize: p95 frame gap ${settledP95.toFixed(1)}ms`);
  assert.ok(settledP95 < 350, 'Rendering remained slow after resizing: p95 ' + settledP95);
  assert.ok(await page.evaluate(() => window.smokeTerminal === document.querySelector('.xterm')), 'Resize remounted the terminal');
  const clickTui = async () => {
    const screen = await page.locator('.terminal-mount .xterm-screen').boundingBox();
    const rows = Number(await page.locator('.terminal-mount').getAttribute('data-rows'));
    await page.mouse.click(screen.x + 30, screen.y + screen.height / rows * 5.5);
  };
  await page.evaluate(({sessionId,runId}) => window.berth.rpc('input',{sessionId,runId,data:'r'}), {sessionId:before.sessions[0].id,runId:original.id});
  await clickTui(); await findTerminalText(page, 'MOUSE_SGR_1');
  await openSettings(page);
  await selectProjectForSessions(page,page.locator('.projects .project-item'));
  await findTerminalText(page, 'TUI_RESIZE_READY');
  step('restored TUI accepts SGR clicks, modifier selection/copy and legacy mouse reports');
  await clickTui(); await findTerminalText(page, 'MOUSE_SGR_2');
  await page.evaluate(({sessionId,runId}) => window.berth.rpc('input',{sessionId,runId,data:'p'}), {sessionId:before.sessions[0].id,runId:original.id});
  await findTerminalText(page, 'COPY_READY');
  const screen = await page.locator('.terminal-mount .xterm-screen').boundingBox();
  const grid = await page.locator('.terminal-mount').evaluate(el => ({cols:Number(el.dataset.cols),rows:Number(el.dataset.rows)}));
  const selectionModifier = process.platform === 'darwin' ? 'Alt' : 'Shift';
  await page.keyboard.down(selectionModifier);
  await page.mouse.move(screen.x + 1, screen.y + screen.height / grid.rows * .5); await page.mouse.down();
  await page.mouse.move(screen.x + screen.width / grid.cols * 16.2, screen.y + screen.height / grid.rows * .5, {steps:8}); await page.mouse.up();
  await page.keyboard.up(selectionModifier);
  await page.getByRole('button', {name:'复制选中',exact:true}).click();
  await eventually(async () => (await application.evaluate(({clipboard}) => clipboard.readText())).includes('TUI_RESIZE_READY'), 'Restored TUI mouse selection/copy failed');
  if (process.platform === 'win32') {
    // ConPTY decodes SGR input into console records; legacy binary mouse input
    // is exercised by the POSIX fixture, where it is a supported PTY protocol.
    await page.evaluate(({sessionId,runId}) => window.berth.rpc('input',{sessionId,runId,data:'r'}), {sessionId:before.sessions[0].id,runId:original.id});
  } else {
    await page.evaluate(({sessionId,runId}) => window.berth.rpc('input',{sessionId,runId,data:'l'}), {sessionId:before.sessions[0].id,runId:original.id});
    await findTerminalText(page, 'MOUSE_LEGACY_2');
    await clickTui(); await findTerminalText(page, 'MOUSE_LEGACY_3');
  }
  // Capture a completed, static TUI frame rather than a periodic ConPTY redraw.
  await page.evaluate(({sessionId,runId}) => window.berth.rpc('input',{sessionId,runId,data:'p'}), {sessionId:before.sessions[0].id,runId:original.id});
  await findTerminalText(page, 'COPY_READY');
  await findTerminalText(page, 'TUI_FOOTER');
  await assertContinuousTuiBar(page, application);
  assert.equal((await page.evaluate(() => window.berth.rpc('state'))).sessions[0].latestRun.pid, original.pid);
  await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-tui-resize' : 'tui-resize'}.png` });
  step('graphics context loss falls back without restarting the live terminal');
  await page.evaluate(() => { window.lossTerminal = document.querySelector('.xterm'); const gl=[...document.querySelectorAll('.terminal-mount .xterm-screen canvas')].map(canvas=>canvas.getContext('webgl2')).find(Boolean); const extension=gl?.getExtension('WEBGL_lose_context'); if(!extension)throw new Error('Context-loss fixture unavailable'); extension.loseContext(); });
  await page.waitForFunction(() => document.querySelector('.terminal-mount')?.dataset.renderer === 'dom');
  assert.ok(await page.evaluate(() => window.lossTerminal === document.querySelector('.xterm')));
  assert.equal((await page.evaluate(() => window.berth.rpc('state'))).sessions[0].latestRun.pid, original.pid);
  await findTerminalText(page, 'TUI_RESIZE_READY');
  await assertTerminalGutter(page);
  await page.evaluate(({ sessionId, runId }) => window.berth.rpc('input', { sessionId, runId, data: '\x03' }), { sessionId: before.sessions[0].id, runId: original.id });
  await findTerminalText(page, 'TUI_RESIZE_DONE');
  await application.evaluate(({ BrowserWindow }, bounds) => BrowserWindow.getAllWindows()[0].setBounds(bounds), bounds);
  await assertTerminalGutter(page);
  step('changing defaults preserves actual running shell identity');
  await openSettings(page);
  await page.getByLabel('默认终端', { exact: true }).selectOption(process.platform === 'win32' ? 'powershell' : 'auto');
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.getByText('设置已保存', { exact: true }).waitFor();
  await selectProjectForSessions(page,page.locator('.projects .project-item'));
  assert.ok((await page.locator('.terminal-footer').innerText()).includes(path.basename(original.shell)));
  assert.equal((await page.evaluate(() => window.berth.rpc('state'))).sessions[0].latestRun.pid, original.pid);
  step('choose custom executable using native dialog while PTY keeps running');
  await openSettings(page);
  await page.getByLabel('默认终端', { exact: true }).selectOption('custom');
  await application.evaluate(({ dialog }) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => { dialog.showOpenDialog = original; throw new Error('模拟文件选择失败'); };
  });
  await page.getByRole('button', { name: '选择程序', exact: true }).click();
  await page.getByRole('region',{name:'应用设置',exact:true}).getByRole('alert').filter({ hasText: '模拟文件选择失败' }).waitFor();
  assert.equal(await page.getByLabel('默认终端', { exact: true }).inputValue(), 'custom');
  await page.waitForFunction(()=>document.querySelector('button[aria-label="选择程序"]')?.dataset.feedback==='error');
  await application.evaluate(({dialog})=>{const original=dialog.showOpenDialog;dialog.showOpenDialog=async()=>{dialog.showOpenDialog=original;return {canceled:true,filePaths:[]};};});
  await page.getByRole('button',{name:'选择程序',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('button[aria-label="选择程序"]')?.dataset.feedback==='idle');
  assert.equal(await page.getByLabel('终端程序',{exact:true}).inputValue(),'');
  await application.evaluate(({ dialog }, file) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => { dialog.showOpenDialog = original; return { canceled: false, filePaths: [file] }; };
  }, original.shell);
  await page.getByRole('button', { name: '选择程序', exact: true }).click();
  await page.waitForFunction(file => document.querySelector('input[aria-label="终端程序"]')?.value === file, original.shell);
  await page.getByLabel('启动参数', { exact: true }).fill(process.platform === 'win32' ? '/D' : '-i');
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.getByText('设置已保存', { exact: true }).waitFor();
  await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-settings' : 'settings'}.png` });
  assert.equal((await page.evaluate(() => window.berth.rpc('state'))).sessions[0].latestRun.pid, original.pid);
  await selectProjectForSessions(page,page.locator('.projects .project-item'));
  await page.getByLabel('搜索项目和会话', { exact: true }).fill('不存在');
  await page.locator('.session-list .session-item').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.session-list .session-item').count(), 0);
  await page.getByLabel('搜索项目和会话', { exact: true }).fill('驻留');
  await page.locator('.session-list .session-item').waitFor();
  await page.getByLabel('搜索项目和会话', { exact: true }).fill('');
  await page.getByLabel('筛选会话', { exact: true }).selectOption('opencode');
  await page.locator('.session-list .session-item').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.session-list .session-item').count(), 0);
  await page.getByLabel('筛选会话', { exact: true }).selectOption('all');
  step('unsaved settings survive page navigation and remain unapplied');
  await page.keyboard.press('Control+,');
  await page.getByLabel('终端字号', { exact: true }).fill('19');
  await selectProjectForSessions(page,page.locator('.projects .project-item'));
  await page.keyboard.press('Control+,');
  assert.equal(await page.getByLabel('终端字号', { exact: true }).inputValue(), '19');
  assert.equal((await page.evaluate(() => window.berth.rpc('state'))).settings.fontSize, 16);
  await selectProjectForSessions(page,page.locator('.projects .project-item'));
  step('hide and reconnect terminal');
  await page.getByRole('button', { name: '收起终端' }).click();
  await page.getByRole('heading', { name: '终端已收起' }).waitFor();
  await page.getByRole('button', { name: '接回终端', exact: true }).last().click();
  await page.locator('.xterm-helper-textarea').waitFor();
  step('close and show native window');
  // Closing the native window hides it; second-instance launch can show it again.
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
  assert.equal(await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false);
  const hidden = await readDaemonState(path.join(folder,'data','runtime.json'));
  assert.equal(hidden.sessions[0].latestRun.pid, original.pid);
  assert.equal(hidden.sessions[0].latestRun.status, 'running');
  await application.evaluate(({ app, BrowserWindow }) => { BrowserWindow.getAllWindows()[0].show(); app.emit('activate'); });
  await page.locator('.xterm-helper-textarea').waitFor();
  await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-workbench' : 'workbench'}.png` });
  assert.equal(errors.length, 0, errors.join('\n'));
  daemonPid = JSON.parse(await readFile(path.join(folder, 'data', 'runtime.json'), 'utf8')).pid;
  // Playwright's close exits the entire Electron main process, not just the window.
  await page.getByRole('button', { name: '切换为深色模式', exact: true }).click();
  step('tray quit path stops all terminals and the detached daemon');
  await page.locator('.projects .project-item').filter({hasText:'AgentBerth 易用性'}).click();
  await page.getByRole('button',{name:'折叠会话侧栏',exact:true}).click();
  const quittingDaemon = daemonPid;
  await closeApplication(application); application = null;
  assert.throws(() => process.kill(quittingDaemon, 0), /ESRCH/);
  assert.throws(() => process.kill(original.pid, 0), /ESRCH/);
  await assert.rejects(stat(path.join(folder, 'data', 'runtime.json')), /ENOENT/);
  await assert.rejects(stat(path.join(folder, 'data', 'daemon.lock')), /ENOENT/);
  await assert.rejects(stat(path.join(folder, 'data', 'pet-hook.json')), /ENOENT/, 'Shutdown state events must not remount disposed desktop plugins');
  step('reopen workbench and automatically restore only previously running sessions');
  application = await electron.launch({ executablePath, args: launchArgs, env, timeout: 20000 });
  page = await application.firstWindow({ timeout: 20000 });
  page.setDefaultTimeout(15000);
  await page.getByRole('heading', { name: '后台驻留验证', exact: true }).waitFor();
  assert.equal(await page.getByRole('button',{name:'展开顶部信息',exact:true}).count(),0);
  assert.equal(await page.locator('.main>.workbench-header').count(),1);
  await eventually(async () => (await page.evaluate(() => window.berth.rpc('state'))).recovery?.status === 'completed', 'Workspace restoration did not complete');
  const after = await page.evaluate(() => window.berth.rpc('state'));
  assert.notEqual(after.sessions[0].latestRun.id, original.id);
  assert.equal(after.sessions[0].latestRun.status, 'running');
  assert.deepEqual(after.recovery.errors, []);
  assert.ok(after.recovery.restored >= 1);
  daemonPid = JSON.parse(await readFile(path.join(folder, 'data', 'runtime.json'), 'utf8')).pid;
  assert.notEqual(daemonPid, quittingDaemon);
  await page.getByRole('button',{name:'展开会话侧栏',exact:true}).waitFor();
  assert.equal(Math.round((await page.locator('.sidebar:not(.sidebar-right)').boundingBox()).width),0,'Collapsed state must survive restart');
  await page.getByRole('button',{name:'展开会话侧栏',exact:true}).click();
  assert.equal(Number(await page.getByRole('separator',{name:'调整侧栏宽度',exact:true}).getAttribute('aria-valuenow')), sidebarWidth);
  assert.equal(await page.getByRole('button',{name:'SSH 面板',exact:true}).getAttribute('aria-expanded'),'false','Plugin teardown on tray exit must not reopen the SSH dock on next launch');
  assert.equal(await page.getByRole('button', { name: '展开项目 AgentBerth 易用性', exact: true }).getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('.projects .project-item').filter({hasText:'AgentBerth 易用性'}).getAttribute('aria-expanded'),'false','Project label collapse survives reopening');
  await page.getByRole('button', { name: '展开项目 AgentBerth 易用性', exact: true }).click();
  assert.equal(after.settings.terminal.profile, 'custom');
  assert.equal(after.settings.terminal.executable, original.shell);
  assert.equal(after.settings.defaultAgent, 'opencode');
  assert.equal(after.settings.fontSize, 16);
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  assert.equal(await page.evaluate(() => localStorage.getItem('berth.appearance')), 'dark');
  step('unsaved settings survive workbench restart and can be discarded');
  await page.keyboard.press('Control+,');
  assert.equal(await page.getByLabel('终端字号', { exact: true }).inputValue(), '19');
  await page.getByRole('button', { name: '取消修改', exact: true }).click();
  assert.equal(await page.getByLabel('终端字号', { exact: true }).inputValue(), '16');
  assert.equal(await page.getByLabel('本机终端上限', { exact: true }).inputValue(), '24');
  await pluginSettings(page,'ssh');
  assert.equal(await page.getByLabel('SSH 会话上限', { exact: true }).inputValue(), '8');
  await closePluginSettings(page);
  await selectProjectForSessions(page,page.locator('.projects .project-item'));
  const snapshot = await page.evaluate(id => window.berth.rpc('attach', { sessionId: id }), after.sessions[0].id);
  assert.doesNotMatch(snapshot.snapshot, /FLOW_DONE/, 'A restored terminal must not replay historical output or commands');
  const retainedLog = await page.evaluate(runId => window.berth.rpc('output', { runId }), original.id);
  assert.match(retainedLog, /DESKTOP_SMOKE_READY/);
  assert.match(retainedLog, /FLOW_DONE/);
  step('automatically restored terminal has a fresh run, then stops normally');
  await waitRunState(page, true);
  assert.notEqual((await page.evaluate(() => window.berth.rpc('state'))).sessions[0].latestRun.id, original.id);
  const activeRun = (await page.evaluate(() => window.berth.rpc('state'))).sessions[0].latestRun;
  await page.getByRole('tab', { name: '运行记录', exact: true }).click();
  await page.getByRole('button', { name: `删除运行记录 ${activeRun.id.slice(0,8)}`, exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: `删除运行记录 ${activeRun.id.slice(0,8)}`, exact: true }).isDisabled(), true);
  await assert.rejects(page.evaluate(runId => window.berth.rpc('deleteRun', { runId }), activeRun.id), /先停止/);
  await page.getByRole('tab', { name: '终端', exact: true }).click();
  await menuAction(page, '停止终端', 'session');
  await page.getByRole('dialog').getByRole('button', { name: '停止终端', exact: true }).click();
  await waitRunState(page, false);
  step('stopped terminal shows a clean state and opens retained output read-only');
  await page.getByRole('heading', { name: '终端已停止', exact: true }).waitFor();
  assert.equal(await page.locator('.terminal-mount').count(), 0);
  await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-stopped' : 'stopped'}.png` });
  await page.getByRole('button', { name: '查看本次输出', exact: true }).click();
  await page.locator('.output-host .xterm-screen').waitFor();
  await page.getByText('本次运行输出 · 只读', { exact: true }).waitFor();
  assert.equal(await page.locator('.xterm-helper-textarea').evaluate(element => element.readOnly), true);
  assert.equal(await page.getByRole('button', { name: '粘贴', exact: true }).count(), 0);
  await assertTerminalGutter(page);
  await page.evaluate(() => { window.themeOutput = document.querySelector('.output-host .xterm'); });
  await page.getByRole('button', { name: '切换为浅色模式', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  assert.ok(await page.evaluate(() => window.themeOutput === document.querySelector('.output-host .xterm')), 'Appearance remounted read-only output');
  await page.getByRole('button', { name: '切换为深色模式', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.getByRole('button', { name: '返回列表', exact: true }).click();
  await page.locator('.run-item').first().waitFor();
  step('retained run output supports read-only search and selection copy');
  await page.locator('.run-item').filter({ hasText: original.id.slice(0, 8) }).click();
  await page.getByRole('button', { name: '查找', exact: true }).click();
  await page.getByLabel('查找终端文字', { exact: true }).fill('FLOW_DONE');
  await page.getByRole('search').getByRole('status').filter({ hasText: '已定位' }).waitFor();
  await page.getByRole('button', { name: '复制选中', exact: true }).click();
  await eventually(async () => await application.evaluate(({ clipboard }) => clipboard.readText()) === 'FLOW_DONE', 'Read-only output copy failed');
  // Recovery history remains accessible without changing terminal geometry.
  await openNotifications(page);
  await page.locator('.notification-item').filter({ hasText: '上次会话恢复完成' }).waitFor();
  assert.equal(await page.locator('.workspace-recovery').count(), 0);
  await page.getByRole('button', { name: '收起通知中心', exact: true }).click();
  await page.locator('.notification-panel').waitFor({ state: 'hidden' });
  await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-output-search' : 'output-search'}.png` });
  await page.getByRole('button', { name: '关闭终端查找', exact: true }).click();
  await assertTerminalGutter(page);
  step('delete a finished record, undo from the toast, then clear remaining history');
  await page.getByRole('button', { name: '删除此记录', exact: true }).click();
  await eventually(async () => await page.locator('.run-item').filter({ hasText: original.id.slice(0,8) }).count() === 0, 'Deleted record stayed in the list');
  await assert.rejects(page.evaluate(runId => window.berth.rpc('output', { runId }), original.id), /不存在/);
  // The log stays on disk while the undo receipt is valid.
  assert.ok((await stat(path.join(folder, 'data', 'logs', original.id + '.log'))).isFile());
  await page.getByRole('button', { name: '撤销', exact: true }).click();
  // A restored run is reopened automatically so the recovered output is visible.
  await eventually(async () => await page.getByRole('button', { name: '返回列表', exact: true }).count() === 1, 'Undo did not reopen the run output');
  await assert.ok((await page.evaluate(runId => window.berth.rpc('output', { runId }), original.id)).includes('FLOW_DONE'));
  await page.getByRole('button', { name: '返回列表', exact: true }).click();
  await eventually(async () => await page.locator('.run-item').filter({ hasText: original.id.slice(0,8) }).count() === 1, 'Undo did not restore the run record');
  await page.getByRole('button', { name: '清除已结束记录', exact: true }).click();
  await page.getByRole('heading', { name: '尚无运行记录', exact: true }).waitFor();
  await openNotifications(page);await page.locator('.notification-item').filter({ hasText: '已删除' }).last().getByRole('button', { name: '关闭提示', exact: true }).click();
  await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-cleared-runs' : 'cleared-runs'}.png` });
  await page.getByRole('button',{name:'收起通知中心',exact:true}).click();
  await page.getByRole('tab', { name: '终端', exact: true }).click();
  await page.getByRole('heading', { name: '会话已就绪', exact: true }).waitFor();
  step('select an installed Agent provider in core Agent settings');
  await pluginSettings(page,'agents');
  const defaultAgentField = page.getByLabel('默认 Agent', { exact: true });
  if (await defaultAgentField.inputValue() !== 'opencode') {
    await defaultAgentField.selectOption('opencode');
    await eventually(async()=>(await page.evaluate(()=>window.berth.rpc('state'))).settings.defaultAgent==='opencode','Core Agent default did not save');
  }
  assert.equal(await defaultAgentField.inputValue(), 'opencode');
  await closePluginSettings(page);
  await selectProjectForSessions(page,page.locator('.projects .project-item'));
  step('create OpenCode without starting, link ID and import native export through IPC');
  await menuAction(page, '新建会话', 'project');
  await page.getByLabel('会话名称', { exact: true }).fill('OpenCode 会话');
  assert.equal(await page.getByLabel('Agent 类型', { exact: true }).inputValue(), 'opencode');
  await page.getByLabel('创建后立即启动', { exact: true }).uncheck();
  await page.getByRole('button', { name: '创建会话', exact: true }).click();
  await page.getByRole('heading', { name: 'OpenCode 会话', exact: true }).waitFor();
  await page.getByRole('tab', { name: '对话历史', exact: true }).click();
  await page.getByRole('button', { name: '关联会话 ID', exact: true }).click();
  await page.getByLabel('原生会话 ID', { exact: true }).fill('ses_smoke');
  await page.getByRole('button', { name: '保存关联', exact: true }).click();
  await (await contextItem(page, '恢复原生会话')).waitFor(); await page.keyboard.press('Escape');
  const exportPath = path.join(folder, 'session.json');
  await writeFile(exportPath, JSON.stringify({ info: { id: 'ses_smoke', directory: folder }, messages: [
    { info: { role: 'user', time: { created: Date.now() } }, parts: [{ type: 'text', text: 'OpenCode 原生导出验证' }] },
    { info: { role: 'assistant', time: { created: Date.now() } }, parts: [{ type: 'text', text: '对话与项目已关联' }] },
  ] }));
  await application.evaluate(({ dialog }, file) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => { dialog.showOpenDialog = original; return { canceled: false, filePaths: [file] }; };
  }, exportPath);
  await page.getByRole('button', { name: '关联 JSON', exact: true }).click();
  await page.getByText('对话与项目已关联', { exact: true }).waitFor();
  await page.screenshot({ animations: 'disabled', path: `test-results/${packaged ? 'packaged-opencode' : 'opencode'}.png` });
  await page.getByRole('button', { name: '复制 ID', exact: true }).click();
  assert.equal(await application.evaluate(({ clipboard }) => clipboard.readText()), 'ses_smoke');
  step('preserve multiple OpenCode imports and paginate the saved conversation catalog');
  const nativeBrowser = page.getByRole('region', { name: '原生会话列表' });
  for (let i=0;i<7;i++) {
    const file = path.join(folder, `session-${i}.json`);
    await writeFile(file, JSON.stringify({ info: { id: `ses_extra_${i}`, directory: folder }, messages: [{ info: { role: 'user' }, parts: [{type:'text',text:`保存会话 ${i} 🙂`}] }] }));
    await page.evaluate(({sessionId,file}) => window.berth.rpc('importHistory',{sessionId,path:file}), {sessionId:(await page.evaluate(()=>window.berth.rpc('state'))).sessions.find(item=>item.title==='OpenCode 会话').id,file});
  }
  await nativeBrowser.getByText('共 8 条 · 第 1 页',{exact:true}).waitFor();
  await eventually(async()=>await nativeBrowser.locator('.native-item').count()===5,'Saved history first page did not finish loading');
  await nativeBrowser.getByRole('button',{name:'下一页',exact:true}).click();
  await nativeBrowser.getByText('共 8 条 · 第 2 页',{exact:true}).waitFor();
  await eventually(async()=>await nativeBrowser.locator('.native-item').count()===3,'Saved history page did not change');
  await nativeBrowser.getByRole('button',{name:'上一页',exact:true}).click();
  await nativeBrowser.getByText('共 8 条 · 第 1 页',{exact:true}).waitFor();
  await page.getByLabel('搜索原生会话',{exact:true}).fill('ses_smoke');
  await nativeBrowser.getByText('共 1 条 · 第 1 页',{exact:true}).waitFor();
  await page.getByRole('button',{name:'关联会话 ses_smoke',exact:true}).click();
  await page.getByText('对话与项目已关联',{exact:true}).waitFor();
  await eventually(async()=>await page.locator('.native-list').getAttribute('aria-busy')==='false','Native history list still loading');
  await page.screenshot({ animations: 'disabled',path:`test-results/${packaged?'packaged-native-catalog':'native-catalog'}.png`});
  step('copy linked Agent configuration without duplicating its native identity or process');
  await menuAction(page, '复制会话', 'session');
  await page.getByLabel('会话名称', { exact: true }).fill('OpenCode 配置副本');
  assert.equal(await page.getByLabel('创建后立即启动', { exact: true }).isChecked(), false);
  await page.getByRole('button', { name: '创建会话', exact: true }).click();
  await page.getByRole('heading', { name: 'OpenCode 配置副本', exact: true }).waitFor();
  const nativeCopy = (await page.evaluate(() => window.berth.rpc('state'))).sessions.find(item => item.title === 'OpenCode 配置副本');
  assert.equal(nativeCopy.nativeSessionId, null); assert.equal(nativeCopy.transcriptPath, null); assert.equal(nativeCopy.latestRun, null);
  await menuAction(page, '删除会话', 'session');
  await page.getByRole('button', { name: '确认删除会话', exact: true }).click();
  await page.getByRole('heading', { name: 'OpenCode 会话', exact: true }).waitFor();
  step('update backend without losing settings or conversations');
  await openSettings(page);
  await settingsCategory(page, '后台服务');
  await page.getByRole('button', { name: '重启后台', exact: true }).click();
  await page.getByRole('button', { name: '确认重启后台', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const previousDaemon = daemonPid;
  daemonPid = JSON.parse(await readFile(path.join(folder, 'data', 'runtime.json'), 'utf8')).pid;
  assert.notEqual(daemonPid, previousDaemon);
  const restarted = await page.evaluate(() => window.berth.rpc('state'));
  assert.equal(restarted.settings.defaultAgent, 'opencode');
  assert.equal(restarted.sessions[0].nativeSessionId, 'ses_smoke');
  await selectProjectForSessions(page,page.locator('.projects .project-item'));
  // Custom Agent installation and configuration is covered by the Cordis
  // plugin integration smoke, not the retired standalone Agent manager.
  step('MCP configuration and remote session usability');
  await pluginSettings(page,'ssh');
  await page.getByRole('button', { name: '复制 MCP 配置', exact: true }).click();
  await page.waitForFunction(()=>document.querySelector('.mcp-actions button[aria-label="复制 MCP 配置"]')?.dataset.feedback==='success');
  assert.equal(await page.getByRole('button',{name:'复制给 Agent 的说明',exact:true}).count(),0);
  assert.equal(await page.getByText('无需复制额外提示词',{exact:false}).count(),0,'Implementation help must not appear as interface copy');
  const mcpConfiguration = JSON.parse(await application.evaluate(({ clipboard }) => clipboard.readText())).mcpServers.agentberth;
  assert.equal(mcpConfiguration.env.ELECTRON_RUN_AS_NODE, '1');
  assert.ok(path.isAbsolute(mcpConfiguration.command));
  await stat(mcpConfiguration.args[0]);
  const beforeMcpMetrics=await page.evaluate(()=>window.berth.rpc('mcpMetrics'));
  const metricEvents=[{callId:randomUUID(),tool:'terminal_execute',success:true},{callId:randomUUID(),tool:'terminal_read_output',success:false}];
  await page.evaluate(async events=>{for(const event of [...events,events[0]])await window.berth.rpc('mcpRecordCall',event);},metricEvents);
  await eventually(async()=>Number(await page.getByLabel('MCP 调用次数',{exact:true}).innerText())===beforeMcpMetrics.total+2,'MCP call counts update by event');
  assert.equal(await page.getByLabel('MCP 调用失败次数',{exact:true}).innerText(),String(beforeMcpMetrics.failed+1));
  assert.equal(await page.getByLabel('MCP 调用成功率',{exact:true}).innerText(),((beforeMcpMetrics.succeeded+1)/(beforeMcpMetrics.total+2)*100).toFixed(1)+'%');
  await page.screenshot({animations:'disabled',path:`test-results/${packaged?'packaged-':''}mcp-call-stats.png`});

  step('saved SSH profile uses blank identity defaults and supports password editing/deletion');
  await page.getByRole('button',{name:'新建 SSH 连接',exact:true}).click();
  assert.equal(await page.getByLabel('SSH 地址',{exact:true}).inputValue(),'');
  assert.equal(await page.getByLabel('SSH 用户名',{exact:true}).inputValue(),'');
  assert.equal(await page.getByLabel('SSH 密码',{exact:true}).inputValue(),'');
  assert.equal(await page.getByLabel('SSH 端口',{exact:true}).inputValue(),'22');
  await page.getByLabel('连接别名',{exact:true}).fill('smoke-server');
  await page.getByLabel('SSH 地址',{exact:true}).fill('example.invalid');
  await page.getByLabel('SSH 用户名',{exact:true}).fill('example-user');
  await page.getByLabel('SSH 密码',{exact:true}).fill('fixture-display-password');
  await page.getByRole('button',{name:'保存连接',exact:true}).click();
  const profileRow=page.locator('.ssh-profile').filter({hasText:'smoke-server'});
  await profileRow.getByRole('button',{name:'编辑',exact:true}).click();
  assert.equal(await page.getByLabel('SSH 密码',{exact:true}).inputValue(),'');
  await page.getByLabel('连接别名',{exact:true}).fill('smoke-server-edited');
  await page.getByRole('button',{name:'保存连接',exact:true}).click();
  await page.locator('.ssh-profile').filter({hasText:'smoke-server-edited'}).getByRole('button',{name:'删除',exact:true}).click();
  await eventually(async()=> (await page.evaluate(()=>window.berth.rpc('sshConnections'))).length===0,'SSH profile was not deleted');
  await closePluginSettings(page);
  await selectProjectForSessions(page,page.locator('.projects .project-item'));
  await menuAction(page, '新建会话', 'project');
  assert.equal(await page.getByLabel('运行位置',{exact:true}).count(),0,'Local session creation must not expose SSH');
  assert.equal(await page.getByLabel('SSH 连接',{exact:true}).count(),0);
  await page.getByRole('button',{name:'取消',exact:true}).click();
  await page.getByRole('button',{name:'SSH 面板',exact:true}).click();
  const dock=page.getByRole('region',{name:'SSH 实时终端',exact:true});await dock.waitFor();
  const heightHandle=dock.getByRole('separator',{name:'调整终端高度',exact:true});
  await heightHandle.focus();await heightHandle.press('Home');
  await eventually(async()=>Math.abs((await dock.boundingBox()).height-120)<2,'SSH minimum panel height did not apply');
  await heightHandle.press('ArrowUp');
  await eventually(async()=>Math.abs((await dock.boundingBox()).height-130)<2,'Keyboard terminal height adjustment did not apply');
  const heightGrip=await heightHandle.boundingBox();
  await page.mouse.move(heightGrip.x+heightGrip.width/2,heightGrip.y+3);await page.mouse.down();await page.mouse.move(heightGrip.x+heightGrip.width/2,heightGrip.y-77,{steps:8});await page.mouse.up();
  await eventually(async()=>Math.abs((await dock.boundingBox()).height-210)<3,'Dragging terminal height did not apply');
  assert.equal(await page.evaluate(()=>document.body.classList.contains('terminal-height-resizing')),false);
  await page.getByRole('button',{name:'SSH 面板',exact:true}).click();await dock.waitFor({state:'hidden'});
  await page.getByRole('button',{name:'SSH 面板',exact:true}).click();await dock.waitFor();
  assert.ok(Math.abs((await dock.boundingBox()).height-210)<3,'Terminal height must survive collapsing the dock');
  await heightHandle.dblclick();
  assert.equal(await dock.getByRole('button',{name:'新建 SSH 会话',exact:true}).count(),0,'Normal SSH setup only asks for server information');
  await dock.getByRole('button',{name:'服务器',exact:true}).click();
  await page.getByRole('dialog',{name:'SSH 服务器',exact:true}).waitFor();
  await page.getByRole('button',{name:'新建 SSH 连接',exact:true}).click();
  assert.equal(await page.getByLabel('SSH 地址',{exact:true}).inputValue(),'');
  assert.equal(await page.getByLabel('SSH 用户名',{exact:true}).inputValue(),'');
  await page.screenshot({animations:'disabled',path:`test-results/${packaged?'packaged-':''}remote-session-config.png`});
  await page.getByRole('button',{name:'取消',exact:true}).click();
  await page.getByRole('button',{name:'关闭对话框',exact:true}).click();
  // A stopped legacy session seeds the viewer on both platforms; Agent-driven
  // saved-server create/update/close/delete and SFTP use real protocol tests.
  const remoteSession=await page.evaluate(host=>window.berth.rpc('createRemoteSession',{title:'远程终端演示',remote:{host,directory:'/tmp'}}),process.env.AGENTBERTH_SSH_TEST_HOST||'dev-server');
  await dock.getByLabel('SSH 终端',{exact:true}).selectOption(remoteSession.id);
  await dock.getByRole('heading',{name:'远程终端演示',exact:true}).waitFor();
  step('SSH panel detaches once, retains selection and docks on native close');
  const beforePopout=await page.evaluate(()=>({project:localStorage.getItem('berth.project'),session:localStorage.getItem('berth.session'),selections:localStorage.getItem('berth.selections')}));
  const popoutAlternate=await page.evaluate(host=>window.berth.rpc('createRemoteSession',{title:'弹窗切换测试',remote:{host,directory:'/tmp'}}),process.env.AGENTBERTH_SSH_TEST_HOST||'dev-server');
  const popupEvent=application.waitForEvent('window');
  await dock.getByRole('button',{name:'在独立窗口打开',exact:true}).click();
  const popup=await popupEvent;await popup.locator('.ssh-window').waitFor();
  await popup.getByRole('heading',{name:'远程终端演示',exact:true}).waitFor();
  assert.equal(await page.locator('.ssh-dock').count(),0,'Only the popup may render the SSH viewport');
  assert.equal(await popup.locator('.sidebar').count(),0,'Detached SSH must not duplicate the workbench');
  assert.equal(await popup.getByLabel('SSH 终端',{exact:true}).inputValue(),remoteSession.id);
  await popup.getByLabel('SSH 终端',{exact:true}).selectOption(popoutAlternate.id);
  await popup.getByRole('heading',{name:'弹窗切换测试',exact:true}).waitFor();
  await popup.getByLabel('SSH 终端',{exact:true}).selectOption(remoteSession.id);
  await popup.getByRole('button',{name:'SSH 会话操作',exact:true}).click();
  await popup.getByRole('menuitem',{name:'编辑会话',exact:true}).click();
  await popup.getByRole('dialog',{name:'编辑 SSH 会话',exact:true}).waitFor();
  await popup.getByRole('button',{name:'取消',exact:true}).click();
  await page.getByRole('button',{name:'SSH 面板',exact:true}).click();
  assert.equal((await application.windows()).length,2,'Opening SSH again must focus the existing window');
  await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(value=>value.webContents.getURL().includes('view=ssh')).setSize(640,360));
  await popup.waitForFunction(()=>document.querySelector('.ssh-dock').getBoundingClientRect().bottom<=window.innerHeight+1);
  await popup.screenshot({animations:'disabled',path:`test-results/${packaged?'packaged-':''}ssh-popout-compact.png`});
  await popup.close();await dock.waitFor();
  assert.equal(await dock.getByLabel('SSH 终端',{exact:true}).inputValue(),remoteSession.id);
  const popupAgainEvent=application.waitForEvent('window');
  await dock.getByRole('button',{name:'在独立窗口打开',exact:true}).click();
  const popupAgain=await popupAgainEvent;await popupAgain.getByRole('button',{name:'放回主窗口',exact:true}).click();
  await dock.waitFor();
  assert.deepEqual(await page.evaluate(()=>({project:localStorage.getItem('berth.project'),session:localStorage.getItem('berth.session'),selections:localStorage.getItem('berth.selections')})),beforePopout,'SSH window must not change local project/session selection');
  await page.evaluate(id=>window.berth.rpc('deleteSession',{sessionId:id}),popoutAlternate.id);
  assert.equal((await page.evaluate(()=>window.berth.rpc('state'))).sessions.filter(value=>value.remote).length,1,'Popout must not create SSH sessions');

  assert.equal(remoteSession.remote.directory, '/tmp');
  assert.equal((await page.evaluate(()=>window.berth.rpc('state'))).projects.find(item=>item.id===remoteSession.projectId).remoteWorkspace,true,'SSH creation must use its independent workspace');
  await dock.waitFor();
  await dock.getByRole('button',{name:'SSH 会话操作',exact:true}).click();
  assert.equal(await page.getByRole('menuitem',{name:'新建会话',exact:true}).count(),0,'SSH menu must not create a local session');
  await page.getByRole('menuitem',{name:'新建 SSH 会话',exact:true}).click();
  await page.getByRole('dialog',{name:'新建 SSH 会话',exact:true}).waitFor();
  await page.getByRole('button',{name:'取消',exact:true}).click();
  await dock.getByRole('button',{name:'SSH 会话操作',exact:true}).click();
  await page.getByRole('menuitem',{name:'编辑会话',exact:true}).click();
  await page.getByRole('dialog',{name:'编辑 SSH 会话',exact:true}).waitFor();
  assert.equal(await page.getByLabel('远端工作目录',{exact:true}).inputValue(),'/tmp');
  assert.equal(await page.getByLabel('Agent 类型',{exact:true}).count(),0);
  await page.getByRole('button',{name:'取消',exact:true}).click();
  assert.equal(await page.locator('.projects .session-item').filter({hasText:'远程终端演示'}).count(),0,'Remote sessions belong in the dock, not the sidebar');
  const beforeSshToggle=await page.evaluate(()=>window.berth.rpc('state'));
  for(let index=0;index<4;index++){
    await page.getByRole('button',{name:'SSH 面板',exact:true}).click();await dock.waitFor({state:'hidden'});
    await page.getByRole('button',{name:'SSH 面板',exact:true}).click();await dock.waitFor();
    assert.equal(await page.locator('.ssh-dock').count(),1,'SSH toggles must not append a dock');
  }
  assert.equal((await page.evaluate(()=>window.berth.rpc('state'))).sessions.length,beforeSshToggle.sessions.length,'Opening the SSH view must not create sessions');
  let localSshObserver;
  if (process.env.AGENTBERTH_SSH_TEST_HOST) {
    localSshObserver=await page.evaluate(async projectId=>{
      const session=await window.berth.rpc('createSession',{projectId,title:'本机与 SSH 同时观察',agent:'shell',terminal:{profile:'bash',executable:'',args:[]}});
      await window.berth.rpc('start',{sessionId:session.id,cols:100,rows:30});return session;
    },beforeSshToggle.projects.find(project=>!project.remoteWorkspace).id);
    await page.locator('.session-item').filter({hasText:'本机与 SSH 同时观察'}).click();
    await page.locator('.workspace-host .xterm').waitFor();
    await dock.getByRole('button',{name:'SSH 会话操作',exact:true}).click();await page.getByRole('menuitem',{name:'启动终端',exact:true}).click();
    await page.getByRole('button', { name: '交给 Agent', exact: true }).waitFor();
    await eventually(async()=> (await page.evaluate(id=>window.berth.rpc('remoteInfo',{sessionId:id}),remoteSession.id))?.phase === 'idle','Remote Bash did not become idle');
    await page.getByRole('button', { name: '交给 Agent', exact: true }).click();
    const remoteTarget = {sessionId:remoteSession.id,runId:(await page.evaluate(()=>window.berth.rpc('state'))).sessions.find(item=>item.id===remoteSession.id).latestRun.id};
    const remoteAction = await page.evaluate(target=>window.berth.rpc('remoteExecute',{...target,requestId:crypto.randomUUID(),command:'printf "REMOTE_UI_READY\\n"'}),remoteTarget);
    const remoteResult=await page.evaluate(args=>window.berth.rpc('remoteWait',args),{...remoteTarget,actionId:remoteAction.id,timeoutMs:5000});
    assert.equal(remoteResult.exitCode,0);
    const cleanRemoteScreen=await page.evaluate(target=>window.berth.rpc('remoteScreen',target),remoteTarget);
    assert.ok(!cleanRemoteScreen.text.includes('__ab_status'));assert.ok(!cleanRemoteScreen.text.includes(']777;AgentBerth;'));
    // Renderer event fixture checks the compact progress view. Protocol tests
    // exercise actual SFTP byte streams, cancellation and independent channels.
    const transferView={id:randomUUID(),sessionId:remoteTarget.sessionId,runId:remoteTarget.runId,status:'running',bytes:512,totalBytes:1024,files:0,totalFiles:1,startedAt:new Date().toISOString(),endedAt:null,error:null,spec:{requestId:randomUUID(),source:{kind:'local',path:path.join(folder,'fixture.bin')},destination:{kind:'remote',...remoteTarget,path:'/tmp/fixture.bin'},recursive:false,resume:false,overwrite:false}};
    await application.evaluate(({BrowserWindow},data)=>BrowserWindow.getAllWindows()[0].webContents.send('berth:event',{event:'remoteTransfer',data}),transferView);
    await dock.getByLabel('文件传输',{exact:true}).getByText('传输中',{exact:true}).waitFor();
    assert.equal(await dock.getByRole('progressbar',{name:'文件传输进度',exact:true}).getAttribute('value'),'512');
    await dock.getByRole('button',{name:'取消传输',exact:true}).waitFor();
    await application.evaluate(({BrowserWindow},data)=>BrowserWindow.getAllWindows()[0].webContents.send('berth:event',{event:'remoteTransfer',data}),{...transferView,status:'completed',bytes:1024,files:1,endedAt:new Date().toISOString()});
    await dock.getByLabel('文件传输',{exact:true}).getByText('传输完成',{exact:true}).waitFor();

    await eventually(async()=>(await page.evaluate(target=>window.berth.rpc('remoteScreen',target),remoteTarget)).text.includes('REMOTE_UI_READY'),'Remote terminal output did not reach renderer backing screen');
    await findTerminalText(dock, 'REMOTE_UI_READY'); // Search stays available while Agent owns input.
    await dock.getByRole('button', { name: '操作步骤', exact: false }).click();
    await page.getByLabel('远程操作步骤', { exact: true }).getByText('退出 0', { exact: true }).waitFor();
    assert.ok((await page.getByLabel('远程终端控制',{exact:true}).boundingBox()).height <= 52,'Remote controls should stay compact');
    const secondSsh=await page.evaluate(async host=>{
      const session=await window.berth.rpc('createRemoteSession',{title:'第二个 SSH 终端',remote:{host,directory:'/tmp'}});
      await window.berth.rpc('start',{sessionId:session.id,cols:100,rows:30});return session;
    },process.env.AGENTBERTH_SSH_TEST_HOST);
    for(let index=0;index<6;index++){
      await dock.getByLabel('SSH 终端',{exact:true}).selectOption(index%2?secondSsh.id:remoteSession.id);
      assert.equal(await dock.locator('.remote-session').count(),1,'SSH switches must not accumulate status rows');
      assert.equal(await dock.locator('.xterm').count(),1,'SSH switches must leave only the current terminal');
    }
    await dock.getByLabel('SSH 终端',{exact:true}).selectOption(remoteSession.id);
    await page.evaluate(async id=>{await window.berth.rpc('stop',{sessionId:id});await window.berth.rpc('deleteSession',{sessionId:id});},secondSsh.id);
    await page.evaluate(()=>{window.localBeforeSshToggle=document.querySelector('.workspace-host .xterm');window.remoteBeforeSshToggle=document.querySelector('.ssh-dock .xterm');});
    for(let index=0;index<3;index++){await page.getByRole('button',{name:/^SSH 面板/}).click();await page.getByRole('button',{name:/^SSH 面板/}).click();}
    assert.equal(await page.evaluate(()=>window.localBeforeSshToggle===document.querySelector('.workspace-host .xterm')&&window.remoteBeforeSshToggle===document.querySelector('.ssh-dock .xterm')),true,'Toggling SSH must retain both terminal instances');
    const localBounds=await page.locator('.workspace-host .terminal-mount').boundingBox(),remoteBounds=await dock.locator('.terminal-mount').boundingBox();
    assert.ok(localBounds&&remoteBounds&&localBounds.height>40&&remoteBounds.height>40&&remoteBounds.y>=localBounds.y+localBounds.height,'Both local Agent and remote SSH must be visible, with SSH below');
    await page.screenshot({animations:'disabled',path:'test-results/remote-terminal-agent.png'});
    await page.getByRole('button', { name: '接管', exact: true }).click();
    await page.getByRole('button', { name: '交给 Agent', exact: true }).waitFor();
    await page.waitForFunction(() => { const input = document.querySelector('.ssh-dock .terminal-mount .xterm-helper-textarea'); return input && !input.readOnly; });
    const remoteInput=dock.locator('.terminal-mount .xterm-helper-textarea');await remoteInput.focus();
    await page.keyboard.type('echo USER_$((40+2))');await page.keyboard.press('Enter');
    await eventually(async()=>(await page.evaluate(target=>window.berth.rpc('remoteScreen',target),remoteTarget)).text.includes('USER_42'),'Human takeover did not restore input');
    step('live SSH survives window handoff, streaming resize, main-window hide and popup close');
    await page.evaluate(()=>{window.localBeforePopout=document.querySelector('.workspace-host .xterm');});
    const livePopupEvent=application.waitForEvent('window');
    await dock.getByRole('button',{name:'在独立窗口打开',exact:true}).click();
    const livePopup=await livePopupEvent;await livePopup.locator('.ssh-window .xterm').waitFor();
    await findTerminalText(livePopup,'USER_42');
    assert.equal(await page.evaluate(()=>window.localBeforePopout===document.querySelector('.workspace-host .xterm')),true,'Detaching SSH must preserve the local terminal instance');
    const popupInput=livePopup.locator('.terminal-mount .xterm-helper-textarea');await popupInput.focus();
    await livePopup.keyboard.type('AB_POPOUT_TEST=42; echo POPOUT_SET_$((6*7))');await livePopup.keyboard.press('Enter');
    await findTerminalText(livePopup,'POPOUT_SET_42');
    // Human input has no managed completion marker. Confirm the actual prompt
    // and acknowledge it explicitly, exactly as the MCP contract requires.
    await eventually(async()=>{const screen=await livePopup.evaluate(target=>window.berth.rpc('remoteScreen',target),remoteTarget);return screen.text.includes('POPOUT_SET_42')&&/[$#]\s*$/.test(screen.text);},'Popup input output/prompt did not reach the visible terminal');
    assert.equal((await livePopup.evaluate(target=>window.berth.rpc('remoteInfo',target),{sessionId:remoteTarget.sessionId})).phase,'unknown');
    await livePopup.getByRole('button',{name:'交给 Agent',exact:true}).click();
    const streamAction=await livePopup.evaluate(target=>window.berth.rpc('remoteExecute',{...target,requestId:crypto.randomUUID(),atPrompt:true,command:'i=1; while [ "$i" -le 30 ]; do echo POPOUT_STREAM_$i; i=$((i+1)); /bin/sleep 0.05; done; echo POPOUT_VALUE_$AB_POPOUT_TEST'}),remoteTarget);
    for(const size of [[640,360],[1100,700]])await application.evaluate(({BrowserWindow},size)=>BrowserWindow.getAllWindows().find(value=>value.webContents.getURL().includes('view=ssh')).setSize(...size),size);
    const streamResult=await livePopup.evaluate(args=>window.berth.rpc('remoteReadOutput',args),{...remoteTarget,actionId:streamAction.id,waitFor:'completion',timeoutMs:5000});
    assert.equal(streamResult.exitCode,0);assert.ok(streamResult.output.text.includes('POPOUT_STREAM_30'));assert.ok(streamResult.output.text.includes('POPOUT_VALUE_42'),'Popup must use the original Shell');
    await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(value=>!value.webContents.getURL().includes('view=ssh')).close());
    const hiddenAction=await livePopup.evaluate(target=>window.berth.rpc('remoteExecute',{...target,requestId:crypto.randomUUID(),command:'echo MAIN_HIDDEN_$AB_POPOUT_TEST'}),remoteTarget);
    await livePopup.evaluate(args=>window.berth.rpc('remoteWait',args),{...remoteTarget,actionId:hiddenAction.id,timeoutMs:5000});
    await findTerminalText(livePopup,'MAIN_HIDDEN_42');
    await assertTerminalGutter(livePopup);
    await livePopup.screenshot({animations:'disabled',path:'test-results/ssh-popout-live.png'});
    await livePopup.close();await dock.waitFor();
    assert.equal((await page.evaluate(()=>window.berth.rpc('state'))).sessions.find(value=>value.id===remoteTarget.sessionId).latestRun.id,remoteTarget.runId,'Closing the popup must retain the original SSH run');
    await findTerminalText(dock,'MAIN_HIDDEN_42');
    await dock.getByRole('button',{name:'SSH 会话操作',exact:true}).click();await page.getByRole('menuitem',{name:'停止终端',exact:true}).click();await page.getByRole('button', { name: '停止终端', exact: true }).click();await eventually(async()=>(await page.evaluate(id=>window.berth.rpc('runs',{sessionId:id}),remoteSession.id))[0].status==='stopped','Remote dock stop did not complete');
  }
  await dock.getByRole('button',{name:'SSH 会话操作',exact:true}).click();await page.getByRole('menuitem',{name:'删除会话',exact:true}).click();await page.getByRole('button', { name: '确认删除会话', exact: true }).click();
  await page.getByRole('button',{name:'收起 SSH 面板',exact:true}).click();
  if(localSshObserver){
    await page.evaluate(id=>window.berth.rpc('stop',{sessionId:id}),localSshObserver.id);
    await eventually(async()=>!['running','stopping'].includes((await page.evaluate(id=>window.berth.rpc('runs',{sessionId:id}),localSshObserver.id))[0].status),'Local observer cleanup must await the process exit');
    await page.evaluate(id=>window.berth.rpc('deleteSession',{sessionId:id}),localSshObserver.id);
  }
  step('an unlinked conversation preview is cleared when the project directory changes');
  await page.locator('.session-item').filter({hasText:'OpenCode 会话'}).click();
  await page.getByRole('tab',{name:'对话历史',exact:true}).click();
  await page.getByRole('button',{name:'解除当前关联',exact:true}).click();
  await page.getByRole('button',{name:'预览会话 ses_smoke',exact:true}).click();
  await page.getByText('对话与项目已关联',{exact:true}).waitFor();
  step('change project directory and remove registration while retaining actual files');
  const moved = path.join(folder, 'moved'); await mkdir(moved);
  await menuAction(page, '编辑项目', 'project');
  await page.getByLabel('项目目录', { exact: true }).fill(moved);
  await page.getByRole('button', { name: '保存项目', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal((await page.evaluate(() => window.berth.rpc('state'))).sessions[0].nativeSessionId, null);
  await page.getByText('共 0 条 · 第 1 页',{exact:true}).waitFor();
  assert.equal(await page.getByText('对话与项目已关联',{exact:true}).count(),0);
  await menuAction(page, '删除项目', 'project');
  await page.getByRole('button', { name: '确认删除项目', exact: true }).click();
  await page.getByRole('button', { name: '添加第一个项目', exact: true }).waitFor();
  assert.equal((await page.evaluate(() => window.berth.rpc('state'))).projects.filter(project=>!project.remoteWorkspace).length, 0);
  step('server configuration works without creating a local project or SSH session');
  await page.getByRole('button',{name:'SSH 面板',exact:true}).click();
  await dock.getByRole('button',{name:'服务器',exact:true}).click();
  await page.getByRole('button',{name:'新建 SSH 连接',exact:true}).click();
  await page.getByLabel('连接别名',{exact:true}).fill('standalone-fixture');
  await page.getByLabel('SSH 地址',{exact:true}).fill('example.invalid');
  await page.getByLabel('SSH 用户名',{exact:true}).fill('fixture-user');
  await page.getByLabel('SSH 密码',{exact:true}).fill('fixture-display-password');
  await page.getByRole('button',{name:'保存连接',exact:true}).click();
  const standaloneState=await page.evaluate(()=>window.berth.rpc('state'));
  assert.equal(standaloneState.sessions.length,0,'Saving server information must not open a connection');
  assert.equal(standaloneState.projects.filter(project=>!project.remoteWorkspace).length,0);
  await page.locator('.ssh-profile').filter({hasText:'standalone-fixture'}).getByRole('button',{name:'删除',exact:true}).click();
  await page.getByRole('button',{name:'关闭对话框',exact:true}).click();
  await dock.getByRole('button',{name:'收起 SSH 面板',exact:true}).click();
  await stat(exportPath); await stat(moved);
  console.log(`${packaged ? 'Packaged' : 'Desktop'} smoke passed: Git branch/status, fetch/pull/push/publication/switch with real bare remote, native dirty-file protection and live pull/switch/sync with unchanged PTY, project/session CRUD, keyboard switcher and focus, remembered selections, config copy, draft and dirty-form protection, native clipboard/picker errors, window-hide persistence, full quit cleanup, resizable project/session tree, OpenCode history, idle backend upgrade, multi-ID saved history pagination/search, plugin list pagination, independent previews, runtime ID association/unlink with unchanged PTY, PowerShell discovery, clean stopped/exited states, Cordis Agent integration, reserved scrollbar space, large Unicode bracketed paste, terminal/output search and selection copy, Ctrl-click web links and filtered session cycling, single-row workspace context without a fold control, first-class Agent plugins and modal configuration, finished-run deletion and log cleanup, embedded Node runtime, developer kit and Agent instructions, automatic names, Shell-only output recording, sidebar right-click CRUD, unselected-target protection and keyboard menus, ordered resize/output boundaries, full-screen Unicode TUI resize and reattach, visible native/EXE brand icons, app version and diagnostic privacy, fixed data-directory opener, disconnected plugin developer help.`);
} catch (error) {
  console.error(error);
  const alive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
  console.error('Failure process state',JSON.stringify({daemonPid,daemonAlive:daemonPid?alive(daemonPid):false,runtimePresent:await fileExists(path.join(folder,'data','runtime.json')),launcherPid:application?.process().pid,launcherAlive:application?alive(application.process().pid):false}));
  try { console.error('Daemon failure log:', (await readFile(path.join(folder,'data','daemon.log'),'utf8')).slice(-6000)); } catch {}
  try { console.error('Daemon exit diagnostic:', await readFile(path.join(folder,'data','daemon-exit.json'),'utf8')); } catch {}
  if (application) {
    try {
      const page = application.windows()[0];
      if (page) {
        console.error(`Window: ${page.url()}`);
        console.error((await page.locator('body').innerText({ timeout: 2000 })).slice(0, 2000));
        console.error('Workspace search diagnostics:',JSON.stringify(await page.evaluate(()=>({value:document.querySelector('input[aria-label="搜索项目和会话"]')?.value,rows:Array.from(document.querySelectorAll('.session-item')).map(node=>node.textContent?.trim()),projects:Array.from(document.querySelectorAll('.project-item')).map(node=>node.textContent?.trim()),sidebarCollapsed:document.querySelector('.sidebar')?.classList.contains('sidebar-collapsed')}))));
        await page.screenshot({ animations: 'disabled', path: 'test-results/smoke-failure.png', timeout: 5000 });
      }
    } catch {}
  }
  throw error;
} finally {
  if (application) { try { await closeApplication(application); } catch (error) { console.error(error.message); await forceCleanup(application); } }
  if (!daemonPid) { try { daemonPid = JSON.parse(await readFile(path.join(folder, 'data', 'runtime.json'), 'utf8')).pid; } catch {} }
  if (daemonPid) {
    try {
      if (process.platform === 'win32') await execute('taskkill.exe', ['/PID', String(daemonPid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
      else process.kill(daemonPid, 'SIGTERM');
    } catch {}
  }
  await new Promise(resolve => setTimeout(resolve, 600));
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
