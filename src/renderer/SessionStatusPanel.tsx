import type { Ref } from 'react';
import type { Project, Session } from '../shared/protocol';
import type { SessionStatus } from './session-status';
import { ResourceBadge } from './Resources';

export function SessionStatusPanel({
  sessions, projects, describe, connected, loading, localCount, localLimit, sshCount, sshLimit, current,
  open, triggerRef, onToggle, onSession, onSettings,
}: {
  sessions: Session[];
  projects: ReadonlyMap<string, Project>;
  describe: (session: Session) => SessionStatus;
  connected: boolean;
  loading: boolean;
  localCount: number;
  localLimit?: number;
  sshCount: number;
  sshLimit: number;
  current?: Session;
  open: boolean;
  triggerRef: Ref<HTMLButtonElement>;
  onToggle: () => void;
  onSession: (session: Session) => void;
  onSettings: () => void;
}) {
  const summary = loading ? '连接中' : connected ? '在线 ' + sessions.length : '离线';
  return <>
    <button ref={triggerRef} type="button" className={`workbench-control status-summary${open ? ' selected' : ''}`}
      aria-label={`运行状态详情 · ${connected ? '在线会话 ' + sessions.length : summary}`}
      aria-expanded={open} aria-controls="workbench-session-status" onClick={onToggle}>
      <span className="session-state-dot" data-status={connected && sessions.length > 0 ? 'running' : undefined} aria-hidden="true" />
      <span>{summary}</span>
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="m3 5 3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" /></svg>
    </button>
    <div className="status-popover" id="workbench-session-status" data-native-overlay={open ? 'status' : undefined}
      hidden={!open} role="group" aria-labelledby="workbench-session-status-title">
      <h2 id="workbench-session-status-title">本机在线会话</h2>
      {connected && sessions.length > 0 ? <ul className="status-session-list">{sessions.map(session => {
        const project = projects.get(session.projectId)?.name;
        const status = describe(session);
        return <li key={session.id}>
          <button type="button" className="status-session" title={`${session.title} · ${project} · ${status.label}`}
            onClick={() => onSession(session)}>
            <span className="session-state-dot" data-status={status.kind} aria-hidden="true" />
            <span className="status-session-name"><strong>{session.title}</strong><small>{project}</small></span>
            <small>{status.label}</small>
          </button>
        </li>;
      })}</ul> : <p className="status-session-empty">{loading ? '正在连接后台' : connected ? '暂无在线会话' : '后台未连接，无法确认会话状态'}</p>}
      {connected && <div className="status-capacity">
        <div className="status-detail"><span>本机进程占用</span><strong>{localCount}{localLimit === undefined ? '' : ` / ${localLimit}`}</strong></div>
        <div className="status-detail"><span>SSH 连接占用</span><strong>{sshCount} / {sshLimit}</strong></div>
        {current && <div className="status-detail status-current-resource"><span>当前会话</span><ResourceBadge scope="session" id={current.id} runId={current.latestRun?.id} full /></div>}
      </div>}
      <button type="button" className="text-button status-settings" onClick={onSettings}>打开设置</button>
    </div>
  </>;
}
