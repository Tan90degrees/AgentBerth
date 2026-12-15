import {
  INVESTIGATION_EXPERIENCE_PAGE_SIZE, type Investigation, type InvestigationExperience,
  type InvestigationExperienceLinks, type InvestigationExperiencePage, type InvestigationRequest,
} from '../shared/investigations';

type Search = Extract<InvestigationRequest, { action: 'searchExperience' }>;
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const generalTerms = new Set(['排查', '问题', '任务', '故障', '异常', '定位', '修复', '分析', 'issue', 'debug']);
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().trim();

export function hasExperience(task: Investigation): boolean {
  return !!(task.experienceCollectedAt || task.archived)
    && (!!task.notes.trim() || !!task.validationResults?.length);
}

function catalog(tasks: Investigation[]): InvestigationExperience[] {
  const references = new Map<string, number>();
  for (const task of tasks) {
    for (const id of task.experienceReferences ?? []) references.set(id, (references.get(id) ?? 0) + 1);
  }
  return tasks.filter(hasExperience).map(task => ({
    taskId: task.id,
    title: task.title,
    notes: task.notes,
    confirmed: task.experienceConfirmed === true,
    updatedAt: task.experienceUpdatedAt ?? task.experienceCollectedAt ?? task.createdAt,
    repos: task.repos.map(repo => ({ id: repo.projectId, name: repo.projectName })),
    validationResults: task.validationResults ?? [],
    referenceCount: references.get(task.id) ?? 0,
  }));
}

export function getExperience(tasks: Investigation[], taskId: string): InvestigationExperience | null {
  return catalog(tasks).find(entry => entry.taskId === taskId) ?? null;
}

function keywords(text: string): string[] {
  return [...new Set(Array.from(segmenter.segment(normalize(text)))
    .filter(item => item.isWordLike).map(item => item.segment))];
}

function match(entry: InvestigationExperience, tokens: string[], phrase: string) {
  const title = normalize(entry.title);
  const repos = normalize(entry.repos.map(repo => repo.name).join(' '));
  const notes = normalize(entry.notes);
  const checks = normalize(entry.validationResults.map(result => `${result.title} 退出码 ${result.exitCode}`).join(' '));
  const termScores = tokens.map(term => title.includes(term) ? 8 : notes.includes(term) ? 4 : repos.includes(term) || checks.includes(term) ? 3 : 0);
  const matches = termScores.filter(Boolean).length;
  const phraseScore = phrase ? title.includes(phrase) ? 16 : notes.includes(phrase) ? 6 : repos.includes(phrase) || checks.includes(phrase) ? 3 : 0 : 0;
  return { matches, score: phraseScore + termScores.reduce<number>((sum, score) => sum + score, 0) };
}

function rank(entry: InvestigationExperience) {
  return (entry.confirmed ? 3 : 0) + Math.min(5, entry.referenceCount);
}

function compare(a: { entry: InvestigationExperience; score: number }, b: { entry: InvestigationExperience; score: number }) {
  return b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt) || a.entry.taskId.localeCompare(b.entry.taskId);
}

export function searchExperience(tasks: Investigation[], request: Search): InvestigationExperiencePage {
  const phrase = normalize(request.query);
  const tokens = keywords(phrase);
  const projectIds = new Set([request.projectId]);
  if (request.projectId) {
    const clones = tasks.flatMap(task => task.repos.filter(repo => repo.mode === 'clone'));
    const source = clones.find(repo => repo.projectId === request.projectId);
    if (source) for (const clone of clones) if (clone.remote === source.remote) projectIds.add(clone.projectId);
  }
  const matching = catalog(tasks).flatMap(entry => {
    if ((request.confirmedOnly && !entry.confirmed) || (request.projectId && !entry.repos.some(repo => projectIds.has(repo.id)))) return [];
    const result = match(entry, tokens, phrase);
    if (phrase && (!result.score || result.matches < tokens.length)) return [];
    return [{ entry, score: result.score + rank(entry) }];
  }).sort(compare);
  return { items: matching.slice(request.offset, request.offset + INVESTIGATION_EXPERIENCE_PAGE_SIZE).map(item => item.entry), total: matching.length };
}

export function relatedExperience(tasks: Investigation[], task: Investigation): InvestigationExperienceLinks {
  const sourceIds = new Set(task.experienceReferences ?? []);
  const targets = new Map(tasks.map(item => [item.id, item]));
  const projectIds = new Set(task.repos.map(repo => repo.projectId));
  const remoteSources = new Set(task.repos.flatMap(repo => repo.mode === 'clone' ? [repo.remote] : []));
  const tokens = keywords(task.title).filter(term => term.length > 1 && !generalTerms.has(term));
  const related = tokens.length ? catalog(tasks).flatMap(entry => {
    if (entry.taskId === task.id || sourceIds.has(entry.taskId)) return [];
    const result = match(entry, tokens, normalize(task.title));
    if (!result.matches) return [];
    const sameProject = targets.get(entry.taskId)?.repos.some(repo => projectIds.has(repo.projectId) || (repo.mode === 'clone' && remoteSources.has(repo.remote)));
    return [{ entry, score: result.score + (sameProject ? 6 : 0) + rank(entry) }];
  }).sort(compare).slice(0, 3).map(item => item.entry) : [];
  const references = [...sourceIds].flatMap(id => {
    const source = targets.get(id);
    return source ? [{ taskId: source.id, title: source.title, available: hasExperience(source) }] : [];
  });
  return { related, references };
}
