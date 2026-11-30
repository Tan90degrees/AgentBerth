import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import { z } from 'zod';
import { API_VERSION, PROTOCOL_VERSION, type ServerEvent, type State } from '../shared/protocol';
import { serverTokenPattern, WORKSPACE_SERVER_VERSION, type WorkspaceActivity, type WorkspaceBuild, type WorkspaceProvisionProgress, type WorkspaceSshEndpoint, type WorkspaceSshProbe } from '../shared/workspace-server';
import { DaemonConnection } from './connection';
import { workspaceExtensionSize } from './workspace-extension';
import type { ExtensionSnapshot } from '../shared/extensions';

export type VerifyWorkspaceHost = (endpoint:WorkspaceSshEndpoint,fingerprint:string,interactive:boolean)=>Promise<boolean>;
type Architecture=WorkspaceSshProbe['arch'];
type Inspection={arch:Architecture;home:string;hostname:string;installed:boolean;live:boolean;build?:WorkspaceBuild;runtime?:{token:string;port:number}};
const runtimeSchema=z.object({version:z.literal(PROTOCOL_VERSION),pid:z.number().int().min(2),port:z.number().int().min(1).max(65535),token:z.string().regex(serverTokenPattern)});
const prefix='AgentBerth:';
const buildSchema=z.object({release:z.string().regex(/^\d+\.\d+\.\d+$/),build:z.string().regex(/^[a-f0-9]{40}$/)});

const inspectScript=String.raw`
set -eu
case "$(uname -s):$(uname -m)" in
  Linux:x86_64|Linux:amd64) arch=x64 ;;
  Linux:aarch64|Linux:arm64) arch=arm64 ;;
  *) exit 20 ;;
esac
case "$HOME" in /*) ;; *) exit 21 ;; esac
data="$HOME/.local/share/agentberth-server"
entry="$HOME/.local/opt/agentberth-server/bin/agentberth-server"
printf 'AgentBerth:arch=%s\nAgentBerth:home=%s\nAgentBerth:hostname=%s\n' "$arch" "$HOME" "$(uname -n)"
if test -x "$entry"; then
  printf 'AgentBerth:installed=yes\n'
  if test -f "$HOME/.local/opt/agentberth-server/build-info.json"; then
    printf 'AgentBerth:build='
    head -c 1024 "$HOME/.local/opt/agentberth-server/build-info.json"
    printf '\n'
  fi
fi
if test -f "$data/daemon.lock"; then
  pid=$(cat "$data/daemon.lock")
  case "$pid" in ''|*[!0-9]*) exit 22 ;; esac
  if test "$pid" -gt 1 && test -d "/proc/$pid"; then
    printf 'AgentBerth:live=%s\n' "$pid"
    if test -f "$data/runtime.json"; then
      printf 'AgentBerth:runtime='
      head -c 4096 "$data/runtime.json"
      printf '\n'
    fi
  fi
fi
`;

const startupScript=String.raw`
set -eu
umask 077
data="$HOME/.local/share/agentberth-server"
entry="$HOME/.local/opt/agentberth-server/bin/agentberth-server"
test -x "$entry" || exit 23
mkdir -p "$data"
if test -f "$data/daemon.lock"; then
  pid=$(cat "$data/daemon.lock")
  case "$pid" in ''|*[!0-9]*) exit 22 ;; esac
  if test "$pid" -gt 1 && test -d "/proc/$pid"; then exit 0; fi
fi
mode=
if "$entry" --help | grep -q -- --ssh-only; then mode=--ssh-only; fi
# A user manager without lingering can stop its services at SSH logout.
if test "$(loginctl show-user "$(id -u)" -p Linger --value 2>/dev/null || true)" = yes &&
  systemctl --user show-environment >/dev/null 2>&1; then
  if systemctl --user start agentberth-server.service >/dev/null 2>&1; then exit 0; fi
  if test "$mode" = --ssh-only; then
    units="$HOME/.config/systemd/user"
    mkdir -p "$units"
    if test ! -e "$units/agentberth-workspace.service"; then
      cat > "$units/agentberth-workspace.service" <<'UNIT'
[Unit]
Description=AgentBerth SSH workspace

[Service]
ExecStart=%h/.local/opt/agentberth-server/bin/agentberth-server --data-dir %h/.local/share/agentberth-server --ssh-only
Restart=on-failure
TimeoutStopSec=90

[Install]
WantedBy=default.target
UNIT
    fi
    if systemctl --user daemon-reload && systemctl --user enable --now agentberth-workspace.service; then exit 0; fi
  fi
fi
nohup "$entry" --data-dir "$data" $mode </dev/null >>"$data/service.log" 2>&1 &
`;

class SshExecutionError extends Error {
  constructor(readonly exitCode:number|undefined){super('服务器命令失败（'+String(exitCode??'无退出码')+'）');}
}
async function readKey(file:string){
  const handle=await open(file,constants.O_RDONLY|constants.O_NONBLOCK);
  try{
    const info=await handle.stat();
    if(!info.isFile()||info.size>128*1024)throw new Error('请选择有效的 SSH 私钥文件');
    return await handle.readFile();
  }finally{await handle.close();}
}

async function openSsh(endpoint:WorkspaceSshEndpoint,verify:VerifyWorkspaceHost,interactive:boolean){
  const {ssh,password,passphrase}=endpoint;
  const privateKey=ssh.authentication==='key'?await readKey(ssh.keyPath!).catch(error=>{
    throw new Error('无法读取 SSH 私钥，请重新选择文件',{cause:error});
  }):undefined;
  const client=new Client();
  return new Promise<Client>((resolve,reject)=>{
    let settled=false;
    let verificationError:unknown;
    const fail=(error:unknown)=>{
      if(settled)return;
      settled=true;client.destroy();reject(error);
    };
    client.on('error',error=>{
      const detail=(error as Error&{level?:string;code?:string});
      const message=detail.level==='client-authentication'?'SSH 登录失败，请核对账号、密码或密钥':
        detail.code==='ECONNREFUSED'?'服务器拒绝 SSH 连接，请检查端口':
        detail.code==='ENOTFOUND'||detail.code==='EAI_AGAIN'?'无法解析 SSH 主机名':
        detail.level==='client-timeout'||detail.code==='ETIMEDOUT'?'SSH 连接超时，请检查地址、端口和网络':
        detail.message;
      fail(verificationError??new Error(message));
    });
    client.on('close',()=>fail(verificationError??new Error('SSH 连接已断开')));
    client.once('ready',()=>{if(!settled){settled=true;resolve(client);}});
    client.on('keyboard-interactive',(_name,_instructions,_language,prompts,finish)=>{
      finish(password&&prompts.length===1&&!prompts[0].echo&&/password|密码/i.test(prompts[0].prompt)?[password]:[]);
    });
    const hostVerifier:ConnectConfig['hostVerifier']=(key:Buffer,answer:(accepted:boolean)=>void)=>{
      const fingerprint='SHA256:'+createHash('sha256').update(key).digest('base64').replace(/=+$/,'');
      void verify(endpoint,fingerprint,interactive).then(accepted=>{
        if(!accepted)verificationError=new Error('SSH 主机指纹未通过确认');
        answer(!settled&&accepted);
      },error=>{verificationError=error;answer(false);});
    };
    try{client.connect({host:ssh.host,port:ssh.port,username:ssh.username,password,privateKey,passphrase,
      readyTimeout:90_000,keepaliveInterval:10_000,keepaliveCountMax:3,tryKeyboard:ssh.authentication==='password',hostVerifier});}
    catch(error){fail(error);}
  });
}

function run(client:Client,script:string,timeout=10_000):Promise<string>{
  return new Promise((resolve,reject)=>{
    let channel:ClientChannel|undefined;
    let complete=false,output='';
    const finish=(error?:Error)=>{
      if(complete)return;
      complete=true;clearTimeout(timer);
      if(error){channel?.destroy();reject(error);}else resolve(output);
    };
    const timer=setTimeout(()=>finish(new Error('等待服务器响应超时')),timeout);
    client.exec('sh -s',(error,stream)=>{
      if(complete){stream?.destroy();return;}
      if(error){finish(new Error('无法运行服务器部署命令，请检查 SSH Shell 权限'));return;}
      channel=stream;
      stream.on('data',(chunk:Buffer)=>{
        output+=chunk.toString();
        if(output.length>16*1024)finish(new Error('服务器返回了过长的探测结果'));
      });
      stream.stderr.resume();
      stream.on('error',()=>finish(new Error('服务器命令通道已断开')));
      stream.on('close',(code?:number)=>finish(code===0?undefined:new SshExecutionError(code)));
      stream.end(script+'\n');
    });
  });
}

export async function inspectWorkspace(client:Client):Promise<Inspection>{
  let output:string;
  try{output=await run(client,inspectScript);}
  catch(error){
    if(error instanceof SshExecutionError&&error.exitCode===20)throw new Error('服务器需要 Linux x64 或 ARM64');
    if(error instanceof SshExecutionError&&error.exitCode===22)throw new Error('服务器后台正在启动或锁文件异常，请稍后探测');
    throw error;
  }
  const fields=new Map(output.split('\n').filter(line=>line.startsWith(prefix)).map(line=>{
    const field=line.slice(prefix.length),equals=field.indexOf('=');
    return [field.slice(0,equals),field.slice(equals+1)];
  }));
  const home=fields.get('home'),arch=fields.get('arch'),hostname=fields.get('hostname')??'Linux';
  if(!home?.startsWith('/')||/[\x00-\x1f\x7f]/.test(home)||home.length>4096||(arch!=='x64'&&arch!=='arm64'))
    throw new Error('服务器返回的用户目录或架构无效');
  const raw=fields.get('runtime');
  const pid=fields.get('live');
  let runtime:Inspection['runtime'];
  if(raw){
    try{
      const descriptor=runtimeSchema.parse(JSON.parse(raw));
      if(String(descriptor.pid)===pid)runtime=descriptor;
    }catch{throw new Error('服务器后台配置不兼容，请检查当前服务版本');}
  }
  let build:WorkspaceBuild|undefined;
  try{build=buildSchema.parse(JSON.parse(fields.get('build')??''));}catch{/* A legacy package has no build identity. */}
  return {arch,home,build,hostname:hostname.slice(0,253),installed:fields.get('installed')==='yes',live:!!pid,runtime};
}

function forward(client:Client,port:number):Promise<ClientChannel>{
  return new Promise((resolve,reject)=>{
    let expired=false;
    const timer=setTimeout(()=>{expired=true;reject(new Error('SSH 隧道连接超时'));},8000);
    client.forwardOut('127.0.0.1',0,'127.0.0.1',port,(error,channel)=>{
      clearTimeout(timer);
      if(expired){channel?.destroy();return;}
      if(error)reject(new Error('无法建立 SSH 隧道，请检查服务器的 TCP 转发权限'));
      else resolve(channel);
    });
  });
}
async function connectRuntime(client:Client,inspection:Inspection,emit:(event:ServerEvent)=>void,validate=true){
  if(!inspection.runtime)throw new Error('服务器后台尚未就绪');
  const {port,token}=inspection.runtime,channel=await forward(client,port);
  channel.on('error',()=>{channel.destroy();});
  try{return await DaemonConnection.openWorkspace({address:'ws://127.0.0.1:'+port,token},emit,channel,validate);}
  catch(error){channel.destroy();throw error;}
}
function sftp(client:Client):Promise<SFTPWrapper>{
  return new Promise((resolve,reject)=>{
    let expired=false;
    const timeout=setTimeout(()=>{expired=true;reject(new Error('建立 SFTP 上传通道超时'));},12_000);
    client.sftp((error,handle)=>{
      clearTimeout(timeout);
      if(expired){handle?.end();return;}
      if(error)reject(new Error('服务器未开放 SFTP 上传'));
      else resolve(handle);
    });
  });
}
async function getPayload(directory:string,version:string,arch:Architecture){
  if(!/^\d+\.\d+\.\d+$/.test(version))throw new Error('当前桌面版本没有匹配的部署包');
  const name='AgentBerth-Server-'+version+'-linux-'+arch+'.tar.gz',file=path.join(directory,name);
  let contents:string;
  try{
    const info=await stat(file);
    if(!info.isFile()||info.size<1||info.size>256*1024*1024)throw new Error();
    const checksum=await stat(file+'.sha256');
    if(!checksum.isFile()||checksum.size>1024)throw new Error();
    contents=await readFile(file+'.sha256','utf8');
  }catch{throw new Error('此桌面包缺少 Linux '+arch+' 部署文件，请安装完整测试包');}
  const hash=contents.trim().split(/\s+/);
  const digest=createHash('sha256');
  for await(const chunk of createReadStream(file))digest.update(chunk);
  if(hash.length!==2||hash[1]!==name||hash[0]!==digest.digest('hex'))throw new Error('桌面内置服务器包校验失败');
  return {file,hash:hash[0]};
}

async function stageDeployment(client:Client,inspection:Inspection,id:string,storage:string,version:string,
    progress:(value:WorkspaceProvisionProgress)=>void,signal:AbortSignal){
  const {file,hash}=await getPayload(storage,version,inspection.arch);
  signal.throwIfAborted();
  const name='.agentberth-stage-'+id;
  const remote=inspection.home+'/.local/opt/'+name+'/bundle.tar.gz';
  const lease=await remoteStage(client,'.local/opt',name);
  const stage='stage="$HOME/.local/opt/'+name+'"\n';
  try{
    await uploadFile(client,file,remote,240_000,undefined,signal,(transferred,total)=>{
      progress({phase:'upload',transferred,total,cancellable:true});
    });
    signal.throwIfAborted();
    progress({phase:'install'});
    await run(client,'set -eu\numask 077\n'+stage+
      'cd "$stage"\nprintf "%s  %s\\n" '+hash+' bundle.tar.gz | sha256sum -c -\n'+
      'tar -xzf bundle.tar.gz\ntest -x agentberth-server/bin/agentberth-server',60_000);
    return {lease,stage};
  }catch(error){
    await releasePluginStage(lease);
    throw error;
  }
}

const installDeployment=String.raw`
base="$HOME/.local/opt/agentberth-server"
if test "$upgrade" = yes; then
  test ! -e "$HOME/.local/share/agentberth-server/daemon.lock"
  test ! -e "$backup"
  mv -T -- "$base" "$backup"
  if ! mv -T -- "$stage/agentberth-server" "$base"; then
    mv -T -- "$backup" "$base"
    exit 1
  fi
else
  mv -T -n -- "$stage/agentberth-server" "$base"
fi
test -x "$base/bin/agentberth-server"
`;

async function uploadFile(client:Client,file:string,target:string,timeout:number,fileSize?:number,signal?:AbortSignal,onProgress?:(transferred:number,total:number)=>void){
  const channel=await sftp(client);
  try{
    signal?.throwIfAborted();
    await new Promise<void>((resolve,reject)=>{
      let settled=false;
      const finish=(error?:Error)=>{
        if(settled)return;
        settled=true;
        clearTimeout(timer);
        signal?.removeEventListener('abort',aborted);
        channel.removeListener('close',closed);
        if(error)reject(error);else resolve();
      };
      const closed=()=>finish(new Error('SFTP 上传通道已断开'));
      const aborted=()=>finish(new Error('上传已取消'));
      const timer=setTimeout(()=>finish(new Error('上传超时，请检查 SSH 网络后重试')),timeout);
      signal?.addEventListener('abort',aborted,{once:true});
      channel.once('close',closed);
      let last=0;
      channel.fastPut(file,target,{concurrency:32,mode:0o600,fileSize,step:(transferred,_size,total)=>{
        if(!settled&&!signal?.aborted&&onProgress&&(transferred===total||Date.now()-last>=150)){last=Date.now();onProgress(transferred,total);}
      }},error=>
        finish(error?new Error('上传失败，请检查 SFTP 权限和服务器磁盘空间',{cause:error}):undefined));
    });
  }finally{channel.end();}
}

// Keep the private upload directory tied to the SSH session. EOF or hangup
// removes it even when the user switches workspaces before the upload completes.
function remoteStage(client:Client,directory:'.local/opt'|'.local/share/agentberth-server',name:string,failure='无法创建服务器临时上传目录'):Promise<ClientChannel>{
  return new Promise((resolve,reject)=>{
    let channel:ClientChannel|undefined,settled=false,output='';
    const fail=()=>{
      if(settled)return;
      settled=true;clearTimeout(timer);
      channel?.end();
      reject(new Error(failure));
    };
    const timer=setTimeout(fail,10000);
    client.exec('sh -s',(error,stream)=>{
      if(settled){stream?.end();return;}
      if(error){fail();return;}
      channel=stream;
      stream.stderr.resume();
      stream.on('error',fail);
      stream.on('close',fail);
      stream.on('data',(chunk:Buffer)=>{
        if(settled)return;
        output+=chunk.toString();
        if(output.includes('AgentBerth:plugin-ready\n')){
          settled=true;clearTimeout(timer);resolve(stream);
        }else if(output.length>4096)fail();
      });
      stream.write(`set -eu
umask 077
parent="$HOME/${directory}"
stage="$parent/${name}"
{
  mkdir -p "$parent"
  mkdir "$stage"
  trap 'rm -rf -- "$stage"' EXIT
  trap 'exit 1' HUP INT TERM
  printf 'AgentBerth:plugin-ready\\n'
  IFS= read -r unused || :
}
`);
    });
  });
}

async function releasePluginStage(channel:ClientChannel){
  if(channel.destroyed)return;
  await new Promise<void>(resolve=>{
    const finished=()=>{clearTimeout(timer);channel.removeListener('close',finished);resolve();};
    const timer=setTimeout(()=>{channel.destroy();finished();},5000);
    channel.once('close',finished);
    channel.end();
  });
}

export class WorkspaceProvision {
  private probe?:{id:string;client:Client;endpoint:WorkspaceSshEndpoint;timer:NodeJS.Timeout};
  private busy=false;
  private upload?:AbortController;
  cancelUpload(){this.upload?.abort(new Error('已取消上传'));}
  private sshConnections=new WeakMap<DaemonConnection,{client:Client;home:string;uploading?:boolean}>();
  constructor(private verify:VerifyWorkspaceHost,private assets:string,private version:string,private build?:WorkspaceBuild){}

  async inspect(endpoint:WorkspaceSshEndpoint):Promise<WorkspaceSshProbe>{
    if(this.busy)throw new Error('正在探测或部署服务器');
    this.discard();
    this.busy=true;
    let client:Client|undefined;
    try{
      client=await openSsh(endpoint,this.verify,true);
      const inspection=await this.readStartup(client);
      let build=inspection.build,activity:WorkspaceActivity|undefined,maintenance=false,compatible=true;
      if(inspection.live){
        const check=await connectRuntime(client,inspection,()=>{},false);
        try{
          const state=await check.rpc<State>('state');
          if(!state.server)throw new Error('目标进程不是 AgentBerth 服务端');
          build=state.server.build;
          compatible=state.server.version===WORKSPACE_SERVER_VERSION&&state.apiVersion===API_VERSION;
          if(state.server.maintenance){
            activity=await check.rpc<WorkspaceActivity>('workspaceMaintenance',{action:'status'});
            maintenance=true;
          }else activity={
            terminals:state.sessions.filter(session=>['running','starting','stopping'].includes(session.latestRun?.status??'')).length,
            acp:state.agentActivities?.filter(item=>item.kind==='acp'&&['working','waiting'].includes(item.status)).length??0,
            jobs:state.agentActivities?.filter(item=>item.kind==='superagent'&&['working','waiting'].includes(item.status)).length??0,
          };
        }finally{check.close(true);}
      }
      const operatingBuild=this.build?.build;
      const offer=inspection.installed&&((operatingBuild&&operatingBuild!=='development'&&build?.build!==operatingBuild)||!compatible);
      const update=offer?(inspection.live&&!maintenance?'stop-legacy':'available'):undefined;
      const id=randomUUID(),timer=setTimeout(()=>this.discard(id),5*60_000);
      timer.unref();
      this.probe={id,client,endpoint,timer};
      client=undefined;
      return {id,arch:inspection.arch,hostname:inspection.hostname,build,activity,update,compatible,status:inspection.live?'running':inspection.installed?'installed':'missing'};
    }finally{client?.end();this.busy=false;}
  }
  discard(id?:string){
    const probe=this.probe;
    if(!probe||(id&&id!==probe.id))return;
    this.probe=undefined;clearTimeout(probe.timer);probe.client.end();
  }

  async activate(id:string,emit:(event:ServerEvent)=>void,progress:(value:WorkspaceProvisionProgress)=>void,upgrade=false){
    const probe=this.probe;
    if(this.busy||!probe||probe.id!==id)throw new Error('请重新探测服务器');
    this.busy=true;clearTimeout(probe.timer);
    const {client,endpoint}=probe;
    let staged:Awaited<ReturnType<typeof stageDeployment>>|undefined;
    let previous:string|undefined;
    let deployment:ClientChannel|undefined;
    try{
      let inspection=await this.readStartup(client);
      if(upgrade||!inspection.live){
        deployment=await remoteStage(client,'.local/opt','.agentberth-deployment-lock','另一个客户端正在部署或启动服务器，请稍后重试');
        inspection=await this.readStartup(client);
      }
      if(upgrade&&!inspection.installed)throw new Error('原安装目录已移除，请重新探测');
      if(upgrade&&inspection.live){
        const current=await connectRuntime(client,inspection,()=>{},false);
        try{
          const state=await current.rpc<State>('state');
          if(!state.server?.maintenance)throw new Error('当前服务不支持空闲停机，请先停止旧后台再更新');
          const counts=await current.rpc<WorkspaceActivity>('workspaceMaintenance',{action:'status'});
          if(Object.values(counts).some(count=>count>0))throw new Error('服务端有运行中的终端、ACP 会话或后台任务，请空闲后重试');
        }finally{current.close(true);}
      }
      if(upgrade||!inspection.installed&&!inspection.live){
        const cancel=new AbortController();this.upload=cancel;
        progress({phase:'upload',cancellable:true});
        try{staged=await stageDeployment(client,inspection,randomUUID(),this.assets,this.version,progress,cancel.signal);}
        finally{this.upload=undefined;}
        inspection=await this.readStartup(client);
        if(upgrade&&inspection.live){
          const current=await connectRuntime(client,inspection,()=>{},false);
          try{
            const state=await current.rpc<State>('state');
            if(!state.server?.maintenance)throw new Error('当前服务不支持空闲停机，请先停止旧后台再更新');
            await current.rpc('workspaceMaintenance',{action:'stop'});
          }finally{current.close(true);}
          await run(client,String.raw`
lock="$HOME/.local/share/agentberth-server/daemon.lock"
for step in $(seq 1 120); do
  test -e "$lock" || exit 0
  sleep 0.25
done
exit 24
`,35_000);
        }
        const backupName='.agentberth-previous-'+randomUUID();
        const backup='backup="$HOME/.local/opt/'+backupName+'"\n';
        await run(client,'set -eu\n'+staged.stage+backup+'upgrade='+(upgrade?'yes':'no')+'\n'+installDeployment,15_000);
        if(upgrade)previous=backup;
        inspection=await this.readStartup(client);
      }
      if(!inspection.live){
        progress({phase:'start'});
        await run(client,startupScript,40000);
        const deadline=Date.now()+25000;
        do{
          inspection=await inspectWorkspace(client);
          if(inspection.runtime)break;
          await new Promise(resolve=>setTimeout(resolve,250));
        }while(Date.now()<deadline);
        if(!inspection.runtime)throw new Error('服务器启动未完成，请查看 systemd 用户服务日志或 ~/.local/share/agentberth-server/service.log');
      }
      progress({phase:'connect'});
      const connection=await connectRuntime(client,inspection,emit);
      if(previous)await run(client,previous+'rm -rf -- "$backup"').catch(()=>{});
      this.probe=undefined;
      this.trackConnection(connection,client,inspection.home);
      return {endpoint,connection};
    }catch(error){
      if(previous){
        // A live process may already have accepted work. Leave its binaries
        // and the previous installation in place in that case.
        const restored=await run(client,'set -eu\n'+previous+String.raw`
lock="$HOME/.local/share/agentberth-server/daemon.lock"
test ! -e "$lock"
base="$HOME/.local/opt/agentberth-server"
mv -T -- "$base" "$backup.failed"
mv -T -- "$backup" "$base"
`).then(()=>true,()=>false);
        if(restored)await run(client,startupScript,40_000).catch(()=>{});
        throw new Error(String(error)+(restored?' · 已恢复原安装':' · 原安装已保留在服务器的 .agentberth-previous 目录'));
      }
      throw error;
    }finally{
      if(staged)await releasePluginStage(staged.lease);
      if(deployment)await releasePluginStage(deployment);
      if(this.probe===probe){probe.timer=setTimeout(()=>this.discard(id),5*60_000);probe.timer.unref();}
      this.busy=false;
    }
  }

  async reconnect(endpoint:WorkspaceSshEndpoint,emit:(event:ServerEvent)=>void){
    const client=await openSsh(endpoint,this.verify,false);
    try{
      const inspection=await this.readStartup(client);
      if(!inspection.live)throw new Error('服务器服务已停止，请重新探测并启动');
      const connection=await connectRuntime(client,inspection,emit);
      this.trackConnection(connection,client,inspection.home);
      return connection;
    }catch(error){client.end();throw error;}
  }
  private trackConnection(connection:DaemonConnection,client:Client,home:string){
    this.sshConnections.set(connection,{client,home});
    connection.onClose(()=>{this.sshConnections.delete(connection);client.end();});
  }
  async installExtension(connection:DaemonConnection,file:string){
    const transport=this.sshConnections.get(connection);
    if(!transport||!connection.connected)throw new Error('SSH 工作区连接已断开');
    if(transport.uploading)throw new Error('正在上传插件，请稍后重试');
    transport.uploading=true;
    const cancel=new AbortController();
    const unsubscribe=connection.onClose(()=>cancel.abort(new Error('工作区连接已断开，插件上传已取消')));
    let stage:ClientChannel|undefined;
    try{
      const size=await workspaceExtensionSize(file),name='.plugin-stage-'+randomUUID();
      stage=await remoteStage(transport.client,'.local/share/agentberth-server',name);
      const target=transport.home+'/.local/share/agentberth-server/'+name+'/extension.zip';
      await uploadFile(transport.client,file,target,8*60_000,size,cancel.signal);
      return await connection.rpc<ExtensionSnapshot>('extensions',{request:{action:'install',path:target}});
    }finally{
      unsubscribe();
      if(stage)await releasePluginStage(stage);
      transport.uploading=false;
    }
  }
  private async readStartup(client:Client){
    let inspection=await inspectWorkspace(client);
    for(let attempt=0;inspection.live&&!inspection.runtime&&attempt<10;attempt++){
      await new Promise(resolve=>setTimeout(resolve,250));
      inspection=await inspectWorkspace(client);
    }
    return inspection;
  }
}
