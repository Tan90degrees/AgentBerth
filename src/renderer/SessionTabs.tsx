import { useLayoutEffect, useRef } from 'react';
import type { Project, Session } from '../shared/protocol';
import { isLiveSession, type SessionStatus } from './session-status';
import { handleTabKeyDown } from './tab-navigation';
import './session-tabs.css';

export function sessionTabId(id: string) {
  return 'open-session-tab-' + id;
}

export function SessionTabs({ opened, background, projects, activeId, unread, describe, onOpen, onClose, onNew, newDisabled, onEmptyFocus }: {
  opened: Session[];
  background: Session[];
  projects: ReadonlyMap<string, Project>;
  activeId: string | undefined;
  unread: ReadonlySet<string>;
  describe: (session: Session) => SessionStatus;
  onOpen: (session: Session) => void;
  onClose: (session: Session, adjacent?: Session) => void;
  onNew?: () => void;
  newDisabled?: boolean;
  onEmptyFocus: () => void;
}) {
  const picker = useRef<HTMLSelectElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const focusAfterClose = useRef<{ id?: string } | null>(null);
  const latestOpenedId = opened.at(-1)?.id;
  useLayoutEffect(() => {
    const requested = focusAfterClose.current;
    if (requested) {
      focusAfterClose.current = null;
      const neighbor = requested.id ? document.getElementById(sessionTabId(requested.id)) : null;
      if (neighbor) neighbor.focus();
      else if (picker.current) picker.current.focus();
      else if (add.current && !add.current.disabled) add.current.focus();
      else onEmptyFocus();
      return;
    }
    if (activeId) document.getElementById(sessionTabId(activeId))?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeId, latestOpenedId, opened.length, onEmptyFocus]);

  function close(session: Session, index: number) {
    const adjacent = opened[index + 1] ?? opened[index - 1];
    focusAfterClose.current = { id: adjacent?.id };
    onClose(session, adjacent);
  }
  if (!opened.length && !background.length && !onNew) return null;

  const projectName = (session: Session) => projects.get(session.projectId)?.name ?? '';
  const option = (session: Session) => <option key={session.id} value={session.id}>{session.title} · {projectName(session)} · {describe(session).label}{unread.has(session.id) ? ' · 新输出' : ''}</option>;
  return <nav className="session-tabbar" aria-label="会话标签栏">
    {opened.length > 0 ? <div className="session-tabstrip" role="tablist" aria-label="已打开会话" onKeyDown={handleTabKeyDown}>
      {opened.map((session, index) => {
        const current = activeId === session.id;
        const name = session.title + ' · ' + projectName(session);
        const status = describe(session);
        const label = name + ' · ' + status.label + (unread.has(session.id) ? ' · 新输出' : '');
        const closeLabel = '关闭标签 · ' + name + (isLiveSession(session) && status.kind !== 'offline' ? '（保持会话在线）' : '');
        return <div key={session.id} className="session-tab-slot" role="presentation" data-active={current}>
          <button type="button" className="session-tab" id={sessionTabId(session.id)} role="tab"
            aria-selected={current} aria-controls="workspace-session-view" aria-label={label} title={label}
            tabIndex={current || (!activeId && index === 0) ? 0 : -1}
            onClick={() => onOpen(session)}
            onKeyDown={event => {
              if (event.key !== 'Delete' || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              close(session, index);
            }}>
            <span className="session-state-dot" data-status={status.kind} aria-hidden="true" />
            <span className="session-tab-label"><strong>{session.title}</strong><small>{projectName(session)}</small></span>
            {unread.has(session.id) && <span className="session-tab-unread" aria-hidden="true" />}
          </button>
          <button type="button" className="session-tab-close" tabIndex={-1} aria-label={closeLabel}
            title={closeLabel} onClick={() => close(session, index)}>×</button>
        </div>;
      })}
    </div> : <div className="session-tab-spacer" />}
    {onNew && <button ref={add} type="button" className="session-tab-new icon-button" aria-label="在当前项目新建会话"
      title="新建会话 · Ctrl+Shift+N" aria-keyshortcuts="Control+Shift+N" disabled={newDisabled} onClick={onNew}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>
    </button>}
    {(opened.length > 0 || background.length > 0) && <select className="session-tab-picker" ref={picker} aria-label="已打开和已收起的会话" value=""
      onChange={event => {
        const session = [...opened, ...background].find(item => item.id === event.target.value);
        if (session) onOpen(session);
      }}>
      <option value="" disabled>{background.length ? '已收起 ' + background.length : '全部标签 ' + opened.length}</option>
      {!!opened.length && <optgroup label="已打开">{opened.map(option)}</optgroup>}
      {!!background.length && <optgroup label="已收起">{background.map(option)}</optgroup>}
    </select>}
  </nav>;
}
