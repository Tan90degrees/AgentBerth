export const DEFAULT_WORKSPACE_SERVER_PORT = 7467;
export const WORKSPACE_SERVER_VERSION = 1;
export const WORKSPACE_EXTENSION_PATH = '/extension-package';
export const serverTokenPattern = /^[a-f0-9]{64}$/;

export interface WorkspaceBuild { release: string; build: string }
export interface WorkspaceServerInfo {
  version: number;
  hostname: string;
  extensionUpload?: true;
  build?: WorkspaceBuild;
  maintenance?: true;
  skills?: true;
}
export interface WorkspaceActivity { terminals: number; acp: number; jobs: number }
export type WorkspaceFailureKind = 'network' | 'authentication' | 'service' | 'version' | 'trust';
export interface WorkspaceFailure { kind: WorkspaceFailureKind; retryAt?: number }
export function workspaceFailureKind(error: unknown): WorkspaceFailureKind {
  const detail = String(error);
  if (/证书|SSH 主机(?:指纹|密钥|信任)|certificate/i.test(detail)) return 'trust';
  if (/401|SSH 登录失败|令牌无效|权限验证失败|私钥|private.?key|无法读取已保存/i.test(detail)) return 'authentication';
  if (/不兼容|服务版本|协议版本/.test(detail)) return 'version';
  if (/服务器服务已停止|服务器后台尚未就绪/.test(detail)) return 'service';
  return 'network';
}
export interface WorkspaceSavedTarget {
  address: string;
  name: string;
  ssh?: WorkspaceSshSettings;
  savedToken: boolean;
  savedSsh?: boolean;
  hasCertificate: boolean;
}
export interface WorkspaceEndpoint {
  address: string;
  token: string;
  ca?: string;
}
export interface WorkspaceSshSettings {
  host: string;
  port: number;
  username: string;
  authentication: 'password' | 'key';
  keyPath?: string;
}
export interface WorkspaceSshEndpoint {
  address: string;
  ssh: WorkspaceSshSettings;
  password?: string;
  passphrase?: string;
}
export type WorkspaceConnection = WorkspaceEndpoint | WorkspaceSshEndpoint;
export interface WorkspaceSshProbe {
  id: string;
  status: 'running' | 'installed' | 'missing';
  arch: 'x64' | 'arm64';
  hostname: string;
  build?: WorkspaceBuild;
  update?: 'available' | 'stop-legacy';
  compatible?: boolean;
  activity?: WorkspaceActivity;
}
export type WorkspaceProvisionPhase = 'upload' | 'install' | 'start' | 'connect';
export interface WorkspaceProvisionProgress {
  phase: WorkspaceProvisionPhase;
  transferred?: number;
  total?: number;
  cancellable?: boolean;
}
export type WorkspaceSshAction =
  | { action:'probe'; settings:WorkspaceSshSettings; password?:string; passphrase?:string }
  | { action:'activate'; id:string; remember:boolean; name?:string; upgrade?:boolean }
  | { action:'cancel' }
  | { action:'discard'; id:string };
export interface WorkspaceTarget {
  profiles: WorkspaceSavedTarget[];
  desktopBuild?: WorkspaceBuild;
  server?: WorkspaceServerInfo;
  compatible?: boolean;
  address?: string;
  recentAddress?: string;
  savedToken: boolean;
  hasCertificate: boolean;
  ssh?: WorkspaceSshSettings;
  savedSsh?: boolean;
}
export type WorkspaceTargetAction =
  | { action: 'state' }
  | { action: 'certificate' }
  | { action: 'local'; forget?: boolean }
  | { action: 'connect'; address: string; token?: string; ca?: string; remember: boolean; name?:string }
  | { action: 'check'; address: string; token?: string; ca?: string }
  | { action: 'forget'; address: string }
  | { action: 'start' };

export interface WorkspaceDirectoryPage {
  path: string;
  parent: string | null;
  directories: { name: string; path: string }[];
  truncated: boolean;
}

export function workspaceServerAddress(input: string): string {
  const address = input.trim();
  if (!address || address.length > 2048 || /[\x00-\x20\x7f\\]/.test(address)) throw new Error('服务器地址无效');
  let url: URL;
  try { url = new URL(address); } catch { throw new Error('请输入完整服务器地址'); }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/' && url.pathname !== '/rpc'))
    throw new Error('服务器地址只能包含协议、主机和端口');
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if(url.protocol==='ws:'&&url.hostname==='localhost')url.hostname='127.0.0.1';
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback))
    throw new Error('服务器请使用 wss://，SSH 隧道可使用本机 ws:// 地址');
  return url.origin;
}
