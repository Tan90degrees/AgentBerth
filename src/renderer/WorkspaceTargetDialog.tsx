import { useEffect, useRef, useState } from 'react';
import { Dialog } from './Dialog';
import type { WorkspaceBuild, WorkspaceProvisionPhase, WorkspaceProvisionProgress, WorkspaceSavedTarget, WorkspaceSshProbe, WorkspaceSshSettings, WorkspaceTarget } from '../shared/workspace-server';

const progressLabels:Record<WorkspaceProvisionPhase,string> = {
  upload:'正在上传服务器包…', install:'正在校验并安装…', start:'正在启动服务…', connect:'正在连接工作区…',
};
const probeLabels = {
  running:{status:'已部署，服务运行中', action:'进入工作区'},
  installed:{status:'已安装，服务未运行', action:'启动并进入'},
  missing:{status:'未部署', action:'部署并进入'},
};
const emptySsh:WorkspaceSshSettings={host:'',port:22,username:'',authentication:'password'};
const buildLabel=(build?:WorkspaceBuild)=>build?build.release+' · '+build.build.slice(0,8):'未提供';
const formatError=(error:unknown)=>String(error).replace(/^Error invoking remote method '[^']+': Error: /,'');

export function WorkspaceTargetDialog({ current, onClose, opener }: {current?:string;onClose:()=>void;opener:HTMLElement|null}){
  const [profile,setProfile]=useState<WorkspaceTarget|null>(null);
  const [mode,setMode]=useState<'ssh'|'direct'>(current?.startsWith('wss:')||current?.startsWith('ws:')?'direct':'ssh');
  const [selected,setSelected]=useState('');
  const [name,setName]=useState('');
  const [progress,setProgress]=useState<WorkspaceProvisionProgress>();
  const [confirmUpgrade,setConfirmUpgrade]=useState(false);
  const [directProbe,setDirectProbe]=useState<WorkspaceTarget>();
  const [address,setAddress]=useState('');
  const [token,setToken]=useState('');
  const [ca,setCa]=useState<string>();
  const [remember,setRemember]=useState(false);
  const [ssh,setSsh]=useState<WorkspaceSshSettings>(emptySsh);
  const [port,setPort]=useState('22');
  const [password,setPassword]=useState('');
  const [passphrase,setPassphrase]=useState('');
  const [rememberSsh,setRememberSsh]=useState(false);
  const [probe,setProbe]=useState<WorkspaceSshProbe>();
  const probeId=useRef<string>(undefined);
  const addressInput=useRef<HTMLInputElement>(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState('');
  useEffect(()=>{
    let active=true;
    void window.berth.workspaceTarget({action:'state'}).then(value=>{
      if(!active||!value||typeof value==='string')return;
      setProfile(value);
      const previous=value.profiles.find(item=>item.address===(value.address??value.recentAddress));
      if(previous)useProfile(previous);
    }).catch(error=>{if(active)setError(formatError(error));});
    const unsubscribe=window.berth.onWorkspaceProvision(value=>{setProgress(value);setBusy(progressLabels[value.phase]);});
    return()=>{
      active=false;unsubscribe();
      if(probeId.current)void window.berth.workspaceSsh({action:'discard',id:probeId.current}).catch(()=>{});
    };
  },[]);
  useEffect(()=>{if(profile)addressInput.current?.focus();},[profile,mode]);
  const discardProbe=()=>{
    if(probeId.current)void window.berth.workspaceSsh({action:'discard',id:probeId.current}).catch(()=>{});
    probeId.current=undefined;
    setProbe(undefined);setDirectProbe(undefined);setError('');setConfirmUpgrade(false);
  };
  function useProfile(entry?:WorkspaceSavedTarget){
    discardProbe();
    setSelected(entry?.address??'');setName(entry?.name??'');
    setMode(entry&&!entry.ssh?'direct':'ssh');
    setSsh(entry?.ssh??emptySsh);setPort(String(entry?.ssh?.port??22));
    setAddress(entry&&!entry.ssh?entry.address:'');
    setPassword('');setPassphrase('');setToken('');setCa(undefined);
    setRemember(!!entry?.savedToken);setRememberSsh(!!entry?.savedSsh);
  }
  const updateSsh=(values:Partial<WorkspaceSshSettings>)=>{
    discardProbe();setSsh(previous=>({...previous,...values}));
  };
  const run=async(request:Parameters<typeof window.berth.workspaceTarget>[0])=>{
    setBusy('正在切换工作区…');setError('');
    try{await window.berth.workspaceTarget(request);if(request.action==='local'&&!current)onClose();}
    catch(error){setError(formatError(error));setBusy('');}
  };
  const activate=async(id:string,upgrade=false)=>{
    setBusy('正在连接工作区…');setError('');setProgress(undefined);setConfirmUpgrade(false);
    try{await window.berth.workspaceSsh({action:'activate',id,remember:rememberSsh,name,upgrade});}
    catch(error){
      const message=formatError(error);
      if(message.includes('请重新探测服务器'))discardProbe();
      setError(message);
    }finally{setBusy('');setProgress(undefined);}
  };
  const runSsh=async(quick=false)=>{
    discardProbe();setBusy('正在探测服务器…');
    let result:WorkspaceSshProbe|undefined;
    try{
      const value=await window.berth.workspaceSsh({action:'probe',settings:{...ssh,port:Number(port)},
        ...(ssh.authentication==='password'?{password}:{passphrase})});
      if(value&&'status' in value){probeId.current=value.id;setProbe(value);result=value;}
    }catch(error){setError(formatError(error));}
    finally{setBusy('');}
    if(quick&&result?.status==='running'&&result.compatible!==false)await activate(result.id);
  };
  const entry=profile?.profiles.find(item=>item.address===selected);
  const previous=entry?.ssh;
  const sameSsh=previous?.host===ssh.host.trim().toLowerCase().replace(/^\[([^\]]+)\]$/,'$1')&&previous.port===Number(port)&&previous.username===ssh.username.trim()&&
    previous.authentication===ssh.authentication&&previous.keyPath===ssh.keyPath;
  const savedSsh=(entry?.savedSsh||entry?.address===current)&&sameSsh;
  const savedToken=(entry?.savedToken||entry?.address===current)&&address===entry?.address;
  const hasCertificate=ca===undefined?entry?.hasCertificate&&address===entry.address:!!ca;
  const viewingCurrent=!!current&&selected===current&&(mode==='ssh'?sameSsh:address===current);
  const serverBuild=probe?probe.build:directProbe?directProbe.server?.build:viewingCurrent?profile?.server?.build:undefined;
  const activity=probe?.activity;
  const upgradeBlocked=!!activity&&Object.values(activity).some(count=>count>0);
  const direct=()=>run({action:'connect',address,token,ca,remember,name});
  const checkDirect=async()=>{
    setBusy('正在检查服务端版本…');setError('');setDirectProbe(undefined);
    try{
      const value=await window.berth.workspaceTarget({action:'check',address,token,ca});
      if(value&&typeof value!=='string')setDirectProbe(value);
    }catch(error){setError(formatError(error));}
    finally{setBusy('');}
  };
  const cancelUpload=async()=>{
    setProgress(value=>value&&{...value,cancellable:false});
    try{await window.berth.workspaceSsh({action:'cancel'});}catch(error){setError(formatError(error));}
  };
  const sshValid=!!ssh.host.trim()&&!!ssh.username.trim()&&Number.isInteger(Number(port))&&Number(port)>=1&&Number(port)<=65535&&
    (ssh.authentication==='password'?!!password||savedSsh:!!ssh.keyPath);
  return <Dialog title="工作区连接" onClose={onClose} returnFocus={opener} busy={!!busy} error={error} busyAction={progress?.phase==='upload'&&<div className="workspace-transfer">
      <progress max={progress.total} value={progress.total?(progress.transferred??0):undefined} aria-label="服务器包上传进度"/>
      {progress.total&&<span>{Math.floor((progress.transferred??0)*100/progress.total)}%</span>}
      <button type="button" className="subtle" disabled={!progress.cancellable} onClick={()=>void cancelUpload()}>取消上传</button>
    </div>}>
    <div className="workspace-saved-targets">
      <label>已保存的工作区<select value={selected} onChange={event=>useProfile(profile?.profiles.find(item=>item.address===event.target.value))}>
        <option value="">新连接</option>
        {[...(profile?.profiles??[])].reverse().map(item=><option key={item.address} value={item.address}>{item.name?item.name+' · ':''}{item.address===current?'当前 · ':''}{item.ssh?item.ssh.username+'@'+item.ssh.host+':'+item.ssh.port:item.address}</option>)}
      </select></label>
      {entry&&((entry.savedSsh&&sameSsh)||(savedToken&&mode==='direct'))&&entry.address!==current&&<button type="button" className="subtle" onClick={()=>void (mode==='ssh'?runSsh(true):direct())}>连接所选工作区</button>}
    </div>
    <div className="workspace-connection-modes" role="group" aria-label="连接方式">
      <button type="button" aria-pressed={mode==='ssh'} disabled={!!busy} onClick={()=>{discardProbe();setMode('ssh');}}>SSH</button>
      <button type="button" aria-pressed={mode==='direct'} disabled={!!busy} onClick={()=>{discardProbe();setMode('direct');}}>地址与令牌</button>
    </div>
    <form onSubmit={event=>{event.preventDefault();if(mode==='ssh'){if(probe){if(probe.compatible!==false)void activate(probe.id);}else void runSsh();}else if(directProbe?.compatible!==false)void direct();}}>
      <label>连接名称<input value={name} maxLength={80} placeholder="可选" onChange={event=>setName(event.target.value)}/></label>
      {mode==='ssh'?<>
        <div className="workspace-ssh-address">
          <label>服务器 IP 或主机名<input ref={addressInput} autoFocus required value={ssh.host} disabled={!!busy||!profile} maxLength={253} placeholder="192.0.2.10" onChange={event=>updateSsh({host:event.target.value})}/></label>
          <label>SSH 端口<input type="number" required min={1} max={65535} value={port} disabled={!!busy} onChange={event=>{discardProbe();setPort(event.target.value);}}/></label>
        </div>
        <label>SSH 用户名<input required value={ssh.username} disabled={!!busy} maxLength={128} autoComplete="username" onChange={event=>updateSsh({username:event.target.value})}/></label>
        <label>身份验证<select value={ssh.authentication} disabled={!!busy} onChange={event=>{
          setPassword('');setPassphrase('');
          updateSsh({authentication:event.target.value==='key'?'key':'password',keyPath:undefined});
        }}><option value="password">密码</option><option value="key">SSH 私钥</option></select></label>
        {ssh.authentication==='password'?
          <label>SSH 密码<input type="password" required={!savedSsh} value={password} disabled={!!busy} maxLength={4096} autoComplete="current-password"
            placeholder={savedSsh?'使用已保存的密码':undefined} onChange={event=>{discardProbe();setPassword(event.target.value);}}/></label>:
          <>
            <div className="workspace-key-file">
              <label>本机私钥文件<input readOnly value={ssh.keyPath??''} disabled={!!busy}/></label>
              <button type="button" className="subtle" disabled={!!busy} onClick={async()=>{
                try{const file=await window.berth.chooseWorkspaceSshKey();if(file)updateSsh({keyPath:file});}catch(error){setError(formatError(error));}
              }}>选择私钥</button>
            </div>
            <label>私钥口令（可选）<input type="password" value={passphrase} disabled={!!busy} maxLength={4096} autoComplete="off" onChange={event=>{discardProbe();setPassphrase(event.target.value);}}/></label>
          </>}
        <label className="checkbox"><input type="checkbox" checked={rememberSsh} disabled={!!busy} onChange={event=>setRememberSsh(event.target.checked)}/>保存 SSH 凭据，下次打开自动连接</label>
        {probe&&<div className="workspace-ssh-probe">
          <output aria-live="polite"><strong>{probeLabels[probe.status].status}</strong> · {probe.hostname} · {probe.arch==='x64'?'Linux x64':'Linux ARM64'}</output>
          {probe.compatible===false&&<small>服务端协议版本与桌面端不兼容</small>}
          {activity&&<small>终端 {activity.terminals} · ACP {activity.acp} · 后台任务 {activity.jobs}</small>}
          {probe.update==='stop-legacy'&&<small>请先在服务器上停止旧版服务，再重新探测并更新。</small>}
          {confirmUpgrade&&<small>更新会暂时断开此服务器。服务端会在停机前再次检查运行中的任务。</small>}
          <div className="workspace-target-actions">
            <button type="button" className="subtle" onClick={()=>void runSsh()}>重新探测</button>
            {probe.update==='available'&&<button type="button" className={confirmUpgrade?'danger':'subtle'} disabled={upgradeBlocked} onClick={()=>confirmUpgrade?void activate(probe.id,true):setConfirmUpgrade(true)}>{confirmUpgrade?'确认更新并连接':'更新服务端'}</button>}
            {confirmUpgrade&&<button type="button" className="text-button" onClick={()=>setConfirmUpgrade(false)}>取消更新</button>}
          </div>
        </div>}
      </>:<>
        <label>服务器地址<input ref={addressInput} autoFocus type="text" required value={address} disabled={!!busy||!profile} maxLength={2048} placeholder="wss://server.example.com:7467" onChange={event=>{setAddress(event.target.value);setCa(undefined);setDirectProbe(undefined);}}/></label>
        <label>服务器令牌<input type="password" autoComplete="off" value={token} disabled={!!busy} maxLength={128} placeholder={savedToken?'使用已保存的令牌':undefined} onChange={event=>{setToken(event.target.value);setDirectProbe(undefined);}}/></label>
        <label className="checkbox"><input type="checkbox" checked={remember} disabled={!!busy} onChange={event=>setRemember(event.target.checked)}/>保存令牌，下次打开自动连接</label>
        <div className="workspace-certificate">
          <button type="button" className="subtle" disabled={!!busy||!profile} onClick={async()=>{
            try{const data=await window.berth.workspaceTarget({action:'certificate'});if(typeof data==='string'){setCa(data);setDirectProbe(undefined);}}catch(error){setError(formatError(error));}
          }}>{hasCertificate?'更换 CA 证书':'选择 CA 证书'}</button>
          <button type="button" className="subtle" disabled={!address.trim()} onClick={()=>void checkDirect()}>检查服务端版本</button>
          {hasCertificate&&<button type="button" className="text-button" disabled={!!busy} onClick={()=>{setCa('');setDirectProbe(undefined);}}>移除 CA 证书</button>}
        </div>
      </>}
      {(probe||viewingCurrent||directProbe)&&<dl className="workspace-builds">
        <dt>桌面端</dt><dd>{buildLabel(profile?.desktopBuild)}</dd>
        <dt>服务端</dt><dd>{buildLabel(serverBuild)}</dd>
        {mode==='direct'&&(directProbe||viewingCurrent)&&profile?.desktopBuild&&serverBuild?.build!==profile.desktopBuild.build&&<><dt>版本</dt><dd>{directProbe?.compatible===false?'协议不兼容 · ':''}请通过原部署方式更新服务端。</dd></>}
      </dl>}
      <footer className="workspace-target-actions">
        {current&&<button type="button" className="subtle" disabled={!!busy} onClick={()=>void run({action:'local'})}>返回本机</button>}
        {entry&&entry.address!==current&&<button type="button" className="text-button" onClick={async()=>{
          try{const value=await window.berth.workspaceTarget({action:'forget',address:entry.address});if(value&&typeof value!=='string')setProfile(previous=>({...previous,...value}));useProfile();}
          catch(error){setError(formatError(error));}
        }}>删除所选配置</button>}
        <button type="button" className="subtle" data-dismiss="dialog" disabled={!!busy}>取消</button>
        <button className="primary" disabled={!!busy||!profile||(mode==='ssh'?!sshValid||probe?.compatible===false:!address.trim()||directProbe?.compatible===false)} aria-live="polite">
          {busy||(mode==='ssh'?(probe?probeLabels[probe.status].action:'探测服务器'):'连接服务器')}
        </button>
      </footer>
    </form>
  </Dialog>;
}
