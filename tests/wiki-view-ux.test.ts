import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { zipSync } from 'fflate';
import { JSDOM } from 'jsdom';
import { apply } from '../src/wiki/plugin';
import { WikiStore } from '../src/wiki/store';
import { WikiService } from '../src/wiki/service';
import { WikiWorkspace } from '../src/wiki/workspace';
import { notesWikiView } from '../src/wiki/view';
import { pageToDocument } from '../src/wiki/core';
import type { WikiDraft, WikiTask } from '../src/wiki/types';

async function until(check: () => unknown, label: string) { for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error(label); }
function setup(t: { after: (fn: () => void) => void }, history: WikiTask[] = []) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'wiki-dom-')), controller = new AbortController(), store = new WikiStore(root);
  const config = { autoCompile: false, authRequired: true, baseURL: 'http://127.0.0.1:1/v1', textModel: 'local', visionModel: '', autoApprove: false, lintMinutes: 0, maxContextPages: 8 };
  if (history.length) new WikiWorkspace(store).saveTasks(history);
  const service = new WikiService({ store, config, signal: controller.signal });
  const commands = new Map<string, (params: Record<string, unknown>) => unknown>();
  const views: JSDOM[] = [];
  apply({ berth: { dataDirectory: root, signal: controller.signal, interval() {}, call: async () => ({ sessions: [] }), command(d: { name: string }, handler: (p: Record<string, unknown>) => unknown) { commands.set(d.name, handler); } }, effect() {} } as never, config);
  const open = () => {
    const dom = new JSDOM('<!doctype html><body>' + notesWikiView, { runScripts: 'outside-only', url: 'http://wiki.test' });
    (dom.window as unknown as { __wikiNotices: string[] }).__wikiNotices = [];
    (dom.window as unknown as { agentberth: unknown }).agentberth = { notify: (message: string) => (dom.window as unknown as { __wikiNotices: string[] }).__wikiNotices.push(message), call: async (name: string, params: Record<string, unknown> = {}) => { const handler = commands.get(name); if (!handler) throw new Error('Unknown command ' + name); return handler(params); } };
    Object.assign(dom.window, { TextEncoder, TextDecoder });
    dom.window.Element.prototype.scrollIntoView = () => {};
    const script = notesWikiView.slice(notesWikiView.indexOf('<script>') + 8, notesWikiView.lastIndexOf('</script>'));
    dom.window.eval(script); views.push(dom); return dom;
  };
  t.after(() => { views.forEach(dom => dom.window.close()); controller.abort(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
  return { store, service, commands, open };
}
function click(dom: JSDOM, selector: string) { const node = dom.window.document.querySelector<HTMLElement>(selector); assert.ok(node, selector); node.click(); }
function input(dom: JSDOM, selector: string, value: string) { const node = dom.window.document.querySelector<HTMLInputElement>(selector)!; assert.ok(node, selector); node.value = value; node.dispatchEvent(new dom.window.Event('input', { bubbles: true })); }
const settle = () => new Promise(resolve => setTimeout(resolve, 30));
function chooseMaterials(dom:JSDOM,files:{name:string;text:string|Uint8Array;type?:string}[]){const input=dom.window.document.querySelector<HTMLInputElement>('[data-field="sourceFile"]')!;Object.defineProperty(input,'files',{configurable:true,value:files.map(file=>{const bytes=typeof file.text==='string'?new TextEncoder().encode(file.text):file.text;return {name:file.name,size:bytes.length,type:file.type??'text/plain',slice:(start:number,end:number)=>({arrayBuffer:async()=>bytes.slice(start,end).buffer})};})});input.dispatchEvent(new dom.window.Event('change',{bubbles:true}));}

test('one ZIP imports nested raw files and pasted notes together, while file selection alone does not upload',async t=>{
  const {open,store,service}=setup(t),dom=open();click(dom,'[data-tab="sources"]');click(dom,'#newSource');
  input(dom,'[data-field="title"]','同一份资料');input(dom,'[data-field="text"]','补充说明：图中的连接代表依赖。');
  const inputFile=dom.window.document.querySelector<HTMLInputElement>('#sourceView input[type=file]')!;
  assert.equal(inputFile.multiple,false);assert.ok(inputFile.accept.includes('.zip'));
  assert.equal(dom.window.document.querySelectorAll('#sourceView [data-action=startImport]').length,1);
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=','base64');
  chooseMaterials(dom,[{name:'bundle.zip',text:zipSync({'docs/article.md':Buffer.from('# 文档\n![架构](../img/diagram.png)'), 'notes.txt':Buffer.from('补充记录完整保留。'),'img/diagram.png':png})}]);
  assert.equal(store.listSources().length,0);click(dom,'[data-action="startImport"]');
  await until(()=>store.listSources().length===1&&!store.listSources()[0].staging,'whole ZIP sealed');
  const source=store.listSources()[0];assert.equal(source.title,'同一份资料');
  assert.deepEqual(source.directory,['docs','img']);assert.equal(source.parts?.length,4);
  for(const text of ['补充说明','# 文档','![架构](../img/diagram.png)','补充记录完整保留。'])assert.ok(source.text.includes(text),text);
  assert.equal(source.autoCompilePaused,true);
  await until(()=>dom.window.document.querySelector('[data-action="openDirectory"][data-path="docs"]'),'root directory shown');
  click(dom,'[data-action="openDirectory"][data-path="docs"]');
  await until(()=>dom.window.document.querySelector('[data-action="openOriginal"][data-path="docs/article.md"]'),'nested original shown');
  await until(()=>service.workspace.editorDrafts().length===0,'saved form acknowledged');
});

test('compilation choice survives source form draft recovery',async t=>{
  const {open,service}=setup(t),dom=open();click(dom,'[data-tab="sources"]');click(dom,'#newSource');
  const check=dom.window.document.querySelector<HTMLInputElement>('[data-field="compileImported"]')!;check.checked=true;check.dispatchEvent(new dom.window.Event('change',{bubbles:true}));
  input(dom,'[data-field="text"]','recover this group');await until(()=>service.workspace.editorDrafts().some(draft=>draft.key==='source:new'&&draft.fields.text==='recover this group'),'source draft saved before reopen');
  const reopened=open();await until(()=>reopened.window.document.querySelector('[data-action="restoreEditorDraft"][data-key="source:new"]'),'source draft exists');click(reopened,'[data-action="restoreEditorDraft"][data-key="source:new"]');
  await until(()=>reopened.window.document.querySelector<HTMLTextAreaElement>('[data-field="text"]')?.value==='recover this group','draft form restored');
  assert.equal(reopened.window.document.querySelector<HTMLInputElement>('[data-field="compileImported"]')!.checked,true);
});

test('a configured model does not turn on compilation when automatic compilation is disabled',async t=>{
  const {open,commands,service}=setup(t);commands.set('status',()=>({...service.status(),ready:true}));const dom=open();
  await until(()=>dom.window.document.querySelector<HTMLElement>('#setupGuide')?.hidden,'configured model shown');click(dom,'[data-tab="sources"]');click(dom,'#newSource');
  assert.equal(dom.window.document.querySelector<HTMLInputElement>('[data-field="compileImported"]')!.checked,false,'model readiness must not override the user automation preference');
});

test('a failed ZIP upload keeps the original draft and retries into the same source',async t=>{
  const {open,store,commands}=setup(t),dom=open(),original=commands.get('source_file_chunk')!;let fail=true;
  commands.set('source_file_chunk',params=>{if(fail){fail=false;throw new Error('temporary write failure');}return original(params);});
  click(dom,'[data-tab="sources"]');click(dom,'#newSource');input(dom,'[data-field="text"]','补充信息');
  chooseMaterials(dom,[{name:'one.zip',text:zipSync({'dir/one.md':Buffer.from('first')})}]);click(dom,'[data-action="startImport"]');
  await until(()=>dom.window.document.querySelector('#retryImportGroup'),'group failure shown');
  const source=store.listSources()[0];assert.equal(source.staging,true);assert.equal(source.parts,undefined);assert.equal(store.listDrafts().length,0);
  click(dom,'[data-action="retryImports"]');await until(()=>store.listSources().length===1&&!store.listSources()[0].staging,'same group completed');
  const saved=store.listSources()[0];assert.equal(saved.id,source.id);assert.equal(saved.parts!.length,2);
});

test('trash permanent deletion and emptying require confirmation and update the visible list', async t => {
  const { service, commands, open } = setup(t);
  for (const slug of ['one', 'two']) { await service.savePage({ slug, title: slug, body: slug }); await service.deletePage(slug); }
  const trash = () => commands.get('trash')!({}) as Promise<unknown[]>;
  const dom = open(); click(dom, '[data-tab="trash"]');
  await until(() => dom.window.document.querySelectorAll('[data-action="purgeTrash"]').length === 2, 'trash loaded');
  click(dom, '[data-action="purgeTrash"]'); await until(() => dom.window.document.querySelector('[role="dialog"]'), 'permanent delete decision');
  assert.equal((await trash()).length, 2); click(dom, '[data-action="dialogCancel"]'); await settle();
  assert.equal((await trash()).length, 2);
  click(dom, '[data-action="purgeTrash"]'); await until(() => dom.window.document.querySelector('[data-action="dialogAccept"]'), 'second decision'); click(dom, '[data-action="dialogAccept"]');
  await until(() => dom.window.document.querySelectorAll('[data-action="purgeTrash"]').length === 1, 'single item removed');
  click(dom, '[data-action="clearTrash"]'); await until(() => dom.window.document.querySelector('[data-action="dialogAccept"]'), 'empty trash decision');
  assert.equal((await trash()).length, 1); click(dom, '[data-action="dialogAccept"]');
  await until(() => dom.window.document.querySelector('#trashView')!.textContent?.includes('回收站为空'), 'trash now empty');
  assert.equal((await trash()).length, 0);
});

test('review record deletion discards review editors without deleting its published page or source', async t => {
  const { service, store, open } = setup(t);
  const source = await service.addSource({ title: 'review source', text: 'original body' });
  await service.savePage({ slug: 'published', body: 'published body' });
  const draft: WikiDraft = { id: 'delete-review', sourceId: source.id, sourceTitle: 'review source', createdAt: new Date().toISOString(), status: 'pending', model: 'local', summary: '', pages: [], contradictions: [], feedback: [] };
  store.saveDraft(draft); const dom = open(); click(dom, '[data-tab="review"]');
  await until(() => dom.window.document.querySelector('[data-action="openDraft"]'), 'review list'); click(dom, '[data-action="openDraft"]');
  await until(() => dom.window.document.querySelector('[data-action="deleteDraft"]'), 'review opened');
  input(dom, '#draftView [data-field="feedback"]', 'last unsaved review');
  await until(() => service.workspace.editorDrafts().some(item => item.key === 'review:delete-review'), 'review editor persisted');
  click(dom, '[data-action="deleteDraft"]'); await until(() => dom.window.document.querySelector('[role="dialog"]'), 'review delete decision');
  click(dom, '[data-action="dialogCancel"]'); await settle(); assert.ok(store.getDraft(draft.id));
  click(dom, '[data-action="deleteDraft"]'); await until(() => dom.window.document.querySelector('[data-action="dialogAccept"]'), 'delete confirmed'); click(dom, '[data-action="dialogAccept"]');
  await until(() => !store.getDraft(draft.id) && !dom.window.document.querySelector('[data-action="openDraft"]'), 'record and list removed');
  assert.equal(service.workspace.editorDrafts().length, 0); assert.equal(store.getPage('published')!.body, 'published body'); assert.equal(store.getSource(source.id)!.text, 'original body');
});

test('capture panel shows actual inbox state and preserves recoverable session errors', async t => {
  const { commands, open } = setup(t); let fail = false, scans = 0;
  const rows = [{ id: 'capture-1', title: 'complete conversation', projectName: 'workspace', projectPath: '/example/workspace', kind: 'acp' }];
  commands.set('list_capture_sessions', () => { if (fail) throw new Error('session backend unavailable'); return rows; });
  commands.set('inbox_status', () => ({ dir: '/example/wiki/raw/inbox', importedDir: '/example/wiki/raw/inbox/imported', failedDir: '/example/wiki/raw/inbox/failed', watching: true, pending: ['next.md'], archived: 2, failed: ['bad.pdf'], failedCount: 1, errors: [{ name: 'bad.pdf', message: 'invalid PDF' }], autoCompile: true, modelReady: false }));
  commands.set('scan_inbox', () => { scans++; return {}; });
  const dom = open(); click(dom, '[data-tab="sources"]'); click(dom, '[data-action="showCapture"]');
  await until(() => dom.window.document.querySelector<HTMLInputElement>('#inboxPath')?.value === '/example/wiki/raw/inbox', 'real inbox path shown');
  assert.match(dom.window.document.querySelector('#inboxPanel')!.textContent!, /正在监听.*待处理 1.*已归档 2.*失败 1/s);
  assert.match(dom.window.document.querySelector('#inboxPanel')!.textContent!, /invalid PDF/);
  assert.match(dom.window.document.querySelector('#inboxPanel')!.textContent!, /模型未配置/);
  const pathInput = dom.window.document.querySelector<HTMLInputElement>('#inboxPath')!;
  pathInput.focus(); pathInput.setSelectionRange(0, 12);
  click(dom, '[data-action="scanInbox"]'); await until(() => scans === 1, 'manual scan invoked'); await settle();
  assert.equal(dom.window.document.querySelector('#inboxPath'), pathInput, 'unchanged polling must preserve the directory input');
  assert.equal(pathInput.selectionEnd, 12, 'copy selection survives status refresh');
  fail = true; click(dom, '[data-action="refreshSessions"]');
  await until(() => dom.window.document.querySelector('#captureStatus')!.textContent?.includes('session backend unavailable'), 'failure visible rather than empty list');
  assert.equal(dom.window.document.querySelectorAll('[data-field="session"] option').length, 1, 'last usable sessions retained');
  fail = false; click(dom, '[data-action="refreshSessions"]');
  await until(() => dom.window.document.querySelector('#captureStatus')!.textContent?.includes('1 个会话'), 'retry recovered');
  const inboxStatus = commands.get('inbox_status')!;
  commands.set('inbox_status', () => { throw new Error('inbox offline'); });
  click(dom, '[data-action="refreshCollection"]');
  await until(() => dom.window.document.querySelector('#inboxPanel [role="alert"]')?.textContent?.includes('inbox offline'), 'inbox error visible');
  commands.set('inbox_status', inboxStatus); click(dom, '[data-action="refreshCollection"]');
  await until(() => dom.window.document.querySelector('#inboxPath'), 'unchanged inbox state renders again after recovery');
});

test('typing during a slow page save preserves the next draft and advances only its own conflict baseline', async t => {
  const { service, store, commands, open } = setup(t);
  await service.savePage({ slug: 'notes', title: 'notes', body: 'original' });
  const save = commands.get('save_page')!; let finish!: () => Promise<void>, calls = 0;
  commands.set('save_page', params => new Promise(resolve => { calls++; finish = async () => { resolve(await save(params)); }; }));
  const dom = open(); await until(() => dom.window.document.querySelector('[data-action="editPage"]'), 'page loaded');
  click(dom, '[data-action="editPage"]'); await until(() => dom.window.document.querySelector('[data-field="body"]'), 'editor loaded');
  input(dom, '#pageView [data-field="body"]', 'submitted text'); click(dom, '[data-action="savePage"]');
  await until(() => finish, 'save pending'); click(dom, '[data-action="savePage"]');
  input(dom, '#pageView [data-field="body"]', 'text typed after submission');
  await finish(); await settle();
  assert.equal(calls, 1, 'a pending save must not submit twice');
  assert.equal(store.getPage('notes')!.body, 'submitted text');
  assert.equal(service.workspace.editorDrafts().find(draft => draft.key === 'page:notes')?.fields.body, 'text typed after submission');
  assert.equal(dom.window.document.querySelector<HTMLTextAreaElement>('#pageView [data-field="body"]')?.value, 'text typed after submission');
  commands.set('save_page', save); click(dom, '[data-action="savePage"]');
  await until(() => store.getPage('notes')!.body === 'text typed after submission', 'next save uses the acknowledged version');
});

test('a late page save never selects the former page after the reader opens another one', async t => {
  const { service, commands, open } = setup(t);
  await service.savePage({ slug: 'one', title: 'one', body: 'first' }); await service.savePage({ slug: 'two', title: 'two', body: 'second' });
  const save = commands.get('save_page')!; let finish!: () => Promise<void>;
  commands.set('save_page', params => new Promise(resolve => { finish = async () => { resolve(await save(params)); }; }));
  const dom = open(); await until(() => dom.window.document.querySelector('#pageList [data-slug="one"]'), 'pages loaded');
  click(dom, '#pageList [data-slug="one"]'); await until(() => dom.window.document.querySelector('#pageView h2')?.textContent === 'one', 'first page loaded');
  click(dom, '[data-action="editPage"]'); await until(() => dom.window.document.querySelector('[data-field="body"]'), 'editor loaded');
  input(dom, '#pageView [data-field="body"]', 'saved first'); click(dom, '[data-action="savePage"]'); await until(() => finish, 'save pending');
  click(dom, '#pageList [data-slug="two"]'); await until(() => dom.window.document.querySelector('#pageView h2')?.textContent === 'two', 'second page loaded');
  await finish(); await settle();
  assert.equal(dom.window.document.querySelector('#pageView h2')?.textContent, 'two');
});

test('an answer completing in the background preserves the next question and the selected history entry', async t => {
  const { service, commands, open } = setup(t);
  const historical = { at: '2026-01-01T00:00:00.000Z', question: '历史问题', answer: '历史回答', citations: [], evidence: [], pages: [], model: 'local' };
  service.workspace.saveAnswer(historical);
  let finish!: (task: unknown) => void;
  commands.set('ask', () => 'pending-question'); commands.set('task', () => new Promise(resolve => { finish = resolve; }));
  const dom = open(); click(dom, '.tabs [data-tab="ask"]');
  await until(() => dom.window.document.querySelector('[data-action="openAnswer"]'), 'history loaded');
  input(dom, '#question', '正在等待的问题'); click(dom, '#ask'); await until(() => finish, 'answer pending');
  input(dom, '#question', '刚输入的下一个问题'); click(dom, '[data-action="openAnswer"]');
  await until(() => dom.window.document.querySelector('#answerView')!.textContent!.includes('历史回答'), 'history selected');
  finish({ id: 'pending-question', status: 'done', kind: 'ask', result: { ...historical, at: '2026-01-02T00:00:00.000Z', question: '正在等待的问题', answer: '新的回答' } });
  await settle();
  assert.equal(dom.window.document.querySelector<HTMLTextAreaElement>('#question')!.value, '刚输入的下一个问题');
  assert.equal(service.workspace.editorDrafts().find(draft => draft.key === 'question')?.fields.question, '刚输入的下一个问题');
  assert.ok(dom.window.document.querySelector('#answerView')!.textContent!.includes('历史回答'));
});

test('late full-text search results cannot replace a newer query', async t => {
  const { service, commands, open } = setup(t);
  await service.savePage({ slug: 'old', title: 'old', body: 'old needle' }); await service.savePage({ slug: 'new', title: 'new', body: 'new needle' });
  const list = commands.get('list_pages')!; let finish!: () => Promise<void>;
  commands.set('list_pages', params => params.query === 'old needle' ? new Promise(resolve => { finish = async () => { resolve(await list(params)); }; }) : list(params));
  const dom = open(); await until(() => dom.window.document.querySelectorAll('#pageList .item').length === 2, 'pages loaded');
  input(dom, '#pageSearch', 'old needle'); await until(() => finish, 'first query pending');
  input(dom, '#pageSearch', 'new needle'); await until(() => dom.window.document.querySelectorAll('#pageList .item').length === 1 && dom.window.document.querySelector('#pageList [data-slug="new"]'), 'second query applied');
  await finish(); await settle();
  assert.ok(dom.window.document.querySelector('#pageList [data-slug="new"]'));
  assert.equal(dom.window.document.querySelector('#pageList [data-slug="old"]'), null);
});

test('repeated delete clicks share one confirmation and one mutation', async t => {
  const { service, commands, open } = setup(t); await service.savePage({ slug: 'notes', title: 'notes', body: 'important' });
  let inspections = 0, deletions = 0; const pending: ((value: unknown) => void)[] = [], remove = commands.get('delete_page')!;
  commands.set('delete_impact', () => { inspections++; return new Promise(resolve => pending.push(resolve)); });
  commands.set('delete_page', params => { deletions++; return remove(params); });
  const dom = open(); await until(() => dom.window.document.querySelector('[data-action="deletePage"]'), 'page loaded');
  click(dom, '[data-action="deletePage"]'); click(dom, '[data-action="deletePage"]'); await until(() => pending.length, 'impact inspection');
  pending.forEach(resolve => resolve({ pages: [] })); await until(() => dom.window.document.querySelector('[data-action="dialogAccept"]'), 'confirmation');
  click(dom, '[data-action="dialogAccept"]'); await until(() => deletions, 'delete acknowledged');
  assert.equal(inspections, 1); assert.equal(deletions, 1);
});

test('a slow source save preserves subsequent edits and never pulls the reader away from another tab', async t => {
  const { service, commands, open } = setup(t), finalize = commands.get('finalize_source')!;
  let finish!: () => Promise<void>;
  commands.set('finalize_source', params => new Promise(resolve => { finish = async () => { resolve(await finalize(params)); }; }));
  const dom = open(); click(dom, '.tabs [data-tab="sources"]'); click(dom, '#newSource');
  input(dom, '#sourceView [data-field="title"]', 'first source'); input(dom, '#sourceView [data-field="text"]', 'submitted source');
  click(dom, '[data-action="startImport"]'); await until(() => finish, 'source save pending');
  input(dom, '#sourceView [data-field="text"]', 'additional source text'); click(dom, '.tabs [data-tab="skills"]');
  await finish(); await settle();
  assert.equal(dom.window.document.querySelector('.panel.active')?.getAttribute('data-panel'), 'skills');
  assert.equal(service.listSources()[0].text, 'submitted source');
  assert.equal(service.workspace.editorDrafts().find(draft => draft.key === 'source:new')?.fields.text, 'additional source text');
});

test('new Skill saves retain subsequent input and keep the saved Skill open', async t => {
  const { commands, open, service } = setup(t), save = commands.get('save_skill')!; let finish!: () => Promise<void>;
  commands.set('save_skill', params => new Promise(resolve => { finish = async () => { resolve(await save(params)); }; }));
  const dom = open(); click(dom, '.tabs [data-tab="skills"]'); click(dom, '#newSkill');
  input(dom, '#skillView [data-field="name"]', 'slow-skill'); input(dom, '#skillView [data-field="description"]', 'A custom instruction'); input(dom, '#skillView [data-field="body"]', 'submitted skill');
  click(dom, '[data-action="saveSkill"]'); await until(() => finish, 'Skill save pending');
  input(dom, '#skillView [data-field="body"]', 'new instructions'); await finish();
  await until(() => dom.window.document.querySelector<HTMLInputElement>('#skillView [data-field="name"]')?.readOnly, 'saved Skill remains open');
  assert.equal(dom.window.document.querySelector<HTMLTextAreaElement>('#skillView [data-field="body"]')?.value, 'new instructions');
  assert.equal(service.workspace.editorDrafts().find(draft => draft.key === 'skill:slow-skill')?.fields.body, 'new instructions');
});

test('late Schema loading cannot replace an intentionally cleared draft', async t => {
  const { commands, open } = setup(t); let finish!: (value: unknown) => void;
  commands.set('schema', () => new Promise(resolve => { finish = resolve; }));
  const dom = open(); await until(() => dom.window.document.querySelector('#statusText')?.textContent?.includes('尚未完成模型配置'), 'status loaded');
  click(dom, '.tabs [data-tab="settings"]'); await until(() => finish, 'Schema read pending');
  input(dom, '#settingsView [data-field="schema"]', 'temporary'); input(dom, '#settingsView [data-field="schema"]', '');
  finish('original Schema must not overwrite the empty draft'); await settle();
  assert.equal(dom.window.document.querySelector<HTMLTextAreaElement>('#settingsView [data-field="schema"]')!.value, '');
});

test('Schema editing continues to autosave after a successful manual save', async t => {
  const { service, open } = setup(t), dom = open();
  await until(() => dom.window.document.querySelector('#statusText')?.textContent?.includes('尚未完成模型配置'), 'view ready');
  click(dom, '.tabs [data-tab="settings"]');
  await until(() => dom.window.document.querySelector<HTMLTextAreaElement>('#settingsView [data-field="schema"]')?.value, 'Schema loaded');
  input(dom, '#settingsView [data-field="schema"]', 'saved Schema'); click(dom, '[data-action="saveSchema"]');
  await until(() => (dom.window as unknown as { __wikiNotices: string[] }).__wikiNotices.some(message => message.includes('知识库约定已保存')), 'save acknowledged');
  const resultActions = dom.window.document.querySelector<HTMLElement>('#uxNotice')!;
  assert.equal(resultActions.hidden, true);
  assert.equal(resultActions.textContent, '', 'message-only feedback stays in host notifications');
  assert.equal(dom.window.getComputedStyle(resultActions).display, 'none', 'hidden result controls must not leave a visible toolbar');
  assert.equal(service.workspace.editorDrafts().some(draft => draft.key === 'schema'), false);
  input(dom, '#settingsView [data-field="schema"]', 'the next unsaved change');
  await until(() => service.workspace.editorDrafts().find(draft => draft.key === 'schema')?.fields.schema === 'the next unsaved change', 'autosave remains attached after save');
});

test('full snapshot restore flushes pending drafts and never resurrects pre-restore editors', async t => {
  const { service, commands, open } = setup(t);
  const original = service.workspace.importBackup(service.workspace.backup(), true).rollback;
  const save = commands.get('save_editor_draft')!, restore = commands.get('restore_backup')!;
  let release!: () => void, restores = 0;
  const pending = new Promise<void>(resolve => { release = resolve; });
  commands.set('save_editor_draft', params => pending.then(() => save(params)));
  commands.set('restore_backup', params => { restores++; return restore(params); });
  const dom = open(); await until(() => dom.window.document.querySelector('#statusText')?.textContent?.includes('尚未完成模型配置'), 'view ready');
  click(dom, '#newPage'); input(dom, '#pageView [data-field="body"]', 'last unsaved input before restoring');
  click(dom, '.tabs [data-tab="settings"]');
  await until(() => dom.window.document.querySelector('[data-action="restoreBackup"][data-name="' + original + '"]'), 'snapshot action');
  click(dom, '[data-action="restoreBackup"][data-name="' + original + '"]');
  await until(() => dom.window.document.querySelector('[data-action="dialogAccept"]'), 'restore confirmation'); click(dom, '[data-action="dialogAccept"]');
  await settle(); assert.equal(restores, 0, 'restore waits for pending draft writes');
  release(); await until(() => (dom.window as unknown as { __wikiNotices: string[] }).__wikiNotices.some(message => message.includes('完整快照已恢复')), 'snapshot restored');
  assert.equal(service.workspace.editorDrafts().length, 0);
  click(dom, '.tabs [data-tab="wiki"]'); click(dom, '.tabs [data-tab="tasks"]'); await settle();
  assert.equal(service.workspace.editorDrafts().length, 0, 'old mounted editors cannot write the removed draft back');
  const undo = service.workspace.rollbackBackups().find(name => name !== original)!;
  service.workspace.restoreRollback(undo);
  assert.equal(service.workspace.editorDrafts().find(draft => draft.key === 'page:new')!.fields.body, 'last unsaved input before restoring', 'the automatic undo snapshot contains the flushed draft');
});

test('page drafts survive tab switches and closing the view, retaining their original conflict baseline', async t => {
  const { store, service, open } = setup(t); await service.savePage({ slug: 'notes', title: 'notes', body: 'stored body' });
  const dom = open(); t.after(() => dom.window.close());
  await until(() => dom.window.document.querySelector('[data-action="editPage"]'), 'page loaded');
  click(dom, '[data-action="editPage"]'); await until(() => dom.window.document.querySelector('[data-field="body"]'), 'edit page');
  input(dom, '#pageView [data-field="body"]', '未提交的最后一行');
  await until(() => service.workspace.editorDrafts().length, 'draft persisted');
  const shelf = dom.window.document.querySelector<HTMLDetailsElement>('#draftShelf details')!;
  shelf.open = true;
  const recover = shelf.querySelector<HTMLButtonElement>('[data-action="restoreEditorDraft"]')!;
  recover.focus();
  input(dom, '#pageView [data-field="body"]', '未提交的最后一行');
  assert.equal(dom.window.document.querySelector('#draftShelf details'), shelf, 'saving keeps the recovery shelf mounted');
  assert.equal(shelf.open, true, 'saving another keystroke keeps the recovery shelf expanded');
  assert.equal(dom.window.document.activeElement, recover, 'saving keeps focus on the recovery action');
  click(dom, '[data-tab="skills"]'); click(dom, '[data-tab="wiki"]');
  await until(() => dom.window.document.querySelector<HTMLTextAreaElement>('#pageView [data-field="body"]')?.value === '未提交的最后一行', 'tab switch retains text');
  dom.window.close();
  const external = store.getPage('notes')!; external.body = 'external update'; store.savePage(external);
  const reopened = open(); t.after(() => reopened.window.close());
  await until(() => reopened.window.document.querySelector('[data-action="restoreEditorDraft"]'), 'draft recovery entry');
  click(reopened, '[data-action="restoreEditorDraft"]');
  await until(() => reopened.window.document.querySelector<HTMLTextAreaElement>('#pageView [data-field="body"]')?.value === '未提交的最后一行', 'reopen retains text');
  click(reopened, '#pageView [data-action="savePage"]');
  await until(() => reopened.window.document.querySelector('#error')!.textContent?.includes('页面已变化'), 'stale baseline is rejected');
  assert.equal(store.getPage('notes')!.body, 'external update');
});

test('delete requires an explicit decision and recovery is available from the same view', async t => {
  const { store, service, open } = setup(t); await service.savePage({ slug: 'notes', title: 'notes', body: 'important' });
  const dom = open(); t.after(() => dom.window.close());
  await until(() => dom.window.document.querySelector('[data-action="deletePage"]'), 'page loaded');
  click(dom, '[data-action="deletePage"]'); await until(() => dom.window.document.querySelector('[role="dialog"]'), 'delete confirmation');
  assert.ok(store.getPage('notes')); click(dom, '[data-action="dialogCancel"]'); assert.ok(store.getPage('notes'));
  await until(() => !dom.window.document.querySelector<HTMLButtonElement>('[data-action="deletePage"]')!.disabled, 'delete available after cancellation');
  click(dom, '[data-action="deletePage"]'); await until(() => dom.window.document.querySelector('[data-action="dialogAccept"]'), 'second confirmation'); click(dom, '[data-action="dialogAccept"]');
  await until(() => !store.getPage('notes'), 'page moved to trash'); click(dom, '[data-tab="trash"]');
  await until(() => dom.window.document.querySelector('[data-action="restoreTrash"]'), 'recovery entry'); click(dom, '[data-action="restoreTrash"]');
  await until(() => store.getPage('notes'), 'page restored'); assert.equal(store.getPage('notes')!.body, 'important');
});

test('saving a source clears its recovery draft even when model compilation is unavailable', async t => {
  const { service, open } = setup(t), dom = open();
  click(dom, '[data-tab="sources"]'); click(dom, '#newSource');
  input(dom, '#sourceView [data-field="title"]', '已保存的素材');
  input(dom, '#sourceView [data-field="text"]', '已经保存的正文不应该再次恢复成未保存草稿。');
  await until(() => service.workspace.editorDrafts().some(draft => draft.key === 'source:new'), 'source draft persisted');
  click(dom, '#sourceView [data-action="startImport"]');
  await until(() => service.listSources().some(source => source.title === '已保存的素材'), 'source saved');
  await until(() => !service.workspace.editorDrafts().some(draft => draft.key === 'source:new'), 'saved draft cleared');
  click(dom, '#newSource');
  assert.equal(dom.window.document.querySelector<HTMLTextAreaElement>('#sourceView [data-field="text"]')!.value, '', 'the next source starts empty');
});

test('manual material entry uploads the entire large Unicode text through bounded transport chunks', async t => {
  const { commands, service, open } = setup(t), append = commands.get('source_text_chunk')!; let chunks = 0;
  commands.set('source_text_chunk', params => { chunks++; assert.ok(Buffer.from(String(params.base64), 'base64').length <= 36 * 1024); return append(params); });
  const dom = open(); click(dom, '.tabs [data-tab="sources"]'); click(dom, '#newSource');
  const text = '第一行\n' + '中'.repeat(240000) + '\n完整末尾';
  input(dom, '#sourceView [data-field="title"]', '完整长素材'); input(dom, '#sourceView [data-field="text"]', text);
  assert.equal(dom.window.document.querySelector<HTMLTextAreaElement>('#sourceView [data-field="text"]')!.hasAttribute('maxlength'), false);
  click(dom, '[data-action="startImport"]');
  await until(() => service.listSources().length > 0, 'large material saved');
  assert.equal(service.listSources()[0].text, text); assert.ok(chunks > 10);
});

test('capture selector includes every session and exposes workspace, title and full IDs', async t => {
  const { commands, open } = setup(t);
  const sessions = Array.from({ length: 63 }, (_, index) => ({ id: 'session-' + index, title: '会话名称 ' + index, projectId: index < 30 ? 'workspace-a' : 'workspace-b', projectName: index < 30 ? '研发工作区' : '测试工作区', projectPath: '/example/' + (index < 30 ? 'a' : 'b'), nativeSessionId: 'native-' + index, agentName: 'Agent', kind: 'history', status: 'idle' }));
  commands.set('list_capture_sessions', params => sessions.slice(Number(params.offset ?? 0), Number(params.offset ?? 0) + Number(params.limit ?? 50)));
  const dom = open(); await until(() => dom.window.document.querySelector('#pageList')!.textContent!.includes('暂无页面'), 'initial data loaded');
  click(dom, '.tabs [data-tab="sources"]'); click(dom, '[data-action="showCapture"]');
  await until(() => dom.window.document.querySelectorAll('[data-field="session"] option').length === 63, 'all session pages loaded');
  assert.equal(dom.window.document.querySelectorAll('[data-field="session"] option').length, 63);
  assert.equal(dom.window.document.querySelectorAll('[data-field="session"] optgroup').length, 2);
  input(dom, '#captureQuery', 'native-62');
  assert.equal(dom.window.document.querySelectorAll('[data-field="session"] option').length, 1);
  const detail = dom.window.document.querySelector('#captureSelection')!.textContent!;
  for (const value of ['测试工作区', '会话名称 62', 'session-62', 'native-62']) assert.ok(detail.includes(value), value);
});

test('body search and question history paginate beyond their previous sidebar limits', async t => {
  const { service, commands, open } = setup(t);
  for (let i = 0; i < 28; i++) await service.savePage({ slug: 'page-' + i, title: 'page ' + i, body: i === 27 ? 'only-body-needle' : 'body' });
  const meta = service.store.meta(); meta.answers = Array.from({ length: 12 }, (_, i) => ({ at: new Date(Date.now() + i * 1000).toISOString(), question: 'question ' + i, answer: 'answer', citations: [], evidence: [], pages: [], model: 'local' })); service.store.saveMeta(meta);
  assert.equal((await commands.get('answers')!({ limit: 25 }) as unknown[]).length, 12);
  const dom = open(); t.after(() => dom.window.close()); await until(() => dom.window.document.querySelectorAll('#pageList .item').length === 25, 'first page');
  click(dom, '[data-action="pageNext"][data-kind="pages"]'); await until(() => dom.window.document.querySelectorAll('#pageList .item').length === 3, 'next page');
  input(dom, '#pageSearch', 'only-body-needle');
  await until(() => dom.window.document.querySelectorAll('#pageList .item').length === 1, 'full-text match');
  assert.ok(dom.window.document.querySelector('#pageList')!.textContent!.includes('page 27'));
  click(dom, '[data-tab="ask"]'); await until(() => dom.window.document.querySelectorAll('#answerList .item').length === 12, 'full available question history');
});

test('PDF selection waits for import and cancellation reaches the in-flight upload', async t => {
  const { commands, open, service } = setup(t); let starts = 0, cancellations = 0, finish!: () => void;
  commands.set('source_file_start', async () => { starts++; return { id: 'upload' }; });
  commands.set('source_file_chunk', () => new Promise((_resolve, reject) => { finish = () => reject(new Error('已取消')); }));
  commands.set('cancel_transfer', async () => { cancellations++; return true; });
  const dom = open(); t.after(() => dom.window.close()); click(dom, '[data-tab="sources"]'); click(dom, '#newSource');
  const input = dom.window.document.querySelector<HTMLInputElement>('[data-field="sourceFile"]')!;
  Object.defineProperty(input, 'files', { value: [{ name: 'paper.pdf', size: 1, slice: () => ({ arrayBuffer: async () => new Uint8Array([1]).buffer }) }] });
  input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  assert.equal(starts, 0, 'selecting a file has no upload/model side effects'); click(dom, '[data-action="startImport"]');
  await until(() => finish, 'upload running'); click(dom, '[data-action="cancelImport"]'); await until(() => cancellations, 'cancel delivered'); finish();
  await until(() => dom.window.document.querySelector('#importProgress')!.textContent!.includes('取消'), 'cancel status visible');
  assert.equal(service.listSources().length, 0);
});

test('evidence opens the matching late passage instead of only the source beginning', async t => {
  const { service, open } = setup(t), quote = '位于长素材末尾的唯一逐字引文';
  const source = await service.addSource({ title: 'long source', text: '开头内容'.repeat(10000) + quote });
  await service.savePage({ slug: 'evidence', title: 'evidence', body: 'compiled', evidence: [{ sourceId: source.id, quote }] });
  const dom = open(); t.after(() => dom.window.close());
  await until(() => dom.window.document.querySelector('[data-action="openSource"][data-quote]'), 'evidence action');
  click(dom, '[data-action="openSource"][data-quote]');
  await until(() => dom.window.document.querySelector('#sourceText mark'), 'quote highlighted');
  assert.equal(dom.window.document.querySelector('#sourceText mark')!.textContent, quote);
  assert.ok(Number(dom.window.document.querySelector('#sourceTextPager')!.textContent!.match(/显示 (\d+)/)![1]) > 12000);
});

test('a protected page can be explicitly reviewed, merged and published with visible counts', async t => {
  const { service, store, open } = setup(t);
  const original = await service.savePage({ slug: 'reviewed', title: 'reviewed', body: 'original human page' });
  const draft: WikiDraft = { id: 'ui-review', sourceId: null, sourceTitle: 'Review this', createdAt: new Date().toISOString(), model: 'local', summary: '', contradictions: [], feedback: [], status: 'pending', pages: [{ slug: 'reviewed', title: 'reviewed', body: 'proposal', kind: 'note', summary: '', tags: [], sources: [], evidence: [], previous: pageToDocument(original), action: 'skip' }] };
  store.saveDraft(draft);
  const dom = open(); t.after(() => dom.window.close()); click(dom, '[data-tab="review"]');
  await until(() => dom.window.document.querySelector('[data-action="openDraft"]'), 'draft list'); click(dom, '[data-action="openDraft"]');
  await until(() => dom.window.document.querySelector('[data-action="draftPage"]'), 'draft page'); click(dom, '[data-action="draftPage"]');
  await until(() => dom.window.document.querySelector('#reviewEditor textarea'), 'page editor');
  input(dom, '#reviewEditor [data-field="draftBody"]', 'approved merged text');
  dom.window.document.querySelector<HTMLInputElement>('#reviewEditor [data-field="merge"]')!.checked = true;
  click(dom, '[data-action="saveDraftPage"]'); await until(() => dom.window.document.querySelector('[data-action="dialogAccept"]'), 'merge decision'); click(dom, '[data-action="dialogAccept"]');
  await until(() => store.getDraft('ui-review')!.pages[0].allowHumanMerge, 'review saved');
  click(dom, '[data-action="approveDraft"]');
  await until(() => store.getPage('reviewed')!.body === 'approved merged text', 'published');
  await until(() => (dom.window as unknown as { __wikiNotices: string[] }).__wikiNotices.some(message => message.includes('发布 1 页，跳过 0 页')), 'publish result visible');
});


test('Wiki results notify the host once and retain only a result action in the content area', async t => {
  const { service, commands, open } = setup(t);
  const source = await service.addSource({ title: '完整会话', text: 'the complete original conversation' });
  commands.set('capture_session_start', () => 'notification-capture');
  commands.set('list_capture_sessions', () => [{ id: 'session-one', title: '完整会话', projectName: '项目', projectPath: '/project', kind: 'acp' }]);
  commands.set('task', () => ({ id: 'notification-capture', status: 'done', kind: 'capture', result: { id: source.id, events: 12, skipped: false } }));
  const dom = open(); await until(() => dom.window.document.querySelector('#sourceList')?.textContent?.includes('完整会话'), 'initial source list loaded');
  click(dom, '[data-tab="sources"]'); click(dom, '[data-action="showCapture"]');
  await until(() => dom.window.document.querySelector('[data-field="session"] option[value="session-one"]'), 'capture session loaded');
  input(dom, '[data-field="session"]', 'session-one'); click(dom, '[data-action="captureSession"]');
  await until(() => dom.window.document.querySelector('#uxNotice [data-action="openSource"]'), 'capture result action');
  const notices = (dom.window as unknown as { __wikiNotices: string[] }).__wikiNotices;
  assert.equal(notices.filter(message => message.includes('任务已完成') || message.includes('条记录')).length, 1, 'completion is sent once through the host bridge');
  const toolbar = dom.window.document.querySelector<HTMLElement>('#uxNotice')!;
  assert.equal(toolbar.getAttribute('role'), 'toolbar');
  assert.equal(toolbar.textContent, '查看素材', 'no separate message banner remains');
  click(dom, '#uxNotice [data-action="openSource"]');
  await until(() => dom.window.document.querySelector('#sourceText')?.textContent?.includes('the complete original conversation'), 'result action opens original material');
});

test('task history filters records and supports confirmed single and bulk removal', async t => {
  const base = { kind: 'lint', progress: '', startedAt: '2026-01-01T00:00:00Z' } as const;
  const { open, service } = setup(t, [
    { ...base, id: 'history-failed', label: '失败的体检', status: 'failed', retry: { action: 'lint', params: {} } },
    { ...base, id: 'history-done', label: '完成的体检', status: 'done' },
  ]);
  const dom = open(), document = dom.window.document;
  click(dom, '[data-tab="tasks"]');
  await until(() => document.querySelectorAll('[data-action="deleteTask"]').length === 2, 'both history rows visible');
  const filter = document.querySelector<HTMLSelectElement>('#taskFilter')!;
  filter.value = 'failed'; filter.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await until(() => document.querySelectorAll('[data-action="deleteTask"]').length === 1 && document.querySelector('[data-action="retryTask"]'), 'failed filter matches one retryable task');
  click(dom, '[data-action="deleteTask"]');
  await until(() => document.querySelector('[data-action="dialogCancel"]'), 'single delete confirmed');
  click(dom, '[data-action="dialogCancel"]');
  assert.equal(service.workspace.taskRecords().length, 2);
  await until(() => !document.querySelector<HTMLButtonElement>('[data-action="deleteTask"]')!.disabled, 'delete button available after dismissal');
  click(dom, '[data-action="deleteTask"]');
  await until(() => document.querySelector('[data-action="dialogAccept"]'), 'single delete reopened');
  click(dom, '[data-action="dialogAccept"]');
  await until(() => document.querySelector('#taskView')?.textContent?.includes('暂无任务'), 'filtered page refreshes after deletion');
  assert.deepEqual(service.workspace.taskRecords().map(task => task.id), ['history-done']);
  click(dom, '[data-action="clearTaskHistory"]');
  await until(() => document.querySelector('[data-action="dialogAccept"]'), 'bulk clear confirmed');
  click(dom, '[data-action="dialogAccept"]');
  await until(() => service.workspace.taskRecords().length === 0, 'all completed history removed from storage');
});


test('image and text key controls persist separately and neither enters editor drafts',async t=>{
 const {store,service,open}=setup(t),dom=open();await service.setApiKey('text-key-example');click(dom,'[data-tab="settings"]');await until(()=>dom.window.document.querySelector('[data-field="visionApiKey"]'),'image credential control');
 input(dom,'[data-field="visionApiKey"]','vision-key-example');click(dom,'[data-action="setKey"][data-kind="vision"]');await until(()=>store.credentials().visionApiKey==='vision-key-example','image key saved');assert.equal(store.credentials().apiKey,'text-key-example');
 await until(()=>!dom.window.document.querySelector<HTMLInputElement>('[data-field="visionApiKey"]')!.value,'secret field cleared after save');
 assert.ok(!JSON.stringify(service.workspace.editorDrafts()).includes('key-example'));
 click(dom,'[data-action="clearKey"][data-kind="vision"]');await until(()=>!store.credentials().visionApiKey,'image key cleared');assert.equal(store.credentials().apiKey,'text-key-example');
});
