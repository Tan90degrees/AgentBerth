import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DaemonServer } from '../daemon/server';
import { sameDirectory } from '../daemon/history';
import { INVESTIGATION_EXPERIENCE_REFERENCE_LIMIT, type Investigation, type InvestigationInspection, type InvestigationRepo, type InvestigationRequest } from '../shared/investigations';
import { getExperience, hasExperience, relatedExperience, searchExperience } from './investigation-experience';

type GitHost = ReturnType<DaemonServer['gitCorePort']>;
type CloneRepo = Extract<InvestigationRepo, { mode: 'clone' }>;

function cloneSource(remote: string): string {
  if (path.isAbsolute(remote)) return path.normalize(remote);
  if (/^(https?|ssh|git):\/\//i.test(remote)) {
    const url = new URL(remote);
    if (url.hostname && url.pathname.length > 1 && !url.password && !url.search && !url.hash
        && (!url.username || url.protocol === 'ssh:')) return remote;
  } else if (/^(?:[\w.-]+@)?(?:[\w.-]+|\[[\da-f:]+\]):(?![:/]*:)[^\s?#]+$/i.test(remote)) {
    return remote;
  }
  throw new Error('请输入 HTTPS、SSH、Git 地址或本机绝对路径，认证使用 Git 凭据或 SSH 密钥');
}

function cloneName(remote: string): string {
  const name = remote.split(/[\\/:]/).filter(Boolean).at(-1)?.replace(/\.git$/i, '');
  return name?.slice(0, 100) || '仓库';
}

export function investigationRoutes(host: GitHost) {
  const preparing = new Map<string, Map<string, Promise<Investigation>>>();
  const projectQueue = new Map<string, Promise<Investigation>>();
  // Git status fans out into several commands. Queue excess preparations so
  // concurrent tasks still leave room for ordinary workbench Git requests.
  const preparingWorkspaces = new Set<Promise<Investigation>>();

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

  async function prepareClone(task: Investigation, repo: CloneRepo): Promise<Investigation> {
    const directory = task.cloneDirectory;
    if (!directory || !sameDirectory(await realpath(directory), directory)) throw new Error('排查工作目录已更换');
    const name = repo.projectName.replace(/[^\p{L}\p{N}._-]/gu, '-').slice(0, 36);
    const checkout = await mkdtemp(path.join(directory, 'repo-' + name + '-'));
    let registered = false;
    try {
      const remote = path.isAbsolute(repo.remote) ? await realpath(repo.remote) : repo.remote;
      await host.git.cloneInvestigation(directory, checkout, remote, repo.branch);
      const status = await host.git.status(checkout);
      if (status.kind !== 'repository' || !status.head || !status.branch || (repo.branch && status.branch !== repo.branch)) {
        throw new Error('克隆后未检出指定代码分支，请确认仓库中存在对应分支和提交');
      }
      const root = await realpath(status.root);
      if (!sameDirectory(root, checkout)) throw new Error('克隆目录已更换');
      if (host.closing) throw new Error('后台正在退出');
      const current = taskById(task.id);
      const prepared: InvestigationRepo = { ...repo, projectPath: root, baseCommit: status.head,
        checkout: { path: root, root, branch: status.branch }, error: undefined };
      current.repos = current.repos.map(item => item.projectId === repo.projectId ? prepared : item);
      host.store.saveInvestigationClone(current, prepared);
      registered = true;
      host.changed();
      return current;
    } finally {
      if (!registered) await rm(checkout, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  function prepare(task: Investigation, repo: InvestigationRepo): Promise<Investigation> | Investigation {
    if (task.archived) throw new Error('请先重新打开排查任务');
    if (repo.checkout) return task;
    const { projectId } = repo;
    const active = preparing.get(task.id) ?? new Map<string, Promise<Investigation>>();
    const pending = active.get(projectId);
    if (pending) return pending;
    preparing.set(task.id, active);
    const previous = repo.mode === 'clone' ? undefined : projectQueue.get(projectId);
    const operation = (async () => {
      if (previous) await Promise.allSettled([previous]);
      while (preparingWorkspaces.size >= 2) await Promise.race([...preparingWorkspaces].map(job => job.catch(() => undefined)));
      if (host.closing) throw new Error('后台正在退出');
      const work = repo.mode === 'clone' ? prepareClone(task, repo) : prepareLocal(task, repo);
      preparingWorkspaces.add(work);
      try { return await work; }
      catch (reason) {
        if (host.closing || repo.mode !== 'clone') throw reason;
        const current = taskById(task.id);
        if (current.repos.find(item => item.projectId === projectId)?.checkout) throw reason;
        return updateRepo(task.id, { ...repo, error: errorMessage(reason) });
      } finally {
        preparingWorkspaces.delete(work);
      }
    })().finally(() => {
      if (projectQueue.get(projectId) === operation) projectQueue.delete(projectId);
      active.delete(projectId);
      if (!active.size) preparing.delete(task.id);
    });
    active.set(projectId, operation);
    if (repo.mode !== 'clone') projectQueue.set(projectId, operation);
    return operation;
  }

  function errorMessage(reason: unknown) {
    return (reason instanceof Error ? reason.message : String(reason)).slice(0, 1000);
  }

  async function prepareLocal(task: Investigation, repo: Exclude<InvestigationRepo, CloneRepo>): Promise<Investigation> {
    const { projectId } = repo;
    if (host.gitBusy.has(projectId)) throw new Error('该项目正在执行 Git 操作，请稍后重试');
    host.gitBusy.add(projectId);
    try {
      host.requireProjectAvailable(projectId);
      const project = taskProject(repo);
      let cwd: string;
      if (repo.mode === 'new') {
        if (!repo.baseCommit) {
          repo = { ...repo, baseCommit: await host.git.resolveCommit(project.path, repo.baseRef ?? 'HEAD') };
          updateRepo(task.id, repo);
        }
        const branch = 'berth/task-' + task.id + '-' + project.id.slice(0, 8);
        // A disconnect can occur after Git creates the checkout but before the
        // daemon saves its path. Recover that exact task branch on retry.
        const previous = (await host.git.worktrees(project.path)).find(item => item.branch === branch && !item.main);
        if (previous && (previous.prunable || previous.head !== repo.baseCommit)) {
          throw new Error('任务分支已有 Worktree，请检查其目录和起始提交');
        }
        if (host.closing) throw new Error('后台正在退出');
        const worktree = previous ?? await host.git.createWorktree(project.path, branch, true, repo.baseCommit);
        cwd = await host.git.resolveWorktree(project.path, worktree.workingPath);
      } else {
        cwd = await host.git.resolveWorktree(project.path, repo.worktreePath);
      }
      const status = await host.git.status(cwd);
      if (status.kind !== 'repository' || !status.head) throw new Error(status.message ?? '请使用已有提交的 Git 工作区');
      const root = await realpath(status.root);
      const claimed = host.store.investigations().find(other => other.repos.some(item => item.checkout && sameDirectory(item.checkout.root, root)));
      if (claimed) throw new Error('该工作区已关联排查任务「' + claimed.title + '」');
      return updateRepo(task.id, { ...repo, checkout: { path: cwd, root, branch: status.branch }, error: undefined });
    } catch (reason) {
      if (host.closing) throw reason;
      return updateRepo(task.id, { ...repo, error: errorMessage(reason) });
    } finally {
      host.gitBusy.delete(projectId);
    }
  }

  async function inspect(repo: InvestigationRepo): Promise<InvestigationInspection> {
    if (!repo.checkout) throw new Error('工作区尚未准备完成');
    const project = taskProject(repo);
    const cwd = await host.git.resolveWorktree(project.path, repo.checkout.path);
    const status = await host.git.status(cwd);
    if (status.kind !== 'repository') throw new Error(status.message ?? '无法读取任务工作区');
    if (!sameDirectory(await realpath(status.root), repo.checkout.root)) throw new Error('任务工作区已更换，请检查原目录');
    return { path: cwd, root: repo.checkout.root, branch: status.branch, changes: status.total };
  }

  return async (request: InvestigationRequest) => {
    if (request.action === 'list') return host.store.investigations();
    if (request.action === 'searchExperience') return searchExperience(host.store.investigations(), request);
    if (request.action === 'getExperience') return getExperience(host.store.investigations(), request.taskId);
    if (request.action === 'create') {
      const previous = host.store.investigation(request.taskId);
      if (previous) return previous;
      const wantsClone = request.repos.some(repo => repo.mode === 'clone');
      let parent: string | undefined;
      if (wantsClone) {
        if (!request.workingDirectory || !path.isAbsolute(request.workingDirectory)) throw new Error('请选择已有的绝对工作目录');
        parent = await realpath(request.workingDirectory);
        if (!(await stat(parent)).isDirectory()) throw new Error('排查工作目录必须是文件夹');
        if (host.closing) throw new Error('后台正在退出');
        const saved = host.store.investigation(request.taskId);
        if (saved) return saved;
      }
      const repos = request.repos.map(repo => {
        if (repo.mode === 'clone') {
          const remote = cloneSource(repo.remote);
          return { ...repo, remote, projectId: randomUUID(), projectName: cloneName(remote), projectPath: '' };
        }
        host.requireProjectAvailable(repo.projectId);
        const project = host.store.project(repo.projectId);
        return { ...repo, projectName: project.name, projectPath: project.path };
      });
      const task: Investigation = { id: request.taskId, title: request.title, createdAt: new Date().toISOString(), archived: false, notes: '', repos };
      if (parent) {
        task.cloneDirectory = mkdtempSync(path.join(parent, 'berth-' + task.id.slice(0, 8) + '-'));
        for (const repo of task.repos) if (repo.mode === 'clone') repo.projectPath = task.cloneDirectory;
      }
      try { host.store.saveInvestigation(task); }
      catch (error) {
        if (task.cloneDirectory) rmdirSync(task.cloneDirectory);
        throw error;
      }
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
