import { useEffect, useState } from 'react';
import type {
  Investigation, InvestigationExperience, InvestigationExperienceLinks, InvestigationExperiencePage, InvestigationRequest,
} from '../shared/investigations';
import { INVESTIGATION_EXPERIENCE_PAGE_SIZE } from '../shared/investigations';
import { Dialog } from './Dialog';

export const investigationRpc = <T,>(params: InvestigationRequest) => window.berth.rpc<T>('investigations', params);
export const investigationError = (reason: unknown) => String(reason).replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^Error:\s*/, '');

export function RelatedExperience({ task, connected, refreshKey, onBrowse, onSource, onUnlink }: {
  task: Investigation; connected: boolean; refreshKey: number;
  onBrowse: (sourceId: string, opener: HTMLElement) => void;
  onSource: (sourceId: string) => void;
  onUnlink: (sourceId: string) => void;
}) {
  const [result, setResult] = useState<InvestigationExperienceLinks>();
  const [error, setError] = useState('');
  const references = task.experienceReferences?.join(',') ?? '';
  useEffect(() => {
    if (!connected) return;
    let ignore = false;
    setError('');
    void investigationRpc<InvestigationExperienceLinks>({ action: 'relatedExperience', taskId: task.id })
      .then(value => { if (!ignore) setResult(value); })
      .catch(reason => { if (!ignore) setError(investigationError(reason)); });
    return () => { ignore = true; };
  }, [connected, task.id, references, refreshKey]);

  if (!connected || (!error && !result?.related.length && !result?.references.length)) return null;
  return <section className="investigation-related" aria-label="可复用的排查经验">
    {error && <p role="status">{error}</p>}
    {!!result?.references.length && <>
      <h4>已引用经验</h4>
      <ul>{result.references.map(item => <li key={item.taskId}>
        <button type="button" className="subtle" onClick={() => onSource(item.taskId)}>{item.title}</button>
        {!item.available && <small>来源暂无可用经验</small>}
        <button type="button" className="text-button" aria-label={'移除引用 ' + item.title} onClick={() => onUnlink(item.taskId)}>移除</button>
      </li>)}</ul>
    </>}
    {!!result?.related.length && <>
      <h4>相似排查经验</h4>
      <ul>{result.related.map(item => <li key={item.taskId}>
        <button type="button" className="subtle" onClick={event => onBrowse(item.taskId, event.currentTarget)}>{item.title}</button>
        <small>{item.confirmed ? '结论已确认' : '待验证线索'}</small>
      </li>)}</ul>
    </>}
  </section>;
}

function ExperienceCard({ entry, expanded, linked, canLink, disabled, onToggle, onSource, onLink }: {
  entry: InvestigationExperience; expanded: boolean; linked: boolean; canLink: boolean; disabled: boolean;
  onToggle: () => void; onSource: () => void; onLink: () => void;
}) {
  const detailsId = 'investigation-experience-' + entry.taskId;
  return <li className="investigation-experience-card">
    <button type="button" className="subtle experience-card-summary" aria-expanded={expanded} aria-controls={detailsId} onClick={onToggle}>
      <strong>{entry.title}</strong>
      <small>{entry.confirmed ? '结论已确认' : '待验证线索'} · {entry.repos.map(repo => repo.name).join('、')}
        {entry.referenceCount > 0 ? ` · ${entry.referenceCount} 个任务引用` : ''}</small>
    </button>
    <div id={detailsId} hidden={!expanded} className="experience-card-content">
      {entry.notes && <p>{entry.notes}</p>}
      {!!entry.validationResults.length && <><h4>验证结果</h4><ul className="experience-checks" aria-label="验证结果">
        {entry.validationResults.map(result => <li key={result.runId}>
          <span>{entry.repos.find(repo => repo.id === result.projectId)?.name} · {result.title}</span>
          <small title={new Date(result.endedAt).toLocaleString()}>{result.exitCode === 0 ? '通过' : '失败'} · 退出码 {result.exitCode}</small>
        </li>)}
      </ul></>}
      <div className="investigation-actions">
        <button type="button" className="text-button" disabled={disabled} onClick={onSource}>查看来源任务</button>
        {canLink && <button type="button" className="subtle" disabled={disabled} onClick={onLink}>{linked ? '移除引用' : '引用到当前任务'}</button>}
      </div>
    </div>
  </li>;
}

export function ExperienceDialog({ connected, target, initialEntry, projects, opener, onClose, onSource, onUpdated }: {
  connected: boolean; target?: Investigation; initialEntry?: string;
  projects: { id: string; name: string }[]; opener: HTMLElement | null;
  onClose: () => void; onSource: (taskId: string) => void; onUpdated: (task: Investigation) => void;
}) {
  const [query, setQuery] = useState('');
  const [projectId, setProjectId] = useState('');
  const [confirmedOnly, setConfirmedOnly] = useState(false);
  const [offset, setOffset] = useState(0);
  const [expanded, setExpanded] = useState(initialEntry ?? '');
  const [focusedEntry, setFocusedEntry] = useState<InvestigationExperience | null>(null);
  const [page, setPage] = useState<InvestigationExperiencePage>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);

  useEffect(() => {
    if (!connected) return;
    let ignore = false;
    setLoading(true);
    setPage(undefined);
    const timer = window.setTimeout(() => {
      const filters = { projectId: projectId || undefined, confirmedOnly, offset };
      const focused = initialEntry && !query && !projectId && !confirmedOnly && offset === 0
        ? investigationRpc<InvestigationExperience | null>({ action: 'getExperience', taskId: initialEntry })
        : Promise.resolve(null);
      void Promise.all([investigationRpc<InvestigationExperiencePage>({ action: 'searchExperience', query, ...filters }), focused])
        .then(([value, selected]) => {
          if (ignore) return;
          setPage(value);
          setFocusedEntry(selected);
        })
        .catch(reason => { if (!ignore) setError(investigationError(reason)); })
        .finally(() => { if (!ignore) setLoading(false); });
    }, query ? 160 : 0);
    return () => { ignore = true; window.clearTimeout(timer); };
  }, [connected, query, projectId, confirmedOnly, offset, revision, initialEntry]);

  async function link(entry: InvestigationExperience, linked: boolean) {
    if (busy || !connected || !target) return;
    setBusy(true);
    setError('');
    try {
      const updated = await investigationRpc<Investigation>({ action: 'referenceExperience', taskId: target.id, sourceId: entry.taskId, linked });
      onUpdated(updated);
      const wasLinked = target.experienceReferences?.includes(entry.taskId) ?? false;
      const isLinked = updated.experienceReferences?.includes(entry.taskId) ?? false;
      const change = (item: InvestigationExperience) => item.taskId === entry.taskId && wasLinked !== isLinked
        ? { ...item, referenceCount: Math.max(0, item.referenceCount + (isLinked ? 1 : -1)) }
        : item;
      setPage(previous => previous && { ...previous, items: previous.items.map(change) });
      setFocusedEntry(previous => previous && change(previous));
    } catch (reason) {
      setError(investigationError(reason));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title="排查经验" busy={busy} error={error} onClose={onClose} returnFocus={opener} variant="acp-wide">
    <div className="experience-controls">
      <label>搜索经验<input autoFocus maxLength={200} value={query} placeholder="错误、现象、根因或处理办法"
        onChange={event => { setError(''); setQuery(event.target.value); setOffset(0); }}/></label>
      <label>仓库<select value={projectId} onChange={event => { setError(''); setProjectId(event.target.value); setOffset(0); }}>
        <option value="">所有仓库</option>
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
      <label className="experience-checkbox"><input type="checkbox" checked={confirmedOnly}
        onChange={event => { setError(''); setConfirmedOnly(event.target.checked); setOffset(0); }}/>只看已确认结论</label>
    </div>
    {!connected ? <p role="status">后台未连接</p> : loading ? <p role="status">正在查询经验…</p> : error && !page
      ? <button type="button" className="subtle" onClick={() => { setError(''); refresh(value => value + 1); }}>重试</button>
      : page && <div>
        {target && <p className="experience-context">引用到「{target.title}」</p>}
        <p role="status">{page.total ? `共 ${page.total} 条经验` : query || projectId || confirmedOnly ? '没有匹配的经验' : '归档排查任务后，笔记和验证结果会出现在这里。'}</p>
        <ul className="experience-results">{(focusedEntry && !query ? [focusedEntry, ...page.items.filter(item => item.taskId !== focusedEntry.taskId)] : page.items)
          .map(entry => {
            const linked = target?.experienceReferences?.includes(entry.taskId) ?? false;
            return <ExperienceCard key={entry.taskId} entry={entry} expanded={expanded === entry.taskId} linked={linked}
              canLink={!!target && target.id !== entry.taskId} disabled={busy}
              onToggle={() => setExpanded(previous => previous === entry.taskId ? '' : entry.taskId)}
              onSource={() => onSource(entry.taskId)} onLink={() => void link(entry, !linked)}/>;
          })}</ul>
        {page.total > INVESTIGATION_EXPERIENCE_PAGE_SIZE && <div className="investigation-actions">
          <button type="button" className="subtle" disabled={!offset} onClick={() => setOffset(value => value - INVESTIGATION_EXPERIENCE_PAGE_SIZE)}>上一页</button>
          <button type="button" className="subtle" disabled={offset + INVESTIGATION_EXPERIENCE_PAGE_SIZE >= page.total}
            onClick={() => setOffset(value => value + INVESTIGATION_EXPERIENCE_PAGE_SIZE)}>下一页</button>
        </div>}
      </div>}
  </Dialog>;
}
