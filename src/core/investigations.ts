import { realpath } from 'node:fs/promises';
import { directory } from '../daemon/paths';
import type { DaemonServer } from '../daemon/server';
import { sameDirectory } from '../daemon/history';
import { INVESTIGATION_EXPERIENCE_REFERENCE_LIMIT, type Investigation, type InvestigationInspection, type InvestigationRepo, type InvestigationRequest } from '../shared/investigations';
import { getExperience, hasExperience, relatedExperience, searchExperience } from './investigation-experience';

type GitHost = ReturnType<DaemonServer['gitCorePort']>;
export function investigationRoutes(host: GitHost) {
  const preparing = new Map<string, Map<string, Promise<Investigation>>>();

  function taskById(id: string): Investigation {
    const task = host.store.investigation(id);
    if (!task) throw new Error('排查任务不存在');
    return task;
  }

  function taskProject(repo: InvestigationRepo) {
    const project = host.store.project(repo.projectId);
    if (!sameDirectory(project.path, repo.projectPath)) throw new Error('项目目录已更换，请恢复原目录后重试');
    return project;
  }

  function updateNotes(task: Investigation, { notes, expected }: { notes: string; expected: string }) {
    if (task.notes !== expected && task.notes !== notes) throw new Error('笔记已在其他窗口修改，请刷新后合并');
    if (task.notes === notes) return;
    task.notes = notes;
    task.experienceConfirmed = false;
    task.experienceUpdatedAt = new Date().toISOString();
  }

  function updateRepo(taskId: string, repo: InvestigationRepo): Investigation {
    const current = taskById(taskId);
    current.repos = current.repos.map(item => item.projectId === repo.projectId ? repo : item);
    host.store.saveInvestigation(current);
    return current;
  }

  async function bindWorkspace(task: Investigation, repo: InvestigationRepo): Promise<Investigation> {
    try {
      if (repo.mode === 'clone') throw new Error('旧任务没有已准备的目录，请选现有工作区新建排查任务');
      const project = taskProject(repo);
      let workspace = repo.mode === 'new' ? null : repo.worktreePath;
      if (repo.mode === 'new') {
        // Recover a Worktree already made by an older daemon. Never create one here.
        const branch = 'berth/task-' + task.id + '-' + project.id.slice(0, 8);
        const previous = (await host.git.worktrees(project.path)).find(item => item.branch === branch && !item.main && !item.prunable);
        if (!previous || !repo.baseCommit || previous.head !== repo.baseCommit)
          throw new Error('旧任务没有已准备的目录，请选现有工作区新建排查任务');
        workspace = previous.workingPath;
      }
      const cwd = workspace ? await host.git.resolveWorktree(project.path, workspace) : await directory(project.path);
      if (!workspace && !sameDirectory(cwd, repo.projectPath)) throw new Error('项目目录已更换，请恢复原目录后重试');
      if (host.closing) throw new Error('后台正在退出');
      host.requireProjectAvailable(repo.projectId);
      taskProject(repo);
      return updateRepo(task.id, { ...repo, checkout: { path: cwd, root: cwd, branch: null }, error: undefined });
    } catch (reason) {
      if (host.closing) throw reason;
      const error = (reason instanceof Error ? reason.message : String(reason)).slice(0, 1000);
      return updateRepo(task.id, { ...repo, error });
    }
  }

  function prepare(task: Investigation, repo: InvestigationRepo): Promise<Investigation> | Investigation {
    if (task.archived) throw new Error('请先重新打开排查任务');
    if (repo.checkout) return task;
    const active = preparing.get(task.id) ?? new Map<string, Promise<Investigation>>();
    const pending = active.get(repo.projectId);
    if (pending) return pending;
    preparing.set(task.id, active);
    const operation = bindWorkspace(task, repo).finally(() => {
      active.delete(repo.projectId);
      if (!active.size) preparing.delete(task.id);
    });
    active.set(repo.projectId, operation);
    return operation;
  }

  async function inspect(repo: InvestigationRepo): Promise<InvestigationInspection> {
    if (!repo.checkout) throw new Error('工作区尚未准备完成');
    const project = taskProject(repo);
    const cwd = sameDirectory(project.path, repo.checkout.path)
      ? await directory(project.path)
      : await host.git.resolveWorktree(project.path, repo.checkout.path);
    if (!sameDirectory(cwd, repo.checkout.path)) throw new Error('任务工作区已更换，请检查原目录');
    const status = await host.git.status(cwd);
    if (status.kind !== 'repository') return { ...repo.checkout, path: cwd, branch: null, changes: null };
    const root = await realpath(status.root);
    // Older checkouts saved the Git root, which can be above the project folder.
    if (!sameDirectory(repo.checkout.root, cwd) && !sameDirectory(repo.checkout.root, root))
      throw new Error('任务工作区已更换，请检查原目录');
    return { path: cwd, root, branch: status.branch, changes: status.total };
  }

  return async (request: InvestigationRequest) => {
    if (request.action === 'list') return host.store.investigations();
    if (request.action === 'searchExperience') return searchExperience(host.store.investigations(), request);
    if (request.action === 'getExperience') return getExperience(host.store.investigations(), request.taskId);
    if (request.action === 'create') {
      const previous = host.store.investigation(request.taskId);
      if (previous) return previous;
      const repos = request.repos.map(repo => {
        host.requireProjectAvailable(repo.projectId);
        const project = host.store.project(repo.projectId);
        return { ...repo, projectName: project.name, projectPath: project.path };
      });
      const task: Investigation = { id: request.taskId, title: request.title, createdAt: new Date().toISOString(), archived: false, notes: '', repos };
      host.store.saveInvestigation(task);
      return task;
    }

    const task = taskById(request.taskId);
    if (request.action === 'get') return task;
    if (request.action === 'relatedExperience') return relatedExperience(host.store.investigations(), task);
    if (request.action === 'confirmExperience') {
      if (task.notes !== request.expectedNotes) throw new Error('笔记已在其他窗口修改，请刷新后确认');
      if (request.confirmed && !task.notes.trim()) throw new Error('请先保存排查结论');
      const now = new Date().toISOString();
      task.experienceCollectedAt ??= now;
      task.experienceUpdatedAt = now;
      task.experienceConfirmed = request.confirmed;
      host.store.saveInvestigation(task);
      return task;
    }
    if (request.action === 'referenceExperience') {
      if (task.id === request.sourceId) throw new Error('不能引用同一个任务的经验');
      const references = new Set(task.experienceReferences ?? []);
      if (request.linked && !references.has(request.sourceId)) {
        if (!hasExperience(taskById(request.sourceId))) throw new Error('此任务暂无可引用的经验');
        if (references.size >= INVESTIGATION_EXPERIENCE_REFERENCE_LIMIT) throw new Error('该任务最多可引用 16 条经验');
        references.add(request.sourceId);
      } else if (!request.linked) references.delete(request.sourceId);
      task.experienceReferences = [...references];
      host.store.saveInvestigation(task);
      return task;
    }
    if (request.action === 'archive') {
      if (preparing.has(task.id)) throw new Error('请等待工作区创建完成');
      if (request.archived && request.draft) updateNotes(task, request.draft);
      if (task.archived || request.archived) task.experienceCollectedAt ??= new Date().toISOString();
      task.archived = request.archived;
      host.store.saveInvestigation(task);
      return task;
    }
    if (request.action === 'saveNotes') {
      updateNotes(task, request);
      host.store.saveInvestigation(task);
      return task;
    }
    const repo = task.repos.find(item => item.projectId === request.projectId);
    if (!repo) throw new Error('此仓库不属于该排查任务');
    return request.action === 'prepare' ? prepare(task, repo) : inspect(repo);
  };
}
