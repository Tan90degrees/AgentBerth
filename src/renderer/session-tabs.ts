import type { Session } from '../shared/protocol';
import { readStored } from './storage';

export const sessionTabsKey = 'berth.sessionTabs';

export interface SessionTabState {
  opened: string[];
  // A new run may open a new tab even if the previous run was dismissed.
  dismissed: Record<string, string | null>;
}

export function loadSessionTabs(): SessionTabState {
  const saved = readStored(sessionTabsKey);
  if (saved && saved.length < 1024 * 1024) {
    try {
      const { opened, dismissed } = JSON.parse(saved);
      const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
      const isId = (id: unknown): id is string => typeof id === 'string' && uuid.test(id);
      return {
        opened: Array.isArray(opened) ? [...new Set(opened.filter(isId))] : [],
        dismissed: Object.fromEntries(Object.entries(dismissed ?? {}).filter(
          (entry): entry is [string, string | null] => isId(entry[0]) && (entry[1] === null || isId(entry[1])),
        )),
      };
    } catch { /* A malformed preference can be rebuilt from the workspace snapshot. */ }
  }
  return { opened: [], dismissed: {} };
}

export function isLiveSession(session: Session): boolean {
  return session.latestRun?.status === 'running' || session.latestRun?.status === 'stopping';
}

export function isTabDismissed(state: SessionTabState, session: Session): boolean {
  return state.dismissed[session.id] === (session.latestRun?.id ?? null);
}

export function openSessionTab(state: SessionTabState, id: string): SessionTabState {
  if (state.opened.includes(id)) return state;
  const dismissed = { ...state.dismissed };
  delete dismissed[id];
  return { opened: [...state.opened, id], dismissed };
}

export function dismissSessionTab(state: SessionTabState, session: Session): SessionTabState {
  return {
    opened: state.opened.filter(id => id !== session.id),
    dismissed: { ...state.dismissed, [session.id]: session.latestRun?.id ?? null },
  };
}

export function reconcileSessionTabs(state: SessionTabState, sessions: ReadonlyMap<string, Session>): SessionTabState {
  const opened = new Set(state.opened.filter(id => {
    const session = sessions.get(id);
    return session && !isTabDismissed(state, session);
  }));
  const dismissed: SessionTabState['dismissed'] = {};
  for (const session of sessions.values()) {
    if (isTabDismissed(state, session)) dismissed[session.id] = state.dismissed[session.id];
    else if (isLiveSession(session)) opened.add(session.id);
  }
  if (opened.size === state.opened.length && state.opened.every(id => opened.has(id))
    && Object.keys(dismissed).length === Object.keys(state.dismissed).length) return state;
  return { opened: [...opened], dismissed };
}
