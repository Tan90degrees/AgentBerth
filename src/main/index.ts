import type { ResolvedAppearance } from '../shared/appearance';
import { uiPalette,uiPalettes,type UiPalette } from '../shared/ui-palettes';
import { TerminalAppearanceSync } from './terminal-appearance';
import { PluginBrowser } from './plugin-browser';
import { pluginBrowserRequestSchema } from '../shared/extensions';
import { PetState } from './pet-state';
import { petMenuTemplate } from './pet-menu';
import { keepPetAboveWindows } from './pet-window';
import { PetHooks } from './pet-hooks';
import { petDimensions, petRequestSchema, petStatuses, showsPetMonitor } from '../shared/pet';
import { ACCELERATOR_API_VERSION, type AcceleratorNode, type AcceleratorSample } from '../shared/accelerator';
import { PetMonitor } from './pet-monitor';
import { statSync, writeFileSync } from 'node:fs';
import { petHookConfiguration, petHookSetupGuide } from './pet-config';
import { installAgentHook, integrationRoot } from './agent-integration';
import { SkillManager, skillRoot } from '../core/skill-files';
import { builtinSkillProviders, skillReadRequestSchema, skillRequestSchema } from '../shared/skills';
import { SshVault } from './ssh-vault';
import { API_VERSION, sshConnectionSchema, sshSecretSchema, type SshChallenge, type SshWindowState } from '../shared/protocol';
import { TerminalSubscriptions } from './terminal-subscriptions';
import { WorkspaceProvision } from './workspace-provision';
import { uploadWorkspaceExtension } from './workspace-extension';
import { WorkspaceSshHosts } from './workspace-ssh-hosts';
import { workspaceSshSettings } from './workspace-ssh-config';
import { WorkspaceTargets,workspaceCertificate,workspaceKey } from './workspace-target';
import { WORKSPACE_SERVER_VERSION, workspaceFailureKind, type WorkspaceConnection, type WorkspaceProvisionProgress } from '../shared/workspace-server';
import { workspaceBuildInfo } from '../shared/workspace-build';
import { z } from 'zod';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, screen, nativeImage, nativeTheme, safeStorage, shell, Tray, protocol,net } from 'electron';
import path from 'node:path';
import { release } from 'node:os';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { connectDaemon, shutdownDaemon, stopIdleDaemon, DaemonConnection } from './connection';
import { requestSchema, type Method, type ServerEvent } from '../shared/protocol';
import { exportPluginKit, developmentPrompt } from './plugin-files';
import { externalWebUrl, MAX_CLIPBOARD_TEXT, MAX_PASTE_TEXT } from '../shared/desktop';
import { extensionEnabled, extensionRequestSchema, type ExtensionSnapshot } from '../shared/extensions';
import { extensionDocument } from '../extensions/view-document';
import { mount as mountPetDesktop } from '../plugins/pet/desktop';
import { DesktopExtensions } from '../extensions/desktop';

protocol.registerSchemesAsPrivileged([{scheme:'agentberth-plugin',privileges:{standard:true,secure:true,supportFetchAPI:true}}]);
nativeTheme.themeSource = 'dark';
const terminalAppearanceSync=new TerminalAppearanceSync();
let terminalColorScheme:ResolvedAppearance='dark',observedNativeScheme:ResolvedAppearance='dark',terminalPaletteFamily:UiPalette='classic';
function syncTerminalAppearance(){return connection?.connected?terminalAppearanceSync.sync(connection,terminalColorScheme,terminalPaletteFamily):Promise.resolve();}

let window: BrowserWindow | null = null;
let pluginBrowser:PluginBrowser|null=null;
let sshWindow: BrowserWindow | null = null;
let petWindow: BrowserWindow | null = null;
let petDrag: { x: number; y: number } | null = null;
let petAppearanceSequence=0;
let pet: PetState;
let petHooks: PetHooks;
let petPublishTimer: NodeJS.Timeout | null = null;
let sshWindowSession = '';
let remoteSessionIds = new Set<string>();
let tray: Tray | null = null;
let connection: DaemonConnection | null = null;
let connecting: Promise<void> | null = null;
let quitting = false;
let quitReady = false;
let exitPromise: Promise<void> | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectAt: number | undefined;
let restarting = false;
let changingWorkspace = false;
let reconnectDelay=2000;
const registeredPluginSchemes=new WeakSet<Electron.Session>();
let workspaceGeneration=0;
function createTerminalSubscriptions(generation:number){
  return new TerminalSubscriptions(async(method,sessionId)=>{
    if(!connection||generation!==workspaceGeneration)throw new Error('终端所属工作区已切换');
    return connection.rpc(method,{sessionId});
  });
}
let terminalSubscriptions=createTerminalSubscriptions(workspaceGeneration);
const resourceRoot = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');
const iconFile = path.join(resourceRoot, 'assets', process.platform === 'win32' ? 'app.ico' : 'app.png');
if (!app.commandLine.hasSwitch('user-data-dir')) { const profile = path.join(app.getPath('appData'),'AgentBerth'); mkdirSync(profile, { recursive: true }); app.setPath('userData', profile); }
const dataDirectory = process.env.AGENTBERTH_DATA_DIR ?? path.join(app.getPath('userData'), 'data');
let extensionSnapshot:ExtensionSnapshot|undefined;
let desktopState:import('../shared/protocol').State|undefined;
let acceleratorNodes: AcceleratorNode[] = [];
let acceleratorRefresh = 0;
const petMonitor = new PetMonitor(async connectionId => {
  if (!connection?.connected) throw new Error('后台连接已断开');
  return connection.rpc<AcceleratorSample>('sampleAccelerators', { connectionId });
}, publishPet);
const requireExtension=(id:string)=>{if(!extensionEnabled(extensionSnapshot,id))throw new Error('此功能插件未启用，请在设置 → 插件中启用');};
const desktopExtensions=new DesktopExtensions({
  pet:ctx=>mountPetDesktop(ctx,{dataDirectory,createHooks:()=>new PetHooks(dataDirectory,hook=>{if(workspaceTargets.active)return false;const accepted=pet.accept(hook);if(accepted&&hook.provider&&hook.nativeSessionId&&hook.cwd&&connection?.connected)void connection.rpc('nativeSessionDetected',{sessionId:hook.sessionId,runId:hook.runId,provider:hook.provider,nativeSessionId:hook.nativeSessionId,cwd:hook.cwd}).catch(()=>{});return accepted;}),setHooks:value=>{petHooks=value;},enabled:()=>pet.preferences.enabled,open:openPetWindow,publish:publishPet,destroy:()=>{petWindow?.destroy();petWindow=null;}}),
  ssh:ctx=>{ctx.effect(()=>()=>{sshWindow?.destroy();sshWindow=null;publishSshWindow();});},
},error=>console.error('桌面插件启动失败：',error),async(method,params={})=>{if(!connection?.connected)throw new Error('后台未连接');const request=requestSchema.parse({id:randomUUID(),method,params});return connection.rpc(request.method,request.params);});
const workspaceTargets=new WorkspaceTargets(path.join(dataDirectory,'workspace-server.json'),safeStorage);
const workspaceSshHosts=new WorkspaceSshHosts(path.join(dataDirectory,'workspace-ssh-hosts.json'),async(target,fingerprint)=>{
  if(!window||quitting)return false;
  const {host,port}=target.ssh;
  const result=await dialog.showMessageBox(window,{type:'question',title:'确认 SSH 主机指纹',
    message:host+':'+port,detail:'请与服务器管理员或服务器控制台核对指纹。\n'+fingerprint,
    buttons:['取消','信任并继续'],defaultId:0,cancelId:0,noLink:true});
  return result.response===1;
});
const workspaceProvision=new WorkspaceProvision(
  (target,fingerprint,interactive)=>workspaceSshHosts.verify(target,fingerprint,interactive),
  app.isPackaged?path.join(resourceRoot,'server-deploy'):path.join(resourceRoot,'release'),
  app.getVersion(),workspaceBuildInfo,
);
const vaults=new Map<string,SshVault>();
function workspaceSshVault(){
  const key=workspaceKey(workspaceTargets.active?.address);
  let vault=vaults.get(key);
  if(!vault){vault=new SshVault(path.join(dataDirectory,key?'ssh-secrets-'+key+'.json':'ssh-secrets.json'),safeStorage);vaults.set(key,vault);}
  return vault;
}
function workspacePartition(){return workspaceTargets.active?'persist:agentberth-server-'+workspaceKey(workspaceTargets.active.address):undefined;}
if (!path.isAbsolute(dataDirectory)) throw new Error('AGENTBERTH_DATA_DIR must be an absolute path');

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', showWindow);
  app.on('before-quit', event => { if (!quitReady) { event.preventDefault(); void quitApplication(); } });
  app.on('window-all-closed', () => { /* Tray keeps the workbench accessible. PTYs belong to the independent daemon. */ });
  app.on('activate', showWindow);
  void app.whenReady().then(async () => {
    mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
    if (process.platform === 'win32') app.setAppUserModelId('dev.agentberth.desktop');
    pet = new PetState(path.join(dataDirectory, 'pet'), publishPet);
    pet.loadImages(petStatuses);
    workspaceTargets.load();
    createWindow();
    const icon = nativeImage.createFromPath(iconFile);
    if (icon.isEmpty()) throw new Error('应用图标资源未正确打包');
    tray = new Tray(iconFile);
    tray.setToolTip('AgentBerth · 会话后台运行');
    refreshTrayMenu();
    tray.on('double-click', showWindow);
    try {
      await reconnect();
      const state = await connection!.rpc<import('../shared/protocol').State>('state');
      if (!workspaceTargets.active&&state.apiVersion >= 40 && extensionEnabled(state.extensions,'workspace')) await connection!.rpc('restoreWorkspace');
    } catch (error) {
      if(workspaceTargets.active&&workspaceFailureKind(error)==='network')scheduleWorkspaceReconnect();
      emit({event:'connection',data:{connected:false,error:String(error)}});
    }
  });
}

function refreshTrayMenu(){tray?.setContextMenu(Menu.buildFromTemplate([
  {label:'打开 AgentBerth',click:showWindow},
  ...(extensionEnabled(extensionSnapshot,'pet')?[{label:'显示桌宠',click:()=>{pet.save({...pet.preferences,enabled:true});void openPetWindow().catch(console.error);}}]:[]),
  {type:'separator'},
  {label:'仅退出界面（后台任务继续运行）',click:quitDesktopOnly},
  {label:workspaceTargets.active?'退出 AgentBerth（服务器任务继续运行）':'退出 AgentBerth（停止终端，下次恢复）',click:()=>app.quit()},
]));}
function refreshWindow(target = window) { if (connection?.connected && !quitting && target && !target.isDestroyed()) target.webContents.send('berth:event', { event: 'connection', data: { connected: true } }); }
function showWindow() { if (!window) createWindow(); if (window?.isMinimized()) window.restore(); window?.show(); window?.focus(); }
function quitDesktopOnly(): void {
  // The daemon is a separate process. Never block emergency UI exit on a
  // broken database, daemon lock, or an in-flight backend startup.
  quitReady = true;
  quitting = true;
  workspaceProvision.discard();
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  tray?.destroy(); tray = null;
  app.exit(0);
}
function quitApplication(): Promise<void> {
  if (exitPromise) return exitPromise;
  quitting = true;
  workspaceProvision.discard();
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  tray?.setToolTip('AgentBerth · 正在停止终端并退出');
  exitPromise = (async () => {
    await desktopExtensions.close();
    if (connecting) await connecting.catch(() => {});
    if(!workspaceTargets.active)await shutdownDaemon(dataDirectory,true);
    connection?.close(true); connection = null;
    quitReady = true; tray?.destroy(); tray = null;
    // All owned workers and the daemon are gone; renderer/debugger unload must not delay explicit quit.
    app.exit(0);
  })().catch(error => {
    console.error('AgentBerth 退出未完成：', error);
    quitting = false;
    void desktopExtensions.update(extensionSnapshot).catch(error=>console.error('桌面插件恢复失败',error));
    tray?.setToolTip('AgentBerth · 退出失败，请重试');
    showWindow();
    dialog.showErrorBox('AgentBerth 退出未完成', `${String(error)}\n请再次从托盘选择退出，确保后台及全部终端停止。`);
  }).finally(() => { exitPromise = null; });
  return exitPromise;
}
async function answerSshChallenge(challenge: SshChallenge): Promise<void> {
  const provider = connection, sshVault=workspaceSshVault();
  if (!provider) return;
  try {
    if (challenge.kind === 'credentials') {
      await provider.rpc('sshChallengeReply', { challengeId: challenge.id, secret: sshVault.get(challenge.connectionId) });
    } else {
      showWindow();
      const result = await dialog.showMessageBox(window!, { type: 'question', title: '确认 SSH 服务器', message: `首次连接 ${challenge.alias}`, detail: `${challenge.hostname}:${challenge.port}\n主机指纹：${challenge.fingerprint}\n请与服务器管理员提供的指纹核对。信任后将为此连接记住指纹。`, buttons: ['取消连接','信任并连接'], defaultId: 0, cancelId: 0, noLink: true });
      await provider.rpc('sshChallengeReply', { challengeId: challenge.id, accepted: result.response === 1 });
    }
  } catch { await provider.rpc('sshChallengeReply', { challengeId: challenge.id, accepted: false }).catch(() => {}); }
}
async function registerSshProvider(): Promise<void> {
  const state = await connection!.rpc<import('../shared/protocol').State>('state');
  if (state.apiVersion >= 22 && extensionEnabled(state.extensions,'ssh')) await connection!.rpc('registerSshProvider');
}
function withDesktopDiagnostics(state:import('../shared/protocol').State){const errors=desktopExtensions.diagnostics();return {...state,...(state.extensions?{extensions:{...state.extensions,plugins:state.extensions.plugins.map(plugin=>({...plugin,desktopError:errors[plugin.manifest.id]}))}}:{})};}
function publishDesktopDiagnostics(){if(!desktopState)return;const event={event:'state',data:withDesktopDiagnostics(desktopState)};for(const target of [window,sshWindow])if(target&&!target.isDestroyed())target.webContents.send('berth:event',event);}
function emit(event: ServerEvent) {
  if(event.event==='state'){
    if(workspaceTargets.active&&event.data.extensions){
      const extensions={...event.data.extensions,plugins:event.data.extensions.plugins.map(({desktop,...plugin})=>plugin)};
      event={...event,data:{...event.data,extensions}};
    }
    const sshWasEnabled=extensionEnabled(extensionSnapshot,'ssh'),sshGeneration=extensionSnapshot?.plugins.find(plugin=>plugin.manifest.id==='ssh')?.generation;extensionSnapshot=event.data.extensions;
    pluginBrowser?.reconcile();desktopState=event.data;event={...event,data:withDesktopDiagnostics(event.data)};if(!quitting)void desktopExtensions.update(extensionSnapshot).then(publishDesktopDiagnostics,error=>{console.error(error);publishDesktopDiagnostics();});refreshTrayMenu();
    if(!quitting&&(!sshWasEnabled||sshGeneration!==extensionSnapshot?.plugins.find(plugin=>plugin.manifest.id==='ssh')?.generation)&&extensionEnabled(extensionSnapshot,'ssh')&&connection?.connected)void registerSshProvider().catch(console.error);
  }
  if (event.event === 'state') {
    pet?.update(event.data);
    syncPetMonitor();
  }
  if (event.event === 'connection') {
    pet?.connection(event.data.connected);
    if (!event.data.connected) {
      syncPetMonitor(false);
      if (!event.data.error && !quitting && !restarting && !exitPromise) {
        connection = null;
        scheduleWorkspaceReconnect();
      }
      if(workspaceTargets.active)event={...event,data:{...event.data,
        workspaceFailure:{kind:workspaceFailureKind(event.data.error),retryAt:reconnectTimer?reconnectAt:undefined}}};
    }
  }
  if (event.event === 'sshChallenge') { void answerSshChallenge(event.data); return; }
  if (event.event === 'state') remoteSessionIds = new Set(event.data.sessions.filter(session => session.remote).map(session => session.id));
  for (const target of [window, sshWindow]) {
    if (!target || target.isDestroyed()) continue;
    const visible = target.isVisible() && !target.isMinimized();
    const subscribed = (event.event !== 'output' && event.event !== 'resize') || terminalSubscriptions.has(target.webContents.id, event.data.sessionId);
    if (event.event === 'output' && (!visible || !subscribed)) {
      const { sessionId, runId, seq } = event.data;
      target.webContents.send('berth:event', { event: 'terminalActivity', data: { sessionId, runId, seq } });
    } else if ((event.event !== 'output' && event.event !== 'resize') || (visible && subscribed)) target.webContents.send('berth:event', event);
  }
}
function scheduleWorkspaceReconnect(){
  if(reconnectTimer||quitting||restarting||changingWorkspace)return;
  reconnectAt=Date.now()+reconnectDelay;
  reconnectTimer=setTimeout(()=>{
    reconnectTimer=null;
    void reconnect().catch(error=>{
      if(workspaceTargets.active&&workspaceFailureKind(error)==='network'){
        reconnectDelay=Math.min(30000,reconnectDelay*2);
        scheduleWorkspaceReconnect();
      }
      emit({event:'connection',data:{connected:false,error:String(error)}});
    });
  },reconnectDelay);
}
async function openWorkspace(endpoint?:WorkspaceConnection){
  let candidate:DaemonConnection|undefined;
  const listener=(event:ServerEvent)=>{if(candidate===connection)emit(event);};
  candidate=endpoint
    ?('ssh' in endpoint?await workspaceProvision.reconnect(endpoint,listener):await DaemonConnection.openWorkspace(endpoint,listener))
    :await connectDaemon(dataDirectory,path.join(__dirname,'daemon.cjs'),process.execPath,listener);
  return candidate;
}
async function prepareWorkspace(candidate:DaemonConnection){
  const state=await candidate.rpc<import('../shared/protocol').State>('state');
  if(state.apiVersion>=22&&extensionEnabled(state.extensions,'ssh'))await candidate.rpc('registerSshProvider');
  await terminalAppearanceSync.sync(candidate,terminalColorScheme,terminalPaletteFamily);
  return state;
}
function connectedWorkspace(state:import('../shared/protocol').State){
  reconnectDelay=2000;
  emit({event:'connection',data:{connected:true}});
  emit({event:'state',data:state});
  void refreshAcceleratorNodes().catch(()=>{});
}
async function connectWorkspace(){
  const candidate=await openWorkspace(workspaceTargets.active);
  try{
    const state=await prepareWorkspace(candidate);
    if(!candidate.connected)throw new Error('后台连接已断开');
    connection=candidate;
    connectedWorkspace(state);
  }catch(error){candidate.close(true);throw error;}
}
async function switchWorkspace(endpoint:WorkspaceConnection|undefined,remember=false,forget=false,
    ssh?:{id:string;progress:(value:WorkspaceProvisionProgress)=>void;upgrade?:boolean},name?:string){
  if(changingWorkspace||restarting||quitting)throw new Error('当前正在切换或退出，请稍后重试');
  changingWorkspace=true;
  let candidate:DaemonConnection|undefined;
  try{
    await connecting?.catch(()=>{});
    workspaceTargets.checkRemember(remember);
    if(ssh){
      let routed:DaemonConnection|undefined;
      const activated=await workspaceProvision.activate(ssh.id,event=>{if(routed===connection)emit(event);},ssh.progress,ssh.upgrade);
      endpoint=activated.endpoint;routed=candidate=activated.connection;
    }else candidate=await openWorkspace(endpoint);
    const state=await prepareWorkspace(candidate);
    if(!candidate.connected||quitting)throw new Error('后台连接已断开');
    workspaceTargets.select(endpoint,remember,forget,name);
    if(reconnectTimer){clearTimeout(reconnectTimer);reconnectTimer=null;}
    connection?.close(true);
    terminalSubscriptions=createTerminalSubscriptions(++workspaceGeneration);
    const previous=window,detached=sshWindow;
    window=null;sshWindow=null;sshWindowSession='';
    detached?.destroy();previous?.destroy();
    pluginBrowser?.dispose();pluginBrowser=null;
    acceleratorNodes=[];
    pet?.connection(false);
    desktopState=undefined;extensionSnapshot=undefined;
    connection=candidate;candidate=undefined;
    createWindow();
    connectedWorkspace(state);
    return workspaceTargets.state();
  }finally{
    candidate?.close(true);
    changingWorkspace=false;
    if(!connection?.connected&&workspaceTargets.active)scheduleWorkspaceReconnect();
  }
}
async function reconnect(): Promise<void> {
  if (quitting) throw new Error('正在停止终端并退出');
  if (connecting) return connecting;
  if(changingWorkspace)throw new Error('正在切换工作区');
  connecting = connectWorkspace().finally(() => { connecting = null; });
  return connecting;
}
function registerPluginScheme(session:Electron.Session){
  if(registeredPluginSchemes.has(session))return;
  registeredPluginSchemes.add(session);
  session.protocol.handle('agentberth-plugin',async request=>{try{const url=new URL(request.url),parts=url.pathname.split('/').filter(Boolean);if(request.method!=='GET'||url.hostname!=='view'||parts.length!==2||!connection?.connected)return new Response('View unavailable',{status:404});const [id,view]=parts;const parsed=extensionRequestSchema.parse({action:'view',id,view});const html=await connection.rpc<string>('extensions',{request:parsed});return new Response(extensionDocument(html),{headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"}});}catch{return new Response('插件视图加载失败，请检查插件状态并重新打开',{status:404});}});
}
function secureWindow(target: BrowserWindow, detached = false) {
  registerPluginScheme(target.webContents.session);
  if(!detached){pluginBrowser?.dispose();pluginBrowser=workspaceTargets.active?null:new PluginBrowser(target,()=>extensionSnapshot,async(id,command)=>{if(!connection?.connected)throw new Error('后台连接已断开');return connection.rpc('extensions',{request:{action:'call',id,command,params:{action:'status'}}});});}
  target.setMenuBarVisibility(false);
  target.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  target.webContents.on('will-navigate', event => { event.preventDefault(); });
  target.webContents.on('will-frame-navigate',event=>{if(!event.isMainFrame&&!['about:blank','about:srcdoc'].includes(event.url)&&!event.url.startsWith('agentberth-plugin://view/'))event.preventDefault();});
  const owner = target.webContents.id;
  const subscriptions=terminalSubscriptions;
  target.webContents.on('destroyed',()=>subscriptions.release(owner));
  target.on('restore', () => refreshWindow(target));
  // Hidden windows receive activity only. Reattach from the authoritative
  // snapshot when shown, so output produced while minimized is never lost.
  target.on('show', () => refreshWindow(target));
  target.webContents.on('did-finish-load', () => {
    if (connection) {
      refreshWindow(target);
      void connection.rpc('state').then(data => { if (!target.isDestroyed()) target.webContents.send('berth:event', { event: 'state', data }); }).catch(() => {});
    }
  });
  const query: Record<string,string> = workspaceTargets.active?{server:workspaceTargets.active.address,workspaceName:workspaceTargets.name??''}:{};
  if (detached) query.view = 'ssh';
  if (themedTitleBar) query.titleBar = String(titleBarHeight);
  const developmentUrl = process.env.AGENTBERTH_DEV_URL;
  if (developmentUrl === 'http://127.0.0.1:5173') {
    const url = new URL(developmentUrl);
    url.search = new URLSearchParams(query).toString();
    return target.loadURL(url.href);
  }
  return target.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query });
}
function acceleratorAvailable() {
  return !!connection?.connected && (desktopState?.apiVersion ?? 0) >= ACCELERATOR_API_VERSION && extensionEnabled(extensionSnapshot, 'ssh');
}
function petSnapshot(): import('../shared/pet').PetSnapshot {
  return { ...pet.snapshot(), monitor: { available: acceleratorAvailable(), nodes: acceleratorNodes, readings: petMonitor.snapshot() } };
}
function syncPetMonitor(active = true) {
  if (!pet) return;
  const ids = pet.preferences.monitorNodeIds.filter(id => acceleratorNodes.some(node => node.id === id));
  petMonitor.configure(ids, active && !quitting && pet.preferences.enabled && showsPetMonitor(pet.preferences) && !!petWindow?.isVisible() && acceleratorAvailable(), pet.preferences.monitorRefreshSeconds);
}
async function refreshAcceleratorNodes() {
  const generation = ++acceleratorRefresh;
  const candidate = connection;
  if (!candidate?.connected) return;
  const profiles = await candidate.rpc<import('../shared/protocol').SshConnection[]>('sshConnections');
  if (candidate !== connection || generation !== acceleratorRefresh) return;
  acceleratorNodes = profiles.map(({ id, alias }) => ({ id, alias }));
  syncPetMonitor();
  publishPet();
}
function publishPet() {
  if (petPublishTimer || !pet || quitting) return;
  petPublishTimer = setTimeout(() => {
    petPublishTimer = null;
    const snapshot = petSnapshot();
    resizePetWindow();
    for (const target of [window, sshWindow, petWindow]) if (target && !target.isDestroyed()) target.webContents.send('berth:petState', snapshot);
  }, 60);
}
function petSize(area: { width: number; height: number }) {
  const size = petDimensions(pet.preferences, petMonitor.snapshot());
  return { width: Math.min(size.width, area.width), height: Math.min(size.height, area.height) };
}
function resizePetWindow() {
  if (!petWindow || petWindow.isDestroyed() || petDrag) return;
  const current = petWindow.getBounds(), area = screen.getDisplayMatching(current).workArea;
  const { width, height } = petSize(area);
  if (width === current.width && height === current.height) return;
  const x = current.x + (current.width - width) / 2, y = current.y + current.height - height;
  petWindow.setBounds({ width, height,
    x: Math.round(Math.max(area.x, Math.min(x, area.x + area.width - width))),
    y: Math.round(Math.max(area.y, Math.min(y, area.y + area.height - height))),
  });
}
async function openPetWindow() {
  requireExtension('pet');
  if (quitting) return;
  if (petWindow && !petWindow.isDestroyed()) { petWindow.showInactive(); keepPetAboveWindows(petWindow, pet.preferences.alwaysOnTop); return; }
  let area = screen.getPrimaryDisplay().workArea, position: { x: number; y: number } | undefined;
  try {
    const saved = JSON.parse(readFileSync(path.join(dataDirectory, 'pet', 'position.json'), 'utf8'));
    if (Number.isSafeInteger(saved.x) && Number.isSafeInteger(saved.y)) { area = screen.getDisplayNearestPoint(saved).workArea; position = saved; }
  } catch { /* First launch or unavailable monitor. */ }
  const { width, height } = petSize(area);
  const x = Math.max(area.x, Math.min(position?.x ?? area.x + area.width - width - 20, area.x + area.width - width));
  const y = Math.max(area.y, Math.min(position?.y ?? area.y + area.height - height - 20, area.y + area.height - height));
  const target = new BrowserWindow({ x, y, width, height, resizable: false, frame: false, transparent: true, hasShadow: false, alwaysOnTop: pet.preferences.alwaysOnTop, skipTaskbar: true, show: false, title: 'AgentBerth · 桌宠', icon: iconFile, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  petWindow = target;
  const keepAbove = () => keepPetAboveWindows(target, pet.preferences.alwaysOnTop);
  keepAbove();
  target.on('show', keepAbove);
  target.on('show', () => syncPetMonitor());
  target.on('hide', () => syncPetMonitor(false));
  target.on('restore', keepAbove);
  target.on('blur', keepAbove);
  target.on('moved', () => { try { const { x, y } = target.getBounds(); writeFileSync(path.join(dataDirectory, 'pet', 'position.json'), JSON.stringify({ x, y }), { mode: 0o600 }); } catch { /* Position failure must not affect a terminal. */ } });
  target.setMenuBarVisibility(false);
  target.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  target.webContents.on('will-navigate', event => event.preventDefault());
  target.once('ready-to-show', () => { if (!quitting && pet.preferences.enabled) target.showInactive(); });
  target.on('closed', () => { if (petWindow === target) { petWindow = null; petDrag = null; syncPetMonitor(false); } });
  try {
    if (process.env.AGENTBERTH_DEV_URL === 'http://127.0.0.1:5173') await target.loadURL(process.env.AGENTBERTH_DEV_URL + '?view=pet');
    else await target.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { view: 'pet' } });
  } catch (error) { if (!target.isDestroyed()) target.destroy(); throw error; }
}
function petHookConfig(): string {
  const script = app.isPackaged ? path.join(resourceRoot, 'pet', 'pet-hook.cjs') : path.join(__dirname, 'pet-hook.cjs');
  return JSON.stringify(petHookConfiguration(process.execPath, script, dataDirectory), null, 2);
}
function petGuide(): string {
  const script = app.isPackaged ? path.join(resourceRoot, 'pet', 'pet-hook.cjs') : path.join(__dirname, 'pet-hook.cjs');
  return petHookSetupGuide(process.execPath, script, dataDirectory, process.platform, app.isPackaged ? path.join(resourceRoot, 'pet') : __dirname);
}
async function selectPetAppearance(appearance:import('../shared/pet').PetAppearance){
  const sequence=++petAppearanceSequence;
  if(appearance==='naiwa')await pet.naiwa.install((url,init)=>net.fetch(url,init));
  if(sequence!==petAppearanceSequence)return petSnapshot();
  requireExtension('pet');if(quitting)throw new Error('应用正在退出');
  return savePetPreferences({...pet.preferences,appearance,customImages:false});
}
async function savePetPreferences(preferences: unknown) {
  pet.save(preferences);
  if (pet.preferences.enabled) {
    await openPetWindow(); if (petWindow) keepPetAboveWindows(petWindow, pet.preferences.alwaysOnTop);
    resizePetWindow();
  } else petWindow?.close();
  syncPetMonitor();
  return petSnapshot();
}
function petNavigate(channel: 'berth:petSession' | 'berth:petSettings', id?: string) {
  showWindow();
  const send = () => window?.webContents.send(channel, id);
  if (window?.webContents.isLoadingMainFrame()) window.webContents.once('did-finish-load', send); else send();
}
function showPetSession() {
  const { sessions, preferences } = pet.snapshot();
  const id = sessions.find(session => session.sessionId === preferences.selectedSessionId)?.sessionId ?? sessions[0]?.sessionId;
  if (id) petNavigate('berth:petSession', id);
}
function openPetMenu() {
  if (!petWindow || petWindow.isDestroyed()) return;
  petDrag = null;
  const run = (action: () => unknown) => { void Promise.resolve().then(action).catch(error => dialog.showMessageBox({ type: 'error', title: '桌宠操作未完成', message: error instanceof Error ? error.message : String(error) })); };
  const change = (value: Partial<import('../shared/pet').PetPreferences>) => run(() => savePetPreferences({ ...pet.preferences, ...value }));
  Menu.buildFromTemplate(petMenuTemplate(pet.snapshot(), {
    select: selectedSessionId => change({ selectedSessionId }), scale: scale => change({ scale }),
    appearance:appearance=>run(()=>selectPetAppearance(appearance)),customImages:customImages=>change({customImages}),
    alwaysOnTop: alwaysOnTop => change({ alwaysOnTop }), autoSwitch: autoSwitch => change({ autoSwitch }),
    monitorVisible: monitorVisible => change({ monitorVisible }),
    open: () => showPetSession(), settings: () => petNavigate('berth:petSettings'),
    hide: () => change({ enabled: false }),
  })).popup({ window: petWindow });
}
ipcMain.handle('berth:pet', async (event, raw: unknown) => {
  requireExtension('pet');
  if (![window, sshWindow, petWindow].some(target => target && !target.isDestroyed() && event.sender === target.webContents && event.senderFrame === target.webContents.mainFrame)) throw new Error('无权访问桌宠');
  if (quitting || !pet) throw new Error('应用尚未就绪');
  const request = petRequestSchema.parse(raw);
  if (['menu', 'dragStart', 'dragMove', 'dragEnd'].includes(request.action) && event.sender !== petWindow?.webContents) throw new Error('此操作仅供桌宠图像使用');
  switch (request.action) {
    case 'state': return petSnapshot();
    case 'save': return savePetPreferences({
      ...request.preferences, monitorNodeIds: pet.preferences.monitorNodeIds,
      monitorFontSize: pet.preferences.monitorFontSize, monitorRefreshSeconds: pet.preferences.monitorRefreshSeconds, monitorVisible: pet.preferences.monitorVisible,
    });
    case 'saveMonitor':
      if (event.sender === petWindow?.webContents) throw new Error('请在桌宠设置中配置节点');
      if (request.ids.some(id => !pet.preferences.monitorNodeIds.includes(id) && !acceleratorNodes.some(node => node.id === id))) throw new Error('所选 SSH 连接不存在，请重新选择');
      return savePetPreferences({ ...pet.preferences, monitorNodeIds: request.ids });
    case 'saveMonitorInterval':
      if (event.sender === petWindow?.webContents) throw new Error('请在桌宠设置中配置刷新间隔');
      pet.save({ ...pet.preferences, monitorRefreshSeconds: request.seconds });
      syncPetMonitor();
      return petSnapshot();
    case 'saveMonitorFontSize':
      if (event.sender === petWindow?.webContents) throw new Error('请在桌宠设置中配置监控字号');
      return savePetPreferences({ ...pet.preferences, monitorFontSize: request.size });
    case 'showMonitor':
      return savePetPreferences({ ...pet.preferences, monitorVisible: request.visible });
    case 'selectAppearance': return selectPetAppearance(request.appearance);
    case 'appearanceImage': return pet.naiwa.image();
    case 'hookConfig': return petHookConfig();
    case 'hookGuide': return petGuide();
    case 'installHook': {
      trusted(event);
      if(workspaceTargets.active)throw new Error('请在服务器上配置 Agent Hook');
      let project: string | undefined;
      if (request.projectId) {
        if (connecting) await connecting;
        if (!connection) await reconnect();
        const state = await connection!.rpc<import('../shared/protocol').State>('state');
        project = state.projects.find(item => item.id === request.projectId)?.path;
        if (!project) throw new Error('项目不存在，请重新选择');
      }
      return installAgentHook({ provider: request.provider, project, version: request.opencodeVersion,
        executable: process.execPath, script: app.isPackaged ? path.join(resourceRoot, 'pet', 'pet-hook.cjs') : path.join(__dirname, 'pet-hook.cjs'),
        dataDirectory, pluginDirectory: app.isPackaged ? path.join(resourceRoot, 'pet') : __dirname });
    }
    case 'menu': openPetMenu(); return;
    case 'dragStart': {
      const cursor = screen.getCursorScreenPoint(), bounds = petWindow!.getBounds();
      petDrag = { x: cursor.x - bounds.x, y: cursor.y - bounds.y }; return;
    }
    case 'dragMove': {
      if (!petDrag) return;
      const cursor = screen.getCursorScreenPoint(), area = screen.getDisplayNearestPoint(cursor).workArea, bounds = petWindow!.getBounds();
      petWindow!.setPosition(Math.round(Math.max(area.x, Math.min(cursor.x - petDrag.x, area.x + area.width - bounds.width))), Math.round(Math.max(area.y, Math.min(cursor.y - petDrag.y, area.y + area.height - bounds.height)))); return;
    }
    case 'dragEnd': petDrag = null; resizePetWindow(); return;
    case 'image': return pet.image(request.status);
    case 'resetImage': pet.resetImage(request.status); return petSnapshot();
    case 'importImage': {
      const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender)!, { title: '选择此状态的 GIF 动画', properties: ['openFile'], filters: [{ name: 'GIF 动画', extensions: ['gif'] }] });
      if (result.canceled) return null;
      const file = result.filePaths[0];
      if (statSync(file).size > 8 * 1024 * 1024) throw new Error('GIF 不能超过 8 MiB');
      pet.importImage(request.status, readFileSync(file), file); return petSnapshot();
    }
    case 'showSession': showPetSession(); return;
  }
});
const themedTitleBar = process.platform === 'win32' || process.platform === 'linux';
const titleBarHeight = 32;
function windowColors() {
  const palette = uiPalettes[terminalPaletteFamily][terminalColorScheme];
  return { backgroundColor: palette['--bg'], overlay: { color: palette['--bg'], symbolColor: palette['--text'], height: titleBarHeight } };
}
function workspaceWindowAppearance(): Pick<Electron.BrowserWindowConstructorOptions, 'backgroundColor'|'titleBarStyle'|'titleBarOverlay'> {
  const { backgroundColor, overlay } = windowColors();
  return themedTitleBar ? { backgroundColor, titleBarStyle: 'hidden', titleBarOverlay: overlay } : { backgroundColor };
}
function syncWindowAppearance() {
  const { backgroundColor, overlay } = windowColors();
  for (const target of [window, sshWindow]) {
    if (!target || target.isDestroyed()) continue;
    target.setBackgroundColor(backgroundColor);
    if (themedTitleBar) target.setTitleBarOverlay(overlay);
  }
}
function sshWindowState(): SshWindowState { return { detached: !!sshWindow && !sshWindow.isDestroyed(), sessionId: sshWindowSession }; }
function publishSshWindow() {
  const state = sshWindowState();
  if(quitting)return state;
  for (const target of [window, sshWindow]) if (target && !target.isDestroyed()) target.webContents.send('berth:sshWindowState', state);
  return state;
}
async function openSshWindow() {
  if (sshWindow && !sshWindow.isDestroyed()) { if (sshWindow.isMinimized()) sshWindow.restore(); sshWindow.show(); sshWindow.focus(); return; }
  const target = new BrowserWindow({ width: 1100, height: 700, minWidth: 640, minHeight: 360, title: 'AgentBerth · SSH', icon: iconFile, show: false, ...workspaceWindowAppearance(), webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, partition:workspacePartition() } });
  sshWindow = target;
  publishSshWindow();
  target.once('ready-to-show', () => { if (!quitting) { target.show(); target.focus(); } });
  target.on('closed', () => { if (sshWindow === target) { sshWindow = null; publishSshWindow(); if (!quitting) showWindow(); } });
  try { await secureWindow(target, true); }
  catch (error) { if (!target.isDestroyed()) target.destroy(); throw error; }
}
function createWindow() {
  window = new BrowserWindow({ width: 1440, height: 940, minWidth: 1000, minHeight: 700, title: 'AgentBerth · 泊栈', icon: iconFile, show: false, ...workspaceWindowAppearance(), webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, partition:workspacePartition() } });
  window.once('ready-to-show',()=>{if(!quitting)window?.show();});
  window.on('close', event => { if (!quitReady) { event.preventDefault(); window?.hide(); } });
  window.on('closed', () => { window = null; });
  void secureWindow(window);
}

function trusted(event: Electron.IpcMainInvokeEvent): void {
  if (![window, sshWindow].some(target => target && !target.isDestroyed() && event.sender === target.webContents && event.senderFrame === target.webContents.mainFrame)) throw new Error('无权访问本地接口');
}
ipcMain.handle('berth:pluginBrowser',async(event,raw:unknown)=>{trusted(event);if(event.sender!==window?.webContents)throw new Error('仅主窗口支持原生 Web 视图');return pluginBrowser?.request(pluginBrowserRequestSchema.parse(raw));});
ipcMain.handle('berth:resourcePids',event=>{trusted(event);if(event.sender!==window?.webContents)throw new Error('仅主窗口可读取工作台进程');return {applicationPids:{'deepseek-harness':pluginBrowser?.processIds()??[]}};});
ipcMain.handle('berth:extensions',async(event,raw:unknown)=>{trusted(event);const request=extensionRequestSchema.parse(raw);if(!connection)await reconnect();trusted(event);return connection!.rpc('extensions',{request});});
ipcMain.handle('berth:installExtension',async(event,development:unknown=false)=>{
  trusted(event);
  if(quitting||changingWorkspace)throw new Error('请等待工作区切换完成');
  if(typeof development!=='boolean')throw new Error('无效插件安装方式');
  if(development&&workspaceTargets.active)throw new Error('远程工作区请选择 ZIP 插件包');
  const result=await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender)!,
    development?{title:'加载插件开发目录',properties:['openDirectory']}:
      {title:workspaceTargets.active?'安装插件到服务器':'安装 AgentBerth 插件包',properties:['openFile'],filters:[{name:'AgentBerth 插件包',extensions:['zip']}]});
  if(result.canceled)return null;
  if(connecting)await connecting;
  if(!connection)await reconnect();
  trusted(event);
  if(quitting||changingWorkspace)throw new Error('请等待工作区切换完成');
  const target=connection!,endpoint=workspaceTargets.active,file=result.filePaths[0];
  if(!endpoint)return target.rpc('extensions',{request:{action:'install',path:file,development}});
  if('ssh' in endpoint)return workspaceProvision.installExtension(target,file);
  if(!desktopState?.server?.extensionUpload)throw new Error('当前服务器不支持通过地址与令牌上传插件，请更新服务端');
  const cancel=new AbortController();
  const unsubscribe=target.onClose(()=>cancel.abort());
  try{
    await uploadWorkspaceExtension(endpoint,file,cancel.signal);
    return await target.rpc('extensions',{request:{action:'list'}});
  }finally{unsubscribe();}
});
ipcMain.handle('berth:sshWindow', async (event, action: unknown, sessionId: unknown) => {
  if(action!=='state')requireExtension('ssh');
  trusted(event);
  if (quitting || typeof action !== 'string' || !['state','open','dock','select'].includes(action)) throw new Error('SSH 窗口操作无效');
  if (sessionId !== undefined && (typeof sessionId !== 'string' || (sessionId !== '' && !/^[a-f0-9-]{36}$/i.test(sessionId)))) throw new Error('SSH 会话无效');
  if (action === 'state') return sshWindowState();
  if (sessionId !== undefined) sshWindowSession = sessionId as string;
  if (action === 'open') await openSshWindow();
  if (action === 'dock') { sshWindow?.close(); showWindow(); }
  return publishSshWindow();
});
ipcMain.handle('berth:rpc', async (event, method: Method, params: Record<string, unknown>) => {
  trusted(event);
  if (quitting || method === 'shutdown' || method === 'shutdownIdle' || method === 'workspaceMaintenance' || ['terminalAppearance','restoreWorkspace','registerSshProvider','sshChallengeReply','sampleAccelerators','saveSshConnection','deleteSshConnection','remoteOpen','nativeSessionDetected'].includes(method)) throw new Error('请从托盘退出应用，或在设置中更新后台');
  const request = requestSchema.safeParse({ id: randomUUID(), method, params });
  if (!request.success) throw new Error('请求参数无效');
  if (connecting) await connecting;
  if(!connection)await reconnect();
  trusted(event);
  const targetConnection=connection!;
  if (method === 'attach') return terminalSubscriptions.attach(event.sender.id, String(params.sessionId), () => !event.sender.isDestroyed());
  if (method === 'detach') return terminalSubscriptions.detach(event.sender.id, String(params.sessionId));
  if ((method === 'resize' || method === 'input') && remoteSessionIds.has(String(params.sessionId))) {
    const target = sshWindow ?? window;
    // Ignore already queued work from the previous viewport during a handoff.
    if (!target || event.sender !== target.webContents) return null;
  }
  if(method==='resources'){const resourceParams=request.data.params as {applicationPids:Record<string,number[]>};return targetConnection.rpc(method,workspaceTargets.active?{appPids:[],applicationPids:{}}:{appPids:[...new Set([process.pid,...app.getAppMetrics().map(item=>item.pid)])].filter(pid=>Number.isSafeInteger(pid)&&pid>0).slice(0,128),applicationPids:resourceParams.applicationPids});}
  if(method==='remoteTransferCancel')return targetConnection.rpc(method,{...request.data.params,owner:'user'});
  if(method==='start'||method==='serviceAction')await syncTerminalAppearance();
  return targetConnection.rpc(method, request.data.params);
});
ipcMain.handle('berth:openSshConnection', async (event, alias: unknown) => {
  requireExtension('ssh');
  trusted(event);
  if (quitting || typeof alias !== 'string' || !alias || alias.length > 100) throw new Error('SSH 连接别名无效');
  if (connecting) await connecting;
  if (!connection) await reconnect();
  trusted(event);
  const target=connection!;
  await syncTerminalAppearance();
  return target.rpc('remoteOpen', {alias, owner:'user'});
});
ipcMain.handle('berth:saveSshConnection', async (event, rawConfig: unknown, connectionId: unknown, rawSecret: unknown, remember: unknown) => {
  requireExtension('ssh');
  trusted(event);
  const config = sshConnectionSchema.safeParse(rawConfig), secret = sshSecretSchema.safeParse(rawSecret ?? {});
  if (!config.success || !secret.success || (connectionId !== undefined && (typeof connectionId !== 'string' || !/^[a-f0-9-]{36}$/.test(connectionId))) || typeof remember !== 'boolean') throw new Error('SSH 连接配置无效');
  if (!connection) await reconnect();
  trusted(event);
  const target=connection!,sshVault=workspaceSshVault();
  const id = typeof connectionId === 'string' ? connectionId : randomUUID();
  const profiles = await target.rpc<import('../shared/protocol').SshConnection[]>('sshConnections');
  const previousProfile = profiles.find(profile => profile.id === id);
  const sameIdentity = previousProfile && previousProfile.hostname === config.data.hostname && previousProfile.port === config.data.port && previousProfile.username === config.data.username && previousProfile.authentication === config.data.authentication && previousProfile.privateKeyPath === config.data.privateKeyPath;
  const previous = sameIdentity ? sshVault.get(id) : {};
  const credentials = { ...previous, ...Object.fromEntries(Object.entries(secret.data).filter(([,value]) => value !== '')) };
  if (config.data.authentication === 'password' && !credentials.password) throw new Error('请输入此连接的登录密码；更换地址、用户名或登录方式后需重新输入');
  // Write secrets only after the daemon has accepted the public configuration.
  // Validate secure persistence before changing an existing public profile.
  if (remember && Object.values(credentials).some(Boolean) && (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'))) throw new Error('系统安全凭据存储不可用，请取消记住密码');
  const profile = await target.rpc('saveSshConnection', {connectionId: id, config: config.data});
  sshVault.save(id, config.data.authentication === 'password' ? { password: credentials.password } : config.data.authentication === 'key' ? { passphrase: credentials.passphrase } : {}, remember);
  void refreshAcceleratorNodes().then(() => petMonitor.reset(id)).catch(() => {});
  return profile;
});
ipcMain.handle('berth:deleteSshConnection', async (event, connectionId: unknown) => {
  trusted(event); if (typeof connectionId !== 'string') throw new Error('连接无效');
  if (!connection) await reconnect();
  trusted(event);
  const target=connection!,vault=workspaceSshVault();
  await target.rpc('deleteSshConnection',{connectionId});vault.delete(connectionId);
  if(target!==connection)return;
  if (pet?.preferences.monitorNodeIds.includes(connectionId)) await savePetPreferences({ ...pet.preferences, monitorNodeIds: pet.preferences.monitorNodeIds.filter(id => id !== connectionId) });
  void refreshAcceleratorNodes().catch(() => {});
});
ipcMain.handle('berth:sshKey', async event => { trusted(event); if(workspaceTargets.active)return null; const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender)!, {title:'选择 SSH 私钥文件',properties:['openFile']}); return result.canceled ? null : result.filePaths[0]; });
ipcMain.handle('berth:appearance',async(event,mode:unknown,resolved:unknown,palette:unknown)=>{trusted(event);requireExtension('appearance');if(palette!==undefined&&uiPalette(palette)!==palette)throw new Error('无效配色');if(typeof mode!=='string'||!['system','light','dark'].includes(mode))throw new Error('无效主题');if(resolved!==undefined&&resolved!=='dark'&&resolved!=='light')throw new Error('无效主题');terminalPaletteFamily=uiPalette(palette);nativeTheme.themeSource=mode as 'system'|'light'|'dark';terminalColorScheme=mode==='system'?(resolved as ResolvedAppearance|undefined)??(nativeTheme.shouldUseDarkColors?'dark':'light'):mode as ResolvedAppearance;syncWindowAppearance();await syncTerminalAppearance();});
nativeTheme.on('updated',()=>{const next:ResolvedAppearance=nativeTheme.shouldUseDarkColors?'dark':'light';if(next!==observedNativeScheme){observedNativeScheme=next;terminalColorScheme=next;}syncWindowAppearance();void syncTerminalAppearance().catch(console.error);});
ipcMain.handle('berth:mcpConfig', (event, provider: unknown = 'claude') => {
  requireExtension('ssh');
  trusted(event); if(workspaceTargets.active)throw new Error('请在服务器上生成 MCP 配置'); if (provider !== 'claude' && provider !== 'opencode') throw new Error('不支持的 Agent 类型');
  const args = [app.isPackaged ? path.join(process.resourcesPath, 'mcp', 'mcp.cjs') : path.join(__dirname, 'mcp.cjs'), dataDirectory];
  return JSON.stringify(provider === 'opencode' ? { mcp: { agentberth: { type: 'local', command: [process.execPath, ...args], environment: { ELECTRON_RUN_AS_NODE: '1' }, enabled: true } } } : { mcpServers: { agentberth: { command: process.execPath, args, env: { ELECTRON_RUN_AS_NODE: '1' } } } }, null, 2);
});
const skillManager = new SkillManager();
ipcMain.handle('berth:skills', async (event, input: unknown) => {
  requireExtension('agents');
  trusted(event);
  if(workspaceTargets.active){
    if(!desktopState?.server?.skills)throw new Error('更新服务端后可浏览服务器 Skills');
    if(!connection?.connected)throw new Error('服务器连接已断开');
    return connection.rpc('workspaceSkills',{request:skillReadRequestSchema.parse(input)});
  }
  const request = skillRequestSchema.parse(input);
  if(['codex','claude','opencode','pi'].includes(request.location.agentId))requireExtension('agent.'+request.location.agentId);
  let projectPath: string | undefined;
  let integration = ['claude', 'opencode', 'pi'].includes(request.location.agentId) ? request.location.agentId as import('./agent-integration').IntegrationProvider : undefined;
  let skills = builtinSkillProviders.find(agent => agent.id === request.location.agentId)?.skills;
  if (request.location.projectId || !skills) {
    if (connecting) await connecting;
    if (!connection) await reconnect();
    const state = await connection!.rpc<import('../shared/protocol').State>('state');
    const definition = (state.agents ?? []).find(agent => agent.id === request.location.agentId);
    if (!definition?.skills && (definition?.integration === 'claude' || definition?.integration === 'opencode' || definition?.integration === 'pi')) integration ??= definition.integration;
    skills ??= definition?.skills ?? builtinSkillProviders.find(agent => agent.id === definition?.integration)?.skills;
    projectPath = request.location.projectId ? state.projects.find(project => project.id === request.location.projectId)?.path : undefined;
    if (request.location.projectId && !projectPath) throw new Error('项目不存在，请重新选择');
  }
  if (!skills) throw new Error('此 Agent 尚未通过插件声明 Skill 管理能力，请更新同一个 Agent 配置或脚本');
  if (integration) skills = { ...skills, user: path.join(integrationRoot(integration), 'skills') };
  return skillManager.run(skillRoot(skills, projectPath), request);
});
ipcMain.handle('berth:directory', async event => { trusted(event); if(workspaceTargets.active)return null; const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender)!, { properties: ['openDirectory'] }); return result.canceled ? null : result.filePaths[0]; });
ipcMain.handle('berth:transcript', async event => { trusted(event); if(workspaceTargets.active)return null; const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender)!, { properties: ['openFile'], filters: [{ name: 'Agent 对话记录', extensions: ['jsonl', 'json'] }] }); return result.canceled ? null : result.filePaths[0]; });
ipcMain.handle('berth:executable', async (event,kind?:unknown) => { trusted(event); if(workspaceTargets.active)return null; if(kind!==undefined&&kind!=='acp')throw new Error('文件类型无效');const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender)!, { properties: ['openFile'], ...(process.platform === 'win32' ? { filters: [{ name: kind==='acp'?'ACP 程序或脚本':'终端程序', extensions: kind==='acp'?['exe','com','cmd','bat','ps1']:['exe'] }] } : {}) }); return result.canceled ? null : result.filePaths[0]; });
ipcMain.handle('berth:copy', async (event, text: string) => { trusted(event); if (typeof text !== 'string' || text.length > MAX_CLIPBOARD_TEXT) throw new Error('复制内容过长或格式无效'); await clipboard.writeText(text); });
ipcMain.handle('berth:clipboard', async event => { trusted(event); const text = await clipboard.readText(); if (text.length > MAX_PASTE_TEXT) throw new Error('剪贴板文字过长，请分段粘贴（每次最多 65536 个字符）'); return text; });
ipcMain.handle('berth:external', async (event, url: string) => { trusted(event); await shell.openExternal(externalWebUrl(url)); });
ipcMain.handle('berth:openProject', async (event, folder: string) => {
  trusted(event);
  if (!connection) await reconnect();
  const state = await connection!.rpc<any>('state');
  trusted(event);
  if(workspaceTargets.active)throw new Error('请在工作台文件面板查看服务器项目');
  if (!state.projects.some((project: any) => project.path === folder)) throw new Error('只能打开已登记的项目目录');
  const error = await shell.openPath(folder);
  if (error) throw new Error(error);
});
ipcMain.handle('berth:reconnect', async event => {
  trusted(event);
  if(connection?.connected)return;
  if(reconnectTimer){clearTimeout(reconnectTimer);reconnectTimer=null;}
  try{await reconnect();}
  catch(error){
    if(workspaceTargets.active&&workspaceFailureKind(error)==='network')scheduleWorkspaceReconnect();
    emit({event:'connection',data:{connected:false,error:String(error)}});
    throw error;
  }
});
ipcMain.handle('berth:quitDesktop', event => { trusted(event); quitDesktopOnly(); });
ipcMain.handle('berth:restart', async event => {
  trusted(event);
  if(workspaceTargets.active||changingWorkspace)throw new Error('请通过 Linux 服务管理服务器进程');
  if (connecting) await connecting;
  restarting = true;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  connecting = (async () => {
    await stopIdleDaemon(dataDirectory);
    connection?.close(true); connection = null;
    await connectWorkspace();
  })().finally(() => { connecting = null; restarting = false; });
  try { await connecting; }
  catch (error) { if (!connection?.connected) { connection = null; emit({ event: 'connection', data: { connected: false, error: String(error) } }); } throw error; }
});

ipcMain.handle('berth:saveAcpMarkdown',async(event,title:unknown,markdown:unknown)=>{
  trusted(event);
  if(event.sender!==window?.webContents||typeof title!=='string'||title.length>100||typeof markdown!=='string'||Buffer.byteLength(markdown)>160*1024*1024)throw new Error('ACP 导出请求无效或内容过大');
  const name=title.replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[. ]+$/,'')||'ACP';
  const result=await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender)!,{title:'导出 ACP 会话',defaultPath:name+'.md',filters:[{name:'Markdown',extensions:['md']}]});
  if(result.canceled||!result.filePath)return null;
  const {writeFile}=await import('node:fs/promises');
  await writeFile(result.filePath,markdown,{mode:0o600});
  return result.filePath;
});
ipcMain.handle('berth:exportPluginKit', async event => {
  trusted(event);
  const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender)!, { title: '选择插件开发目录的保存位置', properties: ['openDirectory', 'createDirectory'] });
  return result.canceled ? null : exportPluginKit(result.filePaths[0], resourceRoot);
});
ipcMain.handle('berth:pluginPrompt', async (event, folder?: string,topic?:unknown) => {
  trusted(event);
  if (folder !== undefined && (typeof folder !== 'string' || folder.length > 4096 || /[\r\n\x00]/.test(folder))) throw new Error('插件目录无效');
  if(topic!==undefined&&topic!=='superagent-source')throw new Error('开发指南类型无效');
  if(topic==='superagent-source')return [
    '请按以下指南为 AgentBerth 开发 Superagent 信息源插件。先确认目标渠道、认证方式与授权用户，再实施；不要修改工作台核心或 Agent 配置。',
    ...(folder?['开发套件目录：'+folder]:[]),
    readFileSync(path.join(resourceRoot,'docs','SUPERAGENT_SOURCE_DEVELOPMENT.md'),'utf8'),
    '以下是可直接加载的完整本地示例，不访问外部服务。将其复制为新插件后实现渠道接收与回传：',
    ...['agentberth.extension.json','index.cjs'].map(name=>name+'\n```'+(name.endsWith('.json')?'json':'js')+'\n'+readFileSync(path.join(resourceRoot,'examples','superagent-source-local',name),'utf8')+'\n```'),
  ].join('\n\n').replace(/\r\n?/g,'\n');
  return developmentPrompt(readFileSync(path.join(resourceRoot, 'docs', 'CORDIS_PLUGIN_DEVELOPMENT.md'), 'utf8'), folder);
});

const directWorkspaceFields={address:z.string().max(2048),token:z.string().max(128).optional(),ca:z.string().max(65536).optional()};
const workspaceTargetRequest=z.discriminatedUnion('action',[
  z.object({action:z.literal('state')}).strict(),
  z.object({action:z.literal('certificate')}).strict(),
  z.object({action:z.literal('local'),forget:z.boolean().optional()}).strict(),
  z.object({action:z.literal('forget'),address:z.string().max(2048)}).strict(),
  z.object({action:z.literal('start')}).strict(),
  z.object({action:z.literal('check'),...directWorkspaceFields}).strict(),
  z.object({action:z.literal('connect'),...directWorkspaceFields,name:z.string().max(80).optional(),remember:z.boolean()}).strict(),
]);
ipcMain.handle('berth:workspaceTarget',async(event,raw:unknown)=>{
  trusted(event);
  if(event.sender!==window?.webContents)throw new Error('请在主窗口切换工作区');
  const request=workspaceTargetRequest.parse(raw);
  if(request.action==='state')return {...workspaceTargets.state(),desktopBuild:workspaceBuildInfo,server:desktopState?.server};
  if(request.action==='check'){
    const endpoint=workspaceTargets.endpoint(request.address,request.token,request.ca);
    const probe=await DaemonConnection.openWorkspace(endpoint,()=>{},undefined,false);
    try{
      const state=await probe.rpc<import('../shared/protocol').State>('state');
      if(!state.server)throw new Error('目标进程不是 AgentBerth 服务端');
      return {...workspaceTargets.state(),desktopBuild:workspaceBuildInfo,server:state.server,
        compatible:state.apiVersion===API_VERSION&&state.server.version===WORKSPACE_SERVER_VERSION};
    }finally{probe.close(true);}
  }
  if(request.action==='forget'){
    if(changingWorkspace)throw new Error('请等待当前工作区切换完成');
    workspaceTargets.forget(request.address);
    return workspaceTargets.state();
  }
  if(request.action==='start'){
    const endpoint=workspaceTargets.active;
    if(!endpoint||!('ssh' in endpoint))throw new Error('请在服务器上启动 AgentBerth 服务');
    if(changingWorkspace||restarting||quitting)throw new Error('请等待当前工作区切换完成');
    const probe=await workspaceProvision.inspect(endpoint);
    if(probe.status==='missing'){
      workspaceProvision.discard(probe.id);
      throw new Error('请打开工作区连接并部署服务端');
    }
    trusted(event);
    return switchWorkspace(undefined,!!workspaceTargets.state().savedSsh,false,{id:probe.id,progress:()=>{}},workspaceTargets.name);
  }
  if(request.action==='certificate'){
    const result=await dialog.showOpenDialog(window!,{title:'选择服务器 CA 证书',properties:['openFile'],filters:[{name:'PEM 证书',extensions:['pem','crt','cer']}]});
    if(result.canceled)return null;
    trusted(event);
    const file=result.filePaths[0];
    if(statSync(file).size>65536)throw new Error('CA 证书文件过大');
    return workspaceCertificate(readFileSync(file,'utf8'))??null;
  }
  if(request.action==='local'){workspaceProvision.discard();return switchWorkspace(undefined,false,request.forget);}
  workspaceProvision.discard();
  return switchWorkspace(workspaceTargets.endpoint(request.address,request.token,request.ca),request.remember,false,undefined,request.name);
});

const workspaceSshRequest=z.discriminatedUnion('action',[
  z.object({action:z.literal('probe'),settings:workspaceSshSettings,password:z.string().max(4096).optional(),passphrase:z.string().max(4096).optional()}).strict(),
  z.object({action:z.literal('activate'),id:z.uuid(),remember:z.boolean(),name:z.string().max(80).optional(),upgrade:z.boolean().optional()}).strict(),
  z.object({action:z.literal('cancel')}).strict(),
  z.object({action:z.literal('discard'),id:z.uuid()}).strict(),
]);
ipcMain.handle('berth:workspaceSshKey',async event=>{
  trusted(event);
  if(event.sender!==window?.webContents)throw new Error('请在主窗口配置 SSH 连接');
  const result=await dialog.showOpenDialog(window!,{title:'选择 SSH 私钥',properties:['openFile']});
  return result.canceled?null:result.filePaths[0];
});
ipcMain.handle('berth:workspaceSsh',async(event,raw:unknown)=>{
  trusted(event);
  if(event.sender!==window?.webContents||quitting)throw new Error('请在主窗口配置 SSH 连接');
  const parsed=workspaceSshRequest.safeParse(raw);
  if(!parsed.success)throw new Error(parsed.error.issues[0]?.message??'SSH 连接配置无效');
  const request=parsed.data;
  if(request.action==='cancel'){workspaceProvision.cancelUpload();return;}
  if(request.action==='discard'){workspaceProvision.discard(request.id);return;}
  if(request.action==='probe'){
    if(changingWorkspace||restarting)throw new Error('请等待当前工作区切换完成');
    const target=workspaceTargets.sshEndpoint(request.settings,request.password,request.passphrase);
    const result=await workspaceProvision.inspect(target);
    if(event.sender.isDestroyed()||quitting){workspaceProvision.discard(result.id);return;}
    return result;
  }
  return switchWorkspace(undefined,request.remember,false,{id:request.id,upgrade:request.upgrade,progress:phase=>{
    if(!event.sender.isDestroyed())event.sender.send('berth:workspaceProvisionProgress',phase);
  }},request.name);
});

ipcMain.handle('berth:appInfo', event => {
  trusted(event);
  return { version: app.getVersion(), platform: process.platform, arch: process.arch, osRelease: release(), electron: process.versions.electron, node: process.versions.node, packaged: app.isPackaged };
});
ipcMain.handle('berth:dataDirectory', async event => {
  trusted(event);
  const error = await shell.openPath(dataDirectory); if (error) throw new Error(error);
});
