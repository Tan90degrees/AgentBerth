import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { serverTokenPattern, workspaceServerAddress, type WorkspaceConnection, type WorkspaceEndpoint, type WorkspaceSshEndpoint, type WorkspaceSshSettings, type WorkspaceTarget, type WorkspaceSavedTarget } from '../shared/workspace-server';
import {sshWorkspaceAddress, sshWorkspaceEndpoint, sshWorkspaceSecrets, workspaceSshSettings} from './workspace-ssh-config';

interface Vault {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}
type Saved = { address: string; name: string; ca?: string; secret?: string; ssh?:WorkspaceSshSettings };

export function workspaceKey(address?: string): string {
  return address ? createHash('sha256').update(address).digest('hex').slice(0, 32) : '';
}

export function workspaceCertificate(value?: string): string | undefined {
  if (!value) return;
  if (Buffer.byteLength(value)>64*1024) throw new Error('CA 证书文件过大');
  const certificates=value.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)??[];
  if(!certificates.length||value.replace(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g,'').trim())
    throw new Error('请选择 PEM 格式的 CA 证书');
  for(const pem of certificates) new X509Certificate(pem);
  return certificates.join('\n');
}

export class WorkspaceTargets {
  private current?: WorkspaceConnection;
  private saved = new Map<string,Saved>();
  private recent?: string;
  constructor(private file: string, private vault: Vault) {}

  load() {
    this.current=undefined;
    this.saved.clear();
    this.recent=undefined;
    try {
      const value=JSON.parse(readFileSync(this.file,'utf8'));
      const profiles=Array.isArray(value.profiles)?value.profiles:[value];
      for(const raw of profiles){
        try{
          const ssh=raw.ssh===undefined?undefined:workspaceSshSettings.parse(raw.ssh);
          const address=ssh?sshWorkspaceAddress(ssh):workspaceServerAddress(raw.address);
          const name=typeof raw.name==='string'?raw.name.trim().slice(0,80):'';
          this.saved.set(address,{address,name,ssh,ca:ssh?undefined:workspaceCertificate(raw.ca),
            secret:typeof raw.secret==='string'&&raw.secret.length<=32768?raw.secret:undefined});
        }catch{/* A damaged record does not hide other saved servers. */}
      }
      this.recent=this.saved.has(value.recent)?value.recent:[...this.saved.keys()].at(-1);
      const address=Array.isArray(value.profiles)?value.active:value.active===true?this.recent:undefined;
      const active=this.saved.get(address);
      if(active?.secret)this.current=active.ssh?this.sshEndpoint(active.ssh):this.endpoint(active.address);
    }catch{/* A missing vault or profile is recovered through the connection editor. */}
  }

  get active() { return this.current; }
  get name() { return this.current&&this.saved.get(this.current.address)?.name; }

  state(): WorkspaceTarget {
    const profiles:WorkspaceSavedTarget[]=[...this.saved.values()].map(({address,name,ssh,secret,ca})=>({
      address,name,ssh,savedToken:!!secret&&!ssh,savedSsh:!!secret&&!!ssh,hasCertificate:!!ca,
    }));
    const selected=profiles.find(profile=>profile.address===(this.current?.address??this.recent));
    return {profiles,address:this.current?.address,recentAddress:this.recent,savedToken:!!selected?.savedToken,
      hasCertificate:!!selected?.hasCertificate,ssh:selected?.ssh,savedSsh:selected?.savedSsh};
  }

  endpoint(input:string,token?:string,certificate?:string): WorkspaceEndpoint {
    const address=workspaceServerAddress(input);
    const saved=this.saved.get(address);
    const active=this.current?.address===address&&'token' in this.current?this.current:undefined;
    let credential=token?.trim()||active?.token;
    if(!credential&&saved?.secret&&this.safe()){
      try { credential=this.vault.decryptString(Buffer.from(saved.secret,'base64')); }
      catch { throw new Error('无法读取已保存的令牌，请重新输入'); }
    }
    if(!credential||!serverTokenPattern.test(credential))throw new Error('请输入 64 位服务器令牌');
    const ca=certificate===undefined?(active?.ca??saved?.ca):workspaceCertificate(certificate);
    if(ca&&address.startsWith('ws:'))throw new Error('CA 证书用于 wss:// 连接');
    return {address,token:credential,ca};
  }

  sshEndpoint(settings:WorkspaceSshSettings,password?:string,passphrase?:string):WorkspaceSshEndpoint{
    const address=sshWorkspaceAddress(settings);
    const active=this.current?.address===address&&'ssh' in this.current?this.current:undefined;
    const profile=this.saved.get(address);
    const saved=profile?.ssh?.authentication===settings.authentication&&profile.ssh.keyPath===settings.keyPath?profile:undefined;
    const reuse=active?.ssh.authentication===settings.authentication&&active.ssh.keyPath===settings.keyPath?active:undefined;
    let secret:ReturnType<typeof sshWorkspaceSecrets.parse>={};
    if(saved?.secret&&this.safe()&&!password&&!passphrase){
      try{secret=sshWorkspaceSecrets.parse(JSON.parse(this.vault.decryptString(Buffer.from(saved.secret,'base64'))));}
      catch{throw new Error('无法读取已保存的 SSH 凭据，请重新输入');}
    }
    return sshWorkspaceEndpoint(settings,password||reuse?.password||secret.password,passphrase||reuse?.passphrase||secret.passphrase);
  }

  select(endpoint: WorkspaceConnection | undefined, remember = false, forget = false, name?:string) {
    const profiles=new Map(this.saved);
    let recent=this.recent;
    if(endpoint){
      this.checkRemember(remember);
      const value='ssh' in endpoint?JSON.stringify({password:endpoint.password,passphrase:endpoint.passphrase}):endpoint.token;
      const secret=remember?this.vault.encryptString(value).toString('base64'):undefined;
      const address=endpoint.address;
      profiles.delete(address);
      profiles.set(address,{address,secret,name:name?.trim()??this.saved.get(address)?.name??'',...('ssh' in endpoint?{ssh:endpoint.ssh}:{ca:endpoint.ca})});
      recent=address;
    }else if(forget&&recent){
      profiles.delete(recent);
      recent=[...profiles.keys()].at(-1);
    }
    this.save(profiles,recent,remember?endpoint?.address:undefined);
    this.current=endpoint;
  }

  forget(address:string){
    if(this.current?.address===address)throw new Error('请先切换工作区再删除当前连接');
    const profiles=new Map(this.saved);profiles.delete(address);
    const recent=this.recent===address?[...profiles.keys()].at(-1):this.recent;
    const active=this.current&&profiles.get(this.current.address)?.secret?this.current.address:undefined;
    this.save(profiles,recent,active);
  }

  checkRemember(remember:boolean){if(remember&&!this.safe())throw new Error('当前系统没有安全凭据存储，请取消记住凭据');}
  private safe(){return this.vault.isEncryptionAvailable()&&this.vault.getSelectedStorageBackend?.()!=='basic_text';}
  private save(profiles:Map<string,Saved>,recent?:string,active?:string){
    if(profiles.size){
      const file=this.file+'.tmp';
      writeFileSync(file,JSON.stringify({profiles:[...profiles.values()],recent,active}),{mode:0o600});
      renameSync(file,this.file);
    }else rmSync(this.file,{force:true});
    this.saved=profiles;
    this.recent=recent;
  }
}
