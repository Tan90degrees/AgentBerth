import type { AgentActivity } from '../shared/pet';
import type { RunStatus, Session } from '../shared/protocol';
import { statusNames } from './labels';

export type SessionStatus = { kind: RunStatus | AgentActivity['status'] | 'offline' | 'pending'; label: string };

export function isLiveSession(session: Session): boolean {
  return session.latestRun?.status === 'running' || session.latestRun?.status === 'stopping';
}

export function sessionStatus(session: Session, { connected, acp, activity }: {
  connected: boolean; acp: boolean; activity?: AgentActivity;
}): SessionStatus {
  const run = session.latestRun;
  if (!run) return { kind: 'pending', label: '待启动' };
  if (isLiveSession(session) && !connected) return { kind: 'offline', label: '状态待确认' };
  if (run.status === 'running' && activity?.kind === 'acp') {
    return { kind: activity.status, label: activity.status === 'idle' ? 'ACP 空闲' : activity.label };
  }
  if (run.status === 'running' && !session.service && !session.remote) {
    return acp ? { kind: 'idle', label: 'ACP 在线' } : { kind: 'running', label: '终端在线' };
  }
  return { kind: run.status, label: statusNames[run.status] };
}
