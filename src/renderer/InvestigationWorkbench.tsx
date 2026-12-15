import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Dialog } from './Dialog';
import { ExperienceDialog, RelatedExperience, investigationError as message, investigationRpc as rpc } from './InvestigationExperience';
import { readStored, saveStored } from './storage';
import { isLiveSession } from './session-tabs';
import type { GitStatus, GitWorktree, Project, Session } from '../shared/protocol';
import type { Investigation, InvestigationInspection, InvestigationRepo, InvestigationRequest } from '../shared/investigations';
import { matchesQuery } from './QuickSwitcher';
import './investigations.css';

type CreateTask = Extract<InvestigationRequest, { action: 'create' }>;
type Source = CreateTask['repos'][number];
type ProjectSource = Exclude<Source, { mode: 'clone' }>;
type RepoRead = { info: InvestigationInspection } | { error: string };
type TaskLink = Pick<Investigation, 'id' | 'title' | 'archived'>;

const selectionKey = 'berth.investigation';
const notesKey = 'berth.investigationNotesDrafts';
const workDirectoryKey = 'berth.investigationWorkDirectory';
type NotesDraft = { notes: string; expected: string };

function loadNotesDrafts(): Record<string, NotesDraft> {
  try {
    return Object.fromEntries(Object.entries(JSON.parse(readStored(notesKey) ?? '{}') as Record<string, NotesDraft>)
      .filter(([key, draft]) => /^[a-f0-9-]{36}$/.test(key) && typeof draft?.notes === 'string' && typeof draft?.expected === 'string'));
  } catch {
    return {};
  }
}
const maxRepos = 16;

function SourceFields({ source, project, onChange }: { source: ProjectSource; project: Project; onChange: (source: Source) => void }) {
  const { id, path } = project;
  const [metadata, setMetadata] = useState<GitStatus>();
  const [worktrees, setWorktrees] = useState<GitWorktree[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    void (async () => {
      try {
        if (source.mode === 'new') {
          const status = await window.berth.rpc<GitStatus>('gitStatus', { projectId: id, worktreePath: null });
          if (cancelled) return;
          setMetadata(status);
          if (status.kind !== 'repository') setError(status.message ?? '此目录不是 Git 仓库');
        } else {
          const items = await window.berth.rpc<GitWorktree[]>('gitWorktrees', { projectId: id });
          if (!cancelled) setWorktrees(items.filter(item => !item.prunable && item.workingPath !== path));
        }
      } catch (reason) {
        if (!cancelled) setError(message(reason));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [source.mode, id, path]);

  return <>
    <label>工作区来源
      <select value={source.mode} onChange={event => onChange(event.target.value === 'new'
        ? { projectId: id, mode: 'new' }
        : { projectId: id, mode: 'existing', worktreePath: null })}>
        <option value="new">创建独立 Worktree</option>
        <option value="existing">接入现有目录</option>
      </select>
    </label>
    {source.mode === 'new' ? <label>基线分支或提交
      <input list={'investigation-refs-' + id} maxLength={255} placeholder={metadata?.branch ? '当前 HEAD · ' + metadata.branch : '当前 HEAD'}
        value={source.baseRef ?? ''} onChange={event => onChange({ ...source, baseRef: event.target.value || undefined })}/>
      <datalist id={'investigation-refs-' + id}>
        {metadata?.branches.map(branch => <option key={branch} value={'refs/heads/' + branch}>{branch}</option>)}
        {metadata?.remoteBranches?.map(item => <option key={item.ref} value={item.ref}>{item.remote}/{item.branch}</option>)}
      </datalist>
    </label> : <label>已有工作区
      <select value={source.worktreePath ?? ''} onChange={event => onChange({ ...source, worktreePath: event.target.value || null })}>
        <option value="">项目目录 · {path}</option>
        {worktrees.map(item => <option key={item.path} value={item.workingPath}>{item.branch ?? '游离 HEAD'} · {item.workingPath}</option>)}
      </select>
    </label>}
    {loading && <small role="status">正在读取 Git 引用…</small>}
    {error && <small role="status">{error}</small>}
  </>;
}

function CreateInvestigation({ projects, connected, cloneEnabled, opener, onCreated, onClose }: {
  projects: Project[]; connected: boolean; cloneEnabled: boolean; opener: HTMLElement | null;
  onCreated: (task: Investigation) => void; onClose: () => void;
}) {
  const [id] = useState(() => crypto.randomUUID());
  const [title, setTitle] = useState('');
  const [sources, setSources] = useState<Source[]>([]);
  const [extraProjects, setExtraProjects] = useState<Project[]>([]);
  const [workingDirectory, setWorkingDirectory] = useState(() => readStored(workDirectoryKey) ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const available = [...projects, ...extraProjects.filter(item => !projects.some(project => project.id === item.id))];
  const selected = available.filter(item => !sources.some(source => source.projectId === item.id));
  const locked = busy || !connected;
  const wantsClone = sources.some(source => source.mode === 'clone');
  const valid = title.trim() && sources.length > 0 && (!wantsClone || (workingDirectory.trim()
    && sources.every(source => source.mode !== 'clone' || source.remote.trim())));
  const add = (projectId: string) => setSources(values =>
    values.length >= maxRepos || values.some(source => source.projectId === projectId) ? values : [
      ...values, { projectId, mode: 'new' },
    ]);

  async function chooseDirectory(register: boolean) {
    setBusy(true);
    setError('');
    try {
      const path = await window.berth.chooseDirectory();
      if (!path) return;
      if (!register) { setWorkingDirectory(path); return; }
      const project = await window.berth.rpc<Project>('createProject', { name: path.split(/[\\/]/).filter(Boolean).at(-1)?.slice(0, 100) || '项目', path });
      setExtraProjects(previous => [...previous.filter(item => item.id !== project.id), project]);
      add(project.id);
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (locked || !valid) return;
    setBusy(true);
    setError('');
    try {
      const created = await rpc<Investigation>({
        action: 'create', taskId: id, title,
        ...(wantsClone ? { workingDirectory: workingDirectory.trim() } : {}),
        repos: sources.map(source => source.mode === 'clone' ? { ...source, remote: source.remote.trim(), branch: source.branch?.trim() || undefined }
          : source.mode === 'new' ? { ...source, baseRef: source.baseRef?.trim() || undefined } : source),
      });
      if (wantsClone) saveStored(workDirectoryKey, workingDirectory.trim());
      onCreated(created);
    } catch (reason) {
      setError(message(reason));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title="新建排查任务" busy={busy} dirty={!!(title || sources.length)} error={error} onClose={onClose} returnFocus={opener} variant="acp-wide">
    <form onSubmit={event => void submit(event)}>
      <label>任务名称<input autoFocus required maxLength={100} value={title} onChange={event => setTitle(event.target.value)} placeholder="例如 Worker 轮换后内存不回落"/></label>
      {wantsClone && <div className="investigation-add">
        <label>工作目录<input required maxLength={4096} value={workingDirectory} placeholder="选择用于存放本次克隆的目录"
          onChange={event => setWorkingDirectory(event.target.value)}/></label>
        <button type="button" className="subtle" disabled={locked} onClick={() => void chooseDirectory(false)}>选择工作目录</button>
      </div>}
      <div className="investigation-sources">
        {sources.map(source => {
          const project = available.find(item => item.id === source.projectId);
          const label = source.mode === 'clone' ? '克隆仓库' : project?.name ?? '项目已移除';
          const change = (next: Source) => setSources(values => values.map(item => item.projectId === next.projectId ? next : item));
          return <fieldset className="investigation-source" key={source.projectId} disabled={locked}>
            <legend>{label}</legend>
            <button type="button" className="text-button" onClick={() => setSources(values => values.filter(item => item.projectId !== source.projectId))}
              aria-label={'移除仓库 ' + label}>移除</button>
            {source.mode === 'clone' ? <>
              <label>代码仓地址<input required maxLength={2048} value={source.remote} placeholder="HTTPS、SSH 或本机仓库路径"
                onChange={event => change({ ...source, remote: event.target.value })}/></label>
              <label>排查分支<input maxLength={255} value={source.branch ?? ''} placeholder="默认分支"
                onChange={event => change({ ...source, branch: event.target.value })}/></label>
            </> : project && <SourceFields source={source} project={project} onChange={change}/>}
          </fieldset>;
        })}
      </div>
      <div className="investigation-add">
        <label>添加仓库<select value="" disabled={locked || !selected.length || sources.length >= maxRepos} onChange={event => add(event.target.value)}>
          <option value="">选择已登记项目</option>
          {selected.map(project => <option key={project.id} value={project.id}>{project.name} · {project.path}</option>)}
        </select></label>
        <button type="button" className="subtle" disabled={locked || sources.length >= maxRepos} onClick={() => void chooseDirectory(true)}>添加项目目录</button>
        {cloneEnabled && <button type="button" className="subtle" disabled={locked || sources.length >= maxRepos} onClick={() => setSources(values => [
          ...values, { projectId: crypto.randomUUID(), mode: 'clone', remote: '' },
        ])}>从仓库地址克隆</button>}
      </div>
      <footer><button type="button" className="subtle" data-dismiss="dialog">取消</button><button className="primary" disabled={locked || !valid}>创建排查任务</button></footer>
    </form>
  </Dialog>;
}

function repoSessions(repo: InvestigationRepo, sessions: Session[], platform: string) {
  const checkout = repo.checkout;
  if (!checkout) return [];
  const normalize = (value: string) => platform === 'win32' ? value.replaceAll('/', '\\').toLowerCase() : value;
  return sessions.filter(session => session.projectId === repo.projectId && !session.owner && !session.remote
    && normalize(session.worktreePath ?? repo.projectPath) === normalize(checkout.path));
}

function sessionStatus(session: Session) {
  const status = session.latestRun?.status;
  if (!status) return '未启动';
  if (status === 'running') return '运行中';
  if (status === 'stopping') return '正在停止';
  if (status === 'stopped') return '已停止';
  if (status === 'interrupted') return '已中断';
  if (session.latestRun?.error) return '失败';
  const code = session.latestRun?.exitCode;
  if (session.service && typeof code === 'number') return code === 0 ? '验证通过 · 退出码 0' : '验证失败 · 退出码 ' + code;
  return '已退出';
}

export function InvestigationWorkbench({ visible, connected, experienceEnabled, cloneEnabled, projects, sessions, platform, target, onSession, onNewSession, onGit, onCopyPath, onError }: {
  visible: boolean; connected: boolean; experienceEnabled: boolean; cloneEnabled: boolean; projects: Project[]; sessions: Session[]; platform: string;
  target?: { id: string; archived: boolean; nonce: number };
  onSession: (session: Session, repo: InvestigationRepo, task: TaskLink) => void;
  onNewSession: (repo: InvestigationRepo, checkout: InvestigationInspection, task: TaskLink, service: boolean) => void;
  onGit: (repo: InvestigationRepo, checkout: InvestigationInspection, task: TaskLink) => void;
  onCopyPath: (path: string) => void;
  onError: (message: string) => void;
}) {
  const [tasks, setTasks] = useState<Investigation[]>();
  const [selectedId, setSelectedId] = useState(() => readStored(selectionKey) ?? '');
  const [archived, setArchived] = useState(false);
  const [query, setQuery] = useState('');
  const [experienceDialog, setExperienceDialog] = useState<{ taskId?: string; sourceId?: string; opener: HTMLElement }>();
  useEffect(() => {
    if (!target) return;
    setSelectedId(target.id);
    saveStored(selectionKey, target.id);
    setArchived(tasks?.find(item => item.id === target.id)?.archived ?? target.archived);
    setQuery('');
    setExperienceDialog(undefined);
  }, [target]);
  const [creating, setCreating] = useState(false);
  const [reads, setReads] = useState<Record<string, RepoRead>>({});
  const [refreshKey, setRefreshKey] = useState(0);
  const [drafts, setDrafts] = useState(loadNotesDrafts);
  const [pending, setPending] = useState<string[]>([]);
  const [acting, setActing] = useState(false);
  const [listError, setListError] = useState('');
  const [listLoading, setListLoading] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const listVersion = useRef(0);
  const items = tasks?.filter(task => task.archived === archived && matchesQuery(
    [task.title, ...task.repos.map(repo => repo.projectName)].join(' '), query
  )) ?? [];
  const task = items.find(item => item.id === selectedId) ?? items[0];
  const currentView = useRef({ visible, taskId: task?.id });
  currentView.current = { visible, taskId: task?.id };

  useEffect(() => {
    if (!visible || !connected) return;
    const version = ++listVersion.current;
    setListLoading(true);
    setListError('');
    void rpc<Investigation[]>({ action: 'list' }).then(items => {
      if (version === listVersion.current) setTasks(items);
    }).catch(reason => {
      if (version === listVersion.current) setListError(message(reason));
    }).finally(() => { if (version === listVersion.current) setListLoading(false); });
    return () => { listVersion.current++; };
  }, [visible, connected, refreshKey]);

  const checkoutKey = JSON.stringify([task?.id, task?.repos.map(repo => [repo.projectId, repo.checkout?.path])]);
  useEffect(() => {
    if (!visible || !connected || !task) return;
    let cancelled = false;
    setReads({});
    for (const repo of task.repos) {
      if (!repo.checkout) continue;
      const key = task.id + repo.projectId;
      void rpc<InvestigationInspection>({ action: 'inspect', taskId: task.id, projectId: repo.projectId }).then(
        info => { if (!cancelled) setReads(previous => ({ ...previous, [key]: { info } })); },
        reason => { if (!cancelled) setReads(previous => ({ ...previous, [key]: { error: message(reason) } })); },
      );
    }
    return () => { cancelled = true; };
  }, [visible, connected, checkoutKey, refreshKey]);

  function update(updated: Investigation) {
    listVersion.current++;
    setListLoading(false);
    setTasks(previous => previous?.some(item => item.id === updated.id)
      ? previous.map(item => item.id === updated.id ? updated : item)
      : [updated, ...(previous ?? [])]);
  }

  function choose(id: string) {
    setSelectedId(id);
    saveStored(selectionKey, id);
  }

  async function prepare(target: Investigation, repos: InvestigationRepo[]) {
    const keys = repos.map(repo => target.id + repo.projectId);
    setPending(previous => [...previous, ...keys]);
    await Promise.all(repos.map(async repo => {
      try {
        await rpc<Investigation>({ action: 'prepare', taskId: target.id, projectId: repo.projectId });
      } catch (reason) {
        onError(message(reason));
      } finally {
        setPending(previous => previous.filter(key => key !== target.id + repo.projectId));
        setRefreshKey(previous => previous + 1);
      }
    }));
  }

  async function run(action: () => Promise<void>) {
    setActing(true);
    try { await action(); } catch (reason) { onError(message(reason)); } finally { setActing(false); }
  }

  function navigate(repo: InvestigationRepo, open: (checkout: InvestigationInspection) => void) {
    if (!task) return;
    void run(async () => {
      const checkout = await rpc<InvestigationInspection>({ action: 'inspect', taskId: task.id, projectId: repo.projectId });
      if (currentView.current.visible && currentView.current.taskId === task.id) open(checkout);
    });
  }

  const locked = acting || !connected;
  const draft = task ? drafts[task.id] : undefined;
  const dirty = !!(task && draft && draft.notes !== task.notes);
  const noteConflict = dirty && draft?.expected !== task?.notes;
  function clearDraft(taskId: string, saved: NotesDraft) {
    setDrafts(previous => {
      if (previous[taskId] !== saved) return previous;
      const next = { ...previous }; delete next[taskId]; return next;
    });
  }
  function showExperienceSource(id: string) {
    if (locked) return;
    const from = currentView.current.taskId;
    void run(async () => {
      const source = await rpc<Investigation>({ action: 'get', taskId: id });
      if (!currentView.current.visible || currentView.current.taskId !== from) return;
      update(source);
      choose(source.id);
      setArchived(source.archived);
      setQuery('');
      setExperienceDialog(undefined);
    });
  }
  useEffect(() => saveStored(notesKey, JSON.stringify(drafts)), [drafts]);

  return <section className="investigations" hidden={!visible} aria-label="排查任务">
    <header className="investigation-heading">
      <h2>排查任务</h2>
      {experienceEnabled && <button type="button" className="subtle" disabled={!connected || acting}
        onClick={event => setExperienceDialog({ taskId: task?.id, opener: event.currentTarget })}>排查经验</button>}
      <button type="button" className="primary" disabled={!connected} onClick={event => { opener.current = event.currentTarget; setCreating(true); }}>＋ 新建排查任务</button>
    </header>
    {!connected && <p role="status" className="investigation-feedback">后台未连接</p>}
    {listError && <p role="alert" className="investigation-feedback">{listError} <button type="button" className="text-button" onClick={() => setRefreshKey(value => value + 1)}>重试</button></p>}
    <div className="investigation-layout">
      <aside className="investigation-list">
        <div className="investigation-filters" role="group" aria-label="任务状态">
          <button type="button" className="subtle" aria-pressed={!archived} onClick={() => setArchived(false)}>进行中</button>
          <button type="button" className="subtle" aria-pressed={archived} onClick={() => setArchived(true)}>已归档</button>
        </div>
        <input className="investigation-search" aria-label="搜索排查任务" placeholder="搜索任务、仓库…" value={query}
          onChange={event => setQuery(event.target.value)} onKeyDown={event => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing && query) { event.preventDefault(); setQuery(''); }
          }}/>
        {items.map(item => {
          const live = item.repos.flatMap(repo => repoSessions(repo, sessions, platform)).filter(isLiveSession).length;
          const preparing = item.repos.filter(repo => pending.includes(item.id + repo.projectId)).length;
          return <button type="button" className="investigation-select" key={item.id} aria-current={task?.id === item.id ? 'true' : undefined} onClick={() => choose(item.id)}>
            <strong>{item.title}</strong><small>{item.repos.length} 个仓库{preparing ? ' · ' + preparing + ' 个准备中' : ''}{live ? ' · ' + live + ' 个会话运行中' : ''}</small>
          </button>;
        })}
        {!items.length && <p role="status">{listLoading ? '正在读取排查任务…' : query.trim() ? '没有匹配的任务' : archived ? '没有已归档的任务' : '没有进行中的任务'}</p>}
      </aside>
      {task ? <article className="investigation-detail" aria-label={task.title}>
        <header className="investigation-detail-heading">
          <h3>{task.title}</h3>
          <button type="button" className="subtle" disabled={locked || listLoading} onClick={() => setRefreshKey(value => value + 1)}>刷新</button>
          <button type="button" className="subtle" disabled={locked || pending.some(key => key.startsWith(task.id))
            || (experienceEnabled && !task.archived && noteConflict)} onClick={() => {
            if (!task.archived) {
              const count = task.repos.flatMap(repo => repoSessions(repo, sessions, platform)).filter(isLiveSession).length;
              const capture = experienceEnabled ? '已保存的笔记和验证结果会沉淀为排查经验。' : '';
              const save = experienceEnabled && dirty ? '归档也会保存当前笔记。' : '';
              const running = count ? `仍有 ${count} 个运行中的会话。` : '';
              if (!window.confirm(running + '归档会保留会话、工作区和未提交改动。' + save + capture + '确认归档？')) return;
            }
            const saveOnArchive = experienceEnabled && !task.archived && dirty ? draft : undefined;
            void run(async () => {
              update(await rpc<Investigation>({ action: 'archive', taskId: task.id, archived: !task.archived,
                ...(saveOnArchive ? { draft: saveOnArchive } : {}) }));
              if (saveOnArchive) clearDraft(task.id, saveOnArchive);
            });
          }}>{task.archived ? '重新打开任务' : '归档任务'}</button>
        </header>
        <div className="investigation-repos">
          {task.repos.map(repo => {
            const key = task.id + repo.projectId;
            const read = reads[key], info = read && 'info' in read ? read.info : undefined;
            const matching = repoSessions(repo, sessions, platform);
            const project = projects.find(project => project.id === repo.projectId);
            const waitingForClone = repo.mode === 'clone' && !repo.checkout;
            return <section className="investigation-repo" key={repo.projectId} aria-label={project?.name ?? repo.projectName}>
              <header>
                <div><h4>{project?.name ?? repo.projectName}</h4>
                  <small>{info ? info.branch ?? '游离 HEAD' : repo.checkout?.branch ?? (!repo.checkout ? (repo.mode === 'new' ? repo.baseRef || '当前 HEAD' : repo.mode === 'clone' ? repo.branch || '默认分支' : '现有目录') : '游离 HEAD')}{info ? ' · ' + (info.changes ? info.changes + ' 项未提交改动' : '工作区干净') : ''}</small>
                </div>
                {repo.checkout && <button type="button" className="subtle" disabled={locked || !project} onClick={() => navigate(repo, info => onGit(repo, info, task))}>查看改动</button>}
              </header>
              <div className="investigation-path">
                <code title={repo.checkout?.path ?? repo.projectPath}>{repo.checkout?.path ?? repo.projectPath}</code>
                {repo.checkout && <button type="button" className="text-button" onClick={() => onCopyPath(repo.checkout!.path)}>复制路径</button>}
              </div>
              {repo.mode === 'clone' && <div className="investigation-path"><code title={repo.remote}>{repo.remote}</code></div>}
              {!project && !waitingForClone && <p role="alert">原项目已移除</p>}
              {read && 'error' in read && <p role="alert">{read.error}</p>}
              {!repo.checkout && <>
                {repo.error && <p role="alert">{repo.error}</p>}
                {pending.includes(key) ? <p role="status">{waitingForClone ? '正在准备克隆…' : '正在准备工作区…'}</p> : !task.archived && <button type="button" className="subtle" disabled={locked || (!project && !waitingForClone)} onClick={() => void prepare(task, [repo])}>{waitingForClone ? (repo.error ? '重试克隆' : '克隆仓库') : repo.error ? '重试准备工作区' : '准备工作区'}</button>}
              </>}
              {matching.length > 0 && <ul className="investigation-sessions">
                {matching.map(session => <li key={session.id}><button type="button" disabled={locked} onClick={() => onSession(session, repo, task)}>
                  <span className={'dot' + (isLiveSession(session) ? ' live' : '')}/><span>{session.title}</span><small>{sessionStatus(session)}</small>
                </button></li>)}
              </ul>}
              {repo.checkout && !task.archived && <div className="investigation-actions">
                <button type="button" className="subtle" disabled={locked || !project} onClick={() => navigate(repo, info => onNewSession(repo, info, task, false))}>新建 CLI 会话</button>
                <button type="button" className="subtle" disabled={locked || !project} onClick={() => navigate(repo, info => onNewSession(repo, info, task, true))}>运行验证</button>
              </div>}
            </section>;
          })}
        </div>
        {experienceEnabled && visible && <RelatedExperience key={task.id} task={task} connected={connected} refreshKey={refreshKey}
          onBrowse={(sourceId, opener) => setExperienceDialog({ taskId: task.id, sourceId, opener })}
          onSource={showExperienceSource} onUnlink={sourceId => {
            if (!locked) void run(async () => { update(await rpc<Investigation>({ action: 'referenceExperience', taskId: task.id, sourceId, linked: false })); });
          }}/>}
        <form className="investigation-notes" onSubmit={event => {
          event.preventDefault();
          if (locked || !draft || !dirty || noteConflict) return;
          void run(async () => {
            update(await rpc<Investigation>({ action: 'saveNotes', taskId: task.id, ...draft }));
            clearDraft(task.id, draft);
          });
        }}>
          <label>排查笔记<textarea rows={4} maxLength={4000} readOnly={acting} onKeyDown={event => {
            if (event.key.toLowerCase() === 's' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }} value={draft?.notes ?? task.notes}
            onChange={event => { const notes = event.target.value; setDrafts(previous => ({ ...previous, [task.id]: { notes, expected: previous[task.id]?.expected ?? task.notes } })); }}/></label>
          {draft && draft.expected !== task.notes && draft.notes !== task.notes && <div className="investigation-actions">
            <span role="status">已载入其他窗口保存的笔记</span>
            <button type="button" className="text-button" onClick={() => setDrafts(previous => ({ ...previous, [task.id]: { notes: task.notes, expected: task.notes } }))}>使用已保存笔记</button>
            <button type="button" className="text-button" onClick={() => setDrafts(previous => ({ ...previous, [task.id]: { notes: draft.notes, expected: task.notes } }))}>保留我的编辑</button>
          </div>}
          <div className="investigation-actions">
            <button type="submit" className="subtle" disabled={locked || !dirty || noteConflict} title="保存笔记 · Ctrl+S">保存笔记</button>
            {experienceEnabled && <button type="button" className="text-button" disabled={locked || dirty || !task.notes.trim()}
              onClick={() => void run(async () => { update(await rpc<Investigation>({ action: 'confirmExperience', taskId: task.id,
                confirmed: !task.experienceConfirmed, expectedNotes: task.notes })); })}>
              {task.experienceConfirmed ? '撤回结论确认' : '将笔记标为已确认'}
            </button>}
          </div>
        </form>
      </article> : <div className="investigation-detail investigation-empty">{archived ? '归档的任务可以重新打开' : '新建任务后，可从这里切换仓库和会话'}</div>}
    </div>
    {visible && creating && createPortal(<CreateInvestigation projects={projects} connected={connected} cloneEnabled={cloneEnabled} opener={opener.current} onClose={() => setCreating(false)}
      onCreated={task => { update(task); choose(task.id); setArchived(false); setQuery(''); setCreating(false); void prepare(task, task.repos.filter(repo => !repo.checkout)); }}/>, document.body)}
    {visible && experienceEnabled && experienceDialog && createPortal(<ExperienceDialog connected={connected}
      target={tasks?.find(item => item.id === experienceDialog.taskId)} initialEntry={experienceDialog.sourceId}
      projects={[...new Map([...(tasks ?? []).flatMap(item => item.repos.map(repo => ({ id: repo.projectId, name: repo.projectName }))), ...projects]
        .map(item => [item.id, item])).values()]} opener={experienceDialog.opener}
      onSource={showExperienceSource} onUpdated={update} onClose={() => setExperienceDialog(undefined)}/>, document.body)}
  </section>;
}
