import {ACP_MAX_STARTUP_TIMEOUT_MS} from '../shared/acp';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, API_VERSION, type Method, type Response, type RuntimeInfo, type ServerEvent, type State } from '../shared/protocol';
import { WORKSPACE_SERVER_VERSION, workspaceServerAddress, serverTokenPattern, type WorkspaceEndpoint } from '../shared/workspace-server';
import type { RemoteErrorDetails } from '../shared/remote-errors';

export class DaemonRpcError extends Error {
  constructor(message:string,readonly code?:string,readonly details:RemoteErrorDetails={}) { super(message); }
}

export class DaemonConnection {
  private silent = false;
  private pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  constructor(private socket: WebSocket, private onEvent: (event: ServerEvent) => void, hosted=false) {
    let ping:NodeJS.Timeout|undefined;
    if(hosted){
      let pong=true;
      socket.on('pong',()=>{pong=true;});
      ping=setInterval(()=>{
        if(!pong){socket.terminate();return;}
        if(socket.readyState===WebSocket.OPEN){pong=false;socket.ping();}
      },15_000);
      ping.unref();
    }
    socket.on('message', bytes => {
      let message: Response | ServerEvent;
      try { message = JSON.parse(bytes.toString()); } catch { socket.close(); return; }
      if ('event' in message) { this.onEvent(message); return; }
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id); clearTimeout(pending.timer);
      if (message.error) pending.reject(new DaemonRpcError(message.error,message.errorCode,message.errorDetails)); else pending.resolve(message.result);
    });
    socket.on('close', () => {
      clearInterval(ping);
      for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('后台连接已断开')); }
      this.pending.clear();
      if (!this.silent) this.onEvent({ event: 'connection', data: { connected: false } });
    });
    socket.on('error', () => {});
  }
  static open(runtime: RuntimeInfo,onEvent: (event: ServerEvent) => void): Promise<DaemonConnection>{
    return this.openSocket('ws://127.0.0.1:'+runtime.port+'/rpc',runtime.token,onEvent);
  }
  static async openWorkspace(endpoint:WorkspaceEndpoint,onEvent:(event:ServerEvent)=>void, tunnel?:Duplex,validate=true){
    const address=workspaceServerAddress(endpoint.address);
    if(!serverTokenPattern.test(endpoint.token))throw new Error('服务器令牌格式无效');
    const connection=await this.openSocket(address+'/rpc',endpoint.token,onEvent,endpoint.ca,true,tunnel);
    if(!validate)return connection;
    try{
      const state=await connection.rpc<State>('state');
      if(state.server?.version!==WORKSPACE_SERVER_VERSION||state.apiVersion!==API_VERSION)
        throw new Error('服务器协议版本与桌面版不兼容，请使用同版本的 AgentBerth');
      return connection;
    }catch(error){connection.close(true);throw error;}
  }
  private static openSocket(url:string,token:string,onEvent:(event:ServerEvent)=>void,ca?:string,hosted=false,tunnel?:Duplex):Promise<DaemonConnection>{
    return new Promise((resolve,reject)=>{
      const socket=new WebSocket(url,{headers:{Authorization:'Bearer '+token},
        handshakeTimeout:tunnel?undefined:hosted?8000:1000,followRedirects:false,
        ...(tunnel?{createConnection:()=>tunnel}:{}),
        ...(hosted?{rejectUnauthorized:true,ca,maxPayload:32*1024*1024,perMessageDeflate:false}:{}),
      });
      const timer=tunnel?setTimeout(()=>socket.terminate(),8000):undefined;
      const error=(reason:Error)=>{clearTimeout(timer);socket.terminate();reject(reason);};
      socket.once('error',error);
      socket.once('open',()=>{clearTimeout(timer);socket.removeListener('error',error);resolve(new DaemonConnection(socket,onEvent,hosted));});
    });
  }
  rpc<T = unknown>(method: Method, params: Record<string, unknown> = {}): Promise<T> {
    if (this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('后台连接已断开，请重新连接'));
    if (this.pending.size >= 128) return Promise.reject(new Error('请求过多，请稍后重试'));
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('后台响应超时')); }, ['start','acpSend','acpSubmit','acpProbe','acpNativeHistory','acpRegistryPrepare','acpOptions','acpAuthenticate','extensions'].includes(method) ? ACP_MAX_STARTUP_TIMEOUT_MS+60000 : method === 'gitOperation' ? 600000 : method.startsWith('git') ? 60000 : ['remoteOpen', 'remoteManage', 'remoteAgentClose', 'serviceAction', 'stop', 'shutdown', 'remoteReconnect','acpLogout','acpAuthTerminal'].includes(method) ? 60000 : ['remoteWait','remoteCommand','remoteReadOutput','remoteTransferStatus'].includes(method) ? 35000 : 15000);
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  close(silent = false): void { this.silent = silent; this.socket.close(); }
  onClose(listener:()=>void):()=>void{this.socket.once('close',listener);return ()=>{this.socket.removeListener('close',listener);};}
  get connected(): boolean { return this.socket.readyState === WebSocket.OPEN; }
}

function runtimeFile(directory: string): RuntimeInfo | null {
  try {
    const value = JSON.parse(readFileSync(path.join(directory, 'runtime.json'), 'utf8'));
    if (value.version !== PROTOCOL_VERSION || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 || !/^[a-f0-9]{64}$/.test(value.token) || !Number.isInteger(value.pid) || value.pid < 1) return null;
    return value as RuntimeInfo;
  } catch { return null; }
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error; }
}
async function waitForExit(pid: number): Promise<void> {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('后台尚未退出，请稍后重试');
}

// Never launch a new daemon while quitting, and never signal a PID from an
// unauthenticated or replaced runtime descriptor.
export async function shutdownDaemon(directory: string, restoreOnOpen = false): Promise<void> {
  const runtime = runtimeFile(directory);
  if (!runtime) {
    const lock = path.join(directory, 'daemon.lock');
    if (existsSync(lock)) {
      const pid = Number(readFileSync(lock, 'utf8'));
      if (!Number.isInteger(pid) || pid < 1 || isAlive(pid)) throw new Error('后台正在启动或无法确认，请稍后重试退出');
    }
    return;
  }
  if (!isAlive(runtime.pid)) return;
  const candidate = await DaemonConnection.open(runtime, () => {});
  try {
    let state = await candidate.rpc<State>('state');
    if (runtimeFile(directory)?.token !== runtime.token) throw new Error('后台实例已变化，请重新连接后重试');
    if (state.apiVersion >= 4) {
      try { await candidate.rpc('shutdown', state.apiVersion >= 40 ? {restoreOnOpen} : {}); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== '后台连接已断开') throw error;
        // A fully stopped authenticated daemon may close before Windows delivers
        // its final reply. Never replay shutdown; verify its completed cleanup.
        await waitForExit(runtime.pid);
        if (existsSync(path.join(directory,'runtime.json')) || existsSync(path.join(directory,'daemon.lock'))) throw error;
      }
    }
    else {
      // Older backends have stop + idle shutdown. Drain first, then use their
      // atomic idle gate; never forcibly abandon still-running process trees.
      const deadline = Date.now() + 10000;
      while (state.sessions.some(session => ['running', 'stopping'].includes(session.latestRun?.status ?? ''))) {
        await Promise.all(state.sessions.filter(session => session.latestRun?.status === 'running').map(session => candidate.rpc('stop', { sessionId: session.id })));
        if (Date.now() >= deadline) throw new Error('部分终端尚未停止，请重试退出');
        await new Promise(resolve => setTimeout(resolve, 100));
        state = await candidate.rpc<State>('state');
      }
      await stopIdleDaemon(directory);
    }
    await waitForExit(runtime.pid);
  } finally { candidate.close(true); }
}

async function stopConnectedIdleDaemon(directory: string, runtime: RuntimeInfo, candidate: DaemonConnection): Promise<void> {
  if (runtimeFile(directory)?.token !== runtime.token) throw new Error('后台实例已变化，请重新连接后重试');
  try { await candidate.rpc('shutdownIdle'); }
  catch (error) {
    if (!(error instanceof Error) || error.message !== '后台连接已断开') throw error;
    await waitForExit(runtime.pid);
    if (runtimeFile(directory)?.token === runtime.token || existsSync(path.join(directory, 'daemon.lock'))) throw error;
    return;
  }
  await waitForExit(runtime.pid);
}

export async function stopIdleDaemon(directory: string): Promise<void> {
  const runtime = runtimeFile(directory);
  if (!runtime) throw new Error('无法确认后台进程，请重新连接后重试');
  const candidate = await DaemonConnection.open(runtime, () => {});
  try {
    const state = await candidate.rpc<State>('state');
    if (state.sessions.some(session => ['running', 'stopping'].includes(session.latestRun?.status ?? ''))) throw new Error('请先停止全部终端，再更新后台');
    await stopConnectedIdleDaemon(directory, runtime, candidate);
  } finally { candidate.close(true); }
}

async function assertCompatibleDaemon(candidate: DaemonConnection): Promise<void> {
  const { apiVersion } = await candidate.rpc<State>('state');
  if (apiVersion !== API_VERSION && !(Number.isInteger(apiVersion) && apiVersion >= 44 && apiVersion < API_VERSION)) {
    throw new DaemonRpcError('运行中的后台协议与当前版本不兼容，请从托盘完整退出旧版后重新打开。工作区数据会保留。', 'BACKEND_UPGRADE_REQUIRED');
  }
}

function isLegacyIntegrationError(error: unknown): boolean {
  if (!(error instanceof DaemonRpcError)) return false;
  try {
    const issues: unknown = JSON.parse(error.message);
    if (!Array.isArray(issues) || issues.length !== 1) return false;
    const issue = issues[0];
    // The Wiki-only test build returns Zod's legacy integration enum error
    // before it can report its API version. Match only this validation issue.
    return issue?.code === 'invalid_value' && Array.isArray(issue.path) &&
      issue.path.length === 1 && issue.path[0] === 'integration' &&
      Array.isArray(issue.values) && issue.values.join(',') === 'codex,claude,opencode';
  } catch { return false; }
}

export async function connectDaemon(directory: string, daemonFile: string, executable: string, onEvent: (event: ServerEvent) => void): Promise<DaemonConnection> {
  const runtime = runtimeFile(directory);
  if (runtime) {
    let candidate: DaemonConnection | undefined;
    try { candidate = await DaemonConnection.open(runtime, onEvent); }
    catch (error) {
      if (isAlive(runtime.pid)) throw new Error('后台进程仍在运行但无法连接，请稍后重试', { cause: error });
    }
    if (candidate) {
      try {
        await assertCompatibleDaemon(candidate);
        return candidate;
      } catch (error) {
        try {
          if (!isLegacyIntegrationError(error)) throw error;
          // Keep the old process in charge of its idle gate. An active
          // terminal or a pending operation prevents replacement.
          await stopConnectedIdleDaemon(directory, runtime, candidate);
        } finally { candidate.close(true); }
      }
    }
  }
  const child = spawn(executable, [daemonFile, directory], {
    detached: true, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  let spawnError: Error | null = null;
  child.once('error', error => { spawnError = error; });
  child.once('exit',(code,signal)=>{
    // Exit codes distinguish a JS exception from native ConPTY termination.
    // PID tags keep a late exit from being attributed to a replacement daemon.
    try {const current=runtimeFile(directory);if(!current||current.pid===child.pid)writeFileSync(path.join(directory,'daemon-exit.json'),JSON.stringify({pid:child.pid,code,signal,time:new Date().toISOString()}),{mode:0o600});}catch{}
  });
  child.unref();
  // The spawned daemon writes its own startup error before exiting; match its
  // PID to prevent a stale error from a previous launch masking the real cause.
  const startupFailure = () => {
    try {
      const value = JSON.parse(readFileSync(path.join(directory, 'daemon-startup-error.json'), 'utf8'));
      return value.pid === child.pid && typeof value.message === 'string' && value.message.length <= 8192 ? value.message : null;
    } catch { return null; }
  };
  // Windows antivirus/signature checks can delay first launch of a packaged
  // binary; stop immediately if the daemon exits instead of waiting 30 seconds.
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    const failure = startupFailure();
    if (failure) throw new Error(failure.replace(/^Error:\s*/, ''));
    const next = runtimeFile(directory);
    if (next) {
      const candidate = await DaemonConnection.open(next, onEvent).catch(() => undefined);
      if (candidate) {
        try { await assertCompatibleDaemon(candidate); return candidate; }
        catch (error) { candidate.close(true); throw error; }
      }
    }
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('后台进程启动后立即退出（退出码 '+String(child.exitCode)+'）。请查看数据目录中的 daemon-startup-error.json');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('后台启动超时。请查看数据目录中的 daemon-startup-error.json 或检查杀毒软件拦截情况。');
}
