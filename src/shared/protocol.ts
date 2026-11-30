import { z } from 'zod';
import { skillReadRequestSchema } from './skills';
import {DEFAULT_COPY_EXCLUDES} from './isolated-workspaces';
import { agentSkillsSchema } from './skills';
import type { AppearanceMode } from './appearance';
import type { UiPalette } from './ui-palettes';
import { extensionRequestSchema, type ExtensionSnapshot, type ExtensionRequest } from './extensions';
import { acpConfigSchema, type AcpSnapshot, type AcpEvent, type AcpTerminal, type AcpNotice } from './acp';
import { ACP_STREAM_API_VERSION, acpFileAttachmentSchema, acpImageChunkSchema, acpMessageSchema, acpMcpServersSchema } from './acp-workbench';

const copyEntrySchema=z.object({hash:z.string().regex(/^[a-f0-9]{64}$/),size:z.number().int().min(0),mode:z.number().int().min(0).max(511)}).nullable();
const copyChangeSchema=z.object({path:z.string().min(1).max(1024),kind:z.enum(['added','modified','deleted','blocked']),before:copyEntrySchema,after:copyEntrySchema,conflict:z.boolean(),reason:z.string().max(2000).optional()}).strict();
const copyOptionsSchema=z.object({excludes:z.array(z.string().min(1).max(300)).max(128).default(DEFAULT_COPY_EXCLUDES),maxBytes:z.number().int().min(1024*1024).max(128*1024**3).default(8*1024**3),skipLinks:z.boolean().default(false)}).strict();
const copyRequestSchema=z.object({action:z.enum(['list','status','scan','create','reset','changes','preview','apply','export','delete','job','cancel']),projectId:z.string().uuid().optional(),workspaceId:z.string().regex(/^[a-f0-9]{32}$/).optional(),jobId:z.string().uuid().optional(),name:z.string().max(100).optional(),owner:z.string().max(200).optional(),options:copyOptionsSchema.default({excludes:DEFAULT_COPY_EXCLUDES,maxBytes:8*1024**3,skipLinks:false}),token:z.string().uuid().optional(),skipLinks:z.boolean().default(false),path:z.string().max(1024).optional(),changes:z.array(copyChangeSchema).min(1).max(32).optional(),offset:z.number().int().min(0).default(0),limit:z.number().int().min(1).max(50).default(50)}).strict().superRefine((value,ctx)=>{const missing=(key:string)=>ctx.addIssue({code:'custom',message:'缺少参数：'+key,path:[key]});if(['job','cancel'].includes(value.action)){if(!value.jobId)missing('jobId');}else if(value.action!=='list'){if(!value.projectId)missing('projectId');if(!value.workspaceId)missing('workspaceId');}if(['create','reset'].includes(value.action)&&!value.token)missing('token');if(value.action==='preview'&&!value.path)missing('path');if(value.action==='apply'&&!value.changes?.length)missing('changes');});
export const PROTOCOL_VERSION = 1;
export const API_VERSION = ACP_STREAM_API_VERSION;
export const DEFAULT_TERMINAL_LIMIT = 16;
export const TERMINAL_LIMIT_MAX = 128;
export const builtinAgentSchema = z.enum(['shell', 'codex', 'claude', 'opencode', 'pi', 'custom']);
export const agentSchema = z.union([builtinAgentSchema, z.string().regex(/^agent:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/)]);
export type Agent = z.infer<typeof agentSchema>;
export const terminalProfileSchema = z.enum(['auto', 'powershell', 'pwsh', 'cmd', 'bash', 'custom']);
const singleLine = z.string().max(4096).refine(value => !/[\r\n\x00]/.test(value), '须为单行文本');
export const terminalSchema = z.object({
  profile: terminalProfileSchema,
  executable: singleLine.default(''),
  args: z.array(singleLine).max(32).default([]),
}).strict();
export type TerminalConfig = z.infer<typeof terminalSchema>;
export const settingsSchema = z.object({
  terminal: terminalSchema,
  defaultAgent: agentSchema,
  defaultCommand: singleLine.default(''),
  fontSize: z.number().int().min(10).max(24),
  uiFontScale: z.number().min(0.85).max(1.3).default(1),
  maxActiveTerminals: z.number().int().min(1).max(TERMINAL_LIMIT_MAX).default(DEFAULT_TERMINAL_LIMIT),
  maxSshTerminals: z.number().int().min(1).max(TERMINAL_LIMIT_MAX).default(DEFAULT_TERMINAL_LIMIT),
}).strict();
export type Settings = z.infer<typeof settingsSchema>;
export const DEFAULT_SETTINGS: Settings = { terminal: { profile: 'auto', executable: '', args: [] }, defaultAgent: 'codex', defaultCommand: '', fontSize: 14, uiFontScale: 1, maxActiveTerminals: DEFAULT_TERMINAL_LIMIT, maxSshTerminals: DEFAULT_TERMINAL_LIMIT };
const id = z.uuid();
const title = z.string().trim().min(1).max(100);
export const agentDefinitionSchema = z.object({
  name: title,
  acp: acpConfigSchema.optional(),
  integration: z.enum(['codex', 'claude', 'opencode', 'pi']).optional(),
  skills: agentSkillsSchema.optional(),
  sourceId: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/).optional(),
  command: singleLine.refine(value => !!value.trim(), '请填写启动命令'),
  resumeCommand: singleLine.default('').transform(value => value.trim()).refine(value => !value.trim() || (value.includes('{sessionId}') && !/\{(?!sessionId\})/.test(value)), '恢复命令须包含 {sessionId}，且只支持此占位符'),
  plugin: z.object({ executable: singleLine.refine(value => !!value.trim(), '请填写插件程序'), args: z.array(singleLine).max(32).default([]), history: z.boolean(), resume: z.boolean(), list: z.boolean().optional(), runtime: z.enum(['node', 'executable']).optional(), sourceId: z.string().max(100).optional() }).strict().nullable().default(null),
}).strict();
export type AgentDefinitionConfig = z.infer<typeof agentDefinitionSchema>;
export interface AgentDefinition extends AgentDefinitionConfig { id: string }
export const isCustomAgent = (agent: string) => agent === 'custom' || agent.startsWith('agent:');
const size = { cols: z.number().int().min(20).max(300), rows: z.number().int().min(5).max(100) };
export const sshConnectionSchema = z.object({
  alias: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/, '别名只能包含字母、数字、点、横线和下划线'),
  hostname: z.string().trim().min(1).max(254).refine(value => !/[\s\x00-\x1f]/.test(value), '请输入主机名或 IP'),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().trim().min(1).max(256).refine(value => !/[\x00-\x1f]/.test(value)),
  authentication: z.enum(['password', 'key', 'agent']),
  privateKeyPath: singleLine.default(''),
  allowAgent: z.boolean().default(true),
}).strict().refine(value => value.authentication !== 'key' || !!value.privateKeyPath.trim(), '请选择私钥文件');
export type SshConnectionConfig = z.infer<typeof sshConnectionSchema>;
export interface SshConnection extends SshConnectionConfig { id: string }
export const sshSecretSchema = z.object({ password: z.string().max(16384).optional(), passphrase: z.string().max(16384).optional() }).strict();
export type SshSecret = z.infer<typeof sshSecretSchema>;
export interface SshChallenge { id: string; connectionId: string; alias: string; kind: 'credentials' | 'hostKey'; fingerprint?: string; hostname?: string; port?: number }
export const remoteSchema = z.object({
  connectionId: z.uuid().optional(),
  host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,253}$/, '请选择 SSH 主机别名'),
  directory: z.string().max(4096).refine(value => (!value || value.startsWith('/')) && !/[\r\n\x00]/.test(value), '请填写远端绝对目录或留空使用登录目录').default(''),
}).strict();
export type RemoteConfig = z.infer<typeof remoteSchema>;
const remoteTarget = { sessionId: id, runId: id };
const remoteCommandInput = { ...remoteTarget, command: z.string().min(1).max(16384).refine(value => !!value.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value), '命令不能为空或包含终端控制字符；支持换行和 Tab'), requestId: id, atPrompt: z.boolean().default(false) };
export const outputSearchSchema=z.object({query:z.string().min(1).max(256).refine(value=>!/[\r\n\x00]/.test(value),'按行搜索，请使用单行文本'),caseSensitive:z.boolean().default(false),contextLines:z.number().int().min(0).max(5).default(2),limit:z.number().int().min(0).max(100).default(20),offset:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),endCursor:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),maxBytes:z.number().int().min(4096).max(65536).default(16384)}).strict();
export type OutputSearch=z.infer<typeof outputSearchSchema>;
const remoteOutputMode=z.enum(['summary','page']).default('summary');
const remoteOutputInput = { search:outputSearchSchema.optional(), mode:remoteOutputMode, cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0), maxChars: z.number().int().min(256).max(65536).default(32768) };
const transferPath=z.string().min(1).max(4096).refine(value=>!/[\x00\r\n]/.test(value));
export const transferEndpointSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('local'),path:transferPath}).strict(),
  z.object({kind:z.literal('remote'),...remoteTarget,path:transferPath.refine(value=>value.startsWith('/'),'远端请使用绝对路径')}).strict(),
]);
export const transferSpecSchema=z.object({requestId:id,source:transferEndpointSchema,destination:transferEndpointSchema,recursive:z.boolean().default(false),resume:z.boolean().default(false),overwrite:z.boolean().default(false)}).strict().refine(value=>value.source.kind==='remote'||value.destination.kind==='remote','至少一端必须是 SSH 服务器').refine(value=>!value.resume||!value.overwrite,'续传和覆盖不能同时选择');
export type TransferEndpoint=z.infer<typeof transferEndpointSchema>;
export type TransferSpec=z.infer<typeof transferSpecSchema>;
export interface RemoteTransfer {id:string;spec:TransferSpec;sessionId:string;runId:string;status:'running'|'completed'|'failed'|'cancelled'|'unknown';bytes:number;totalBytes:number;files:number;totalFiles:number;startedAt:string;endedAt:string|null;error:string|null}
export const remoteManageSchema=z.object({action:z.enum(['create','update','close','delete','reconnect']),alias:z.string().min(1).max(100).optional(),sessionId:id.optional(),runId:id.optional(),title:title.optional(),directory:remoteSchema.shape.directory.optional()}).strict().refine(value=>value.action==='create'?!!value.alias:!!value.alias||!!value.sessionId,'请提供服务器别名或会话 ID').refine(value=>!(value.alias&&value.sessionId),'别名和会话 ID 二选一');
export const remoteKeySchema = z.enum(['Enter', 'Tab', 'Escape', 'Up', 'Down', 'Left', 'Right', 'Ctrl+C', 'Ctrl+D', 'Ctrl+Z', 'Backspace']);
export type RemoteKey = z.infer<typeof remoteKeySchema>;
const sessionConfig = { service: z.boolean().default(false), title, agent: agentSchema, command: singleLine.default(''), terminal: terminalSchema.nullable().default(null), remote: remoteSchema.nullable().default(null), worktreePath: z.string().min(1).max(4096).nullable().default(null) };
export const nativeSessionIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const historyQuerySchema = z.object({ cursor: z.string().max(2048).nullable().default(null), limit: z.number().int().min(1).max(50).default(10), query: z.string().trim().max(100).default('') }).strict();
export type HistoryQuery = z.infer<typeof historyQuerySchema>;
export const gitOperationSchema = z.object({
  projectId: id, worktreePath: z.string().min(1).max(4096).nullable().default(null), action: z.enum(['fetch', 'pull', 'push', 'sync', 'switch', 'switchRemote', 'stage', 'unstage', 'commit']),
  expected: z.object({ root: z.string().min(1).max(4096), branch: z.string().max(1024).nullable(), head: z.string().regex(/^[a-f0-9]{40,64}$/).nullable() }).strict(),
  remote: z.string().min(1).max(256).optional(), branch: z.string().min(1).max(1024).optional(),
  remoteRef: z.string().min(1).max(2048).optional(), remoteHead: z.string().regex(/^[a-f0-9]{40,64}$/).optional(), localBranch: z.string().min(1).max(1024).optional(),
  paths: z.array(z.string().min(1).max(4096)).min(1).max(500).optional(),
  message: z.string().trim().min(1).max(8000).optional(),
}).strict();
export type GitOperation = z.infer<typeof gitOperationSchema>;
export const gitDiffSchema = z.object({ projectId: id, worktreePath: z.string().min(1).max(4096).nullable().default(null), path: z.string().min(1).max(4096), staged: z.boolean().default(false), projectPath: z.boolean().default(false) }).strict();
export type GitDiffRequest = z.infer<typeof gitDiffSchema>;

export const requestSchema = z.discriminatedUnion('method', [
  z.object({id,method:z.literal('terminalAppearance'),params:z.object({appearance:z.enum(['light','dark']),palette:z.enum(['classic','ocean','claude','glass']).default('classic')}).strict()}),
  z.object({id,method:z.literal('extensions'),params:z.object({request:extensionRequestSchema}).strict()}),
  z.object({ id, method: z.literal('sshConnections'), params: z.object({}).strict() }),
  z.object({ id, method: z.literal('sampleAccelerators'), params: z.object({ connectionId: id }).strict() }),
  z.object({ id, method: z.literal('saveSshConnection'), params: z.object({ connectionId: id.optional(), config: sshConnectionSchema }).strict() }),
  z.object({ id, method: z.literal('deleteSshConnection'), params: z.object({ connectionId: id }).strict() }),
  z.object({ id, method: z.literal('registerSshProvider'), params: z.object({}).strict() }),
  z.object({ id, method: z.literal('sshChallengeReply'), params: z.object({ challengeId: id, secret: sshSecretSchema.optional(), accepted: z.boolean().optional() }).strict() }),
  z.object({ id, method: z.literal('remoteAgentRecover'), params: z.object({ targets: z.array(z.object(remoteTarget).strict()).max(128) }).strict() }),
  z.object({ id, method: z.literal('remoteAgentClose'), params: z.object({ deleteHistory: z.boolean().default(false) }).strict() }),
  z.object({ id, method: z.literal('remoteAgentSessions'), params: z.object({}).strict() }),
  z.object({ id, method: z.literal('remoteAliases'), params: z.object({}).strict() }),
  z.object({ id, method: z.literal('remoteOpen'), params: z.object({ alias: z.string().min(1).max(100), owner: z.enum(['user','agent']).default('agent') }).strict() }),
  z.object({ id, method: z.literal('remoteResolve'), params: z.object({ alias: z.string().min(1).max(100) }).strict() }),
  z.object({ id, method: z.literal('remoteManage'), params: remoteManageSchema }),
  z.object({ id, method: z.literal('remoteTransferStart'), params: transferSpecSchema }),
  z.object({ id, method: z.literal('remoteTransferStatus'), params: z.object({requestId:id,timeoutMs:z.number().int().min(0).max(30000).default(0)}).strict() }),
  z.object({ id, method: z.literal('remoteTransferCancel'), params: z.object({requestId:id,owner:z.enum(['user','agent']).default('agent')}).strict() }),
  z.object({ id, method: z.literal('remoteTransfers'), params: z.object({sessionId:id}).strict() }),
  z.object({ id, method: z.literal('sshHosts'), params: z.object({}).strict() }),
  z.object({ id, method: z.literal('createRemoteSession'), params: z.object({ title, remote: remoteSchema }).strict() }),
  z.object({ id, method: z.literal('remoteInfo'), params: z.object({ sessionId: id }).strict() }),
  z.object({ id, method: z.literal('remoteActions'), params: z.object({ sessionId: id, before: z.number().int().positive().optional() }).strict() }),
  z.object({ id, method: z.literal('remoteControl'), params: z.object({ ...remoteTarget, owner: z.enum(['user', 'agent']) }).strict() }),
  z.object({ id, method: z.literal('remoteReconnect'), params: z.object(remoteTarget).strict() }),
  z.object({ id, method: z.literal('remoteExecute'), params: z.object(remoteCommandInput).strict() }),
  z.object({ id, method: z.literal('remoteCommand'), params: z.object({ ...remoteCommandInput, search:outputSearchSchema.optional(), mode:remoteOutputMode, maxChars: remoteOutputInput.maxChars, waitFor:z.enum(['completion','output']).default('completion'), waitMs: z.number().int().min(0).max(25000).default(5000) }).strict() }),
  z.object({ id, method: z.literal('remoteReadOutput'), params: z.object({ ...remoteTarget, ...remoteOutputInput, actionId: id.optional(), timeoutMs: z.number().int().min(0).max(30000).default(25000), waitFor: z.enum(['output','completion']).default('output') }).strict() }),
  z.object({ id, method: z.literal('remoteKeys'), params: z.object({ ...remoteTarget, text: z.string().max(16384).refine(value => !/[\x00-\x1f\x7f]/.test(value)).optional(), key: remoteKeySchema.optional(), enter: z.boolean().default(true) }).strict().refine(value => (value.text !== undefined) !== (value.key !== undefined), '请选择文本或按键').refine(value => value.key === undefined || value.enter, 'enter 仅用于文本输入') }),
  z.object({ id, method: z.literal('remoteWait'), params: z.object({ ...remoteTarget, actionId: id, timeoutMs: z.number().int().min(0).max(30000).default(25000) }).strict() }),
  z.object({ id, method: z.literal('remoteScreen'), params: z.object(remoteTarget).strict() }),
  z.object({id,method:z.literal('mcpMetrics'),params:z.object({}).strict()}),
  z.object({id,method:z.literal('mcpRecordCall'),params:z.object({callId:id,tool:z.string().min(1).max(80),success:z.boolean()}).strict()}),
  z.object({id,method:z.literal('workspaceMaintenance'),params:z.object({action:z.enum(['status','stop'])}).strict()}),
  z.object({id,method:z.literal('workspaceSkills'),params:z.object({request:skillReadRequestSchema}).strict()}),
  z.object({ id, method: z.literal('state'), params: z.object({}).strict() }),
  z.object({id,method:z.literal('acpFileContext'),params:z.object({sessionId:id,files:z.array(acpFileAttachmentSchema).max(8)}).strict()}),
  z.object({id,method:z.literal('acpSnapshot'),params:z.object({sessionId:id,before:z.number().int().positive().optional(),after:z.number().int().nonnegative().optional(),limit:z.number().int().min(1).max(200).default(100)}).strict()}),
  z.object({id,method:z.literal('acpSend'),params:z.object({sessionId:id,requestId:id,text:z.string().trim().min(1).max(40000)}).strict()}),
  z.object({id,method:z.literal('acpSubmit'),params:z.object({sessionId:id,message:acpMessageSchema,queue:z.boolean().default(false)}).strict()}),
  z.object({id,method:z.literal('acpQueue'),params:z.object({sessionId:id,action:z.enum(['remove','edit','resume']),requestId:id.optional(),text:z.string().trim().max(40000).optional()}).strict()}),
  z.object({id,method:z.literal('acpImage'),params:acpImageChunkSchema}),
  z.object({id,method:z.literal('acpHistory'),params:z.object({}).strict()}),
  z.object({id,method:z.literal('acpArchive'),params:z.object({sessionId:id,archived:z.boolean()}).strict()}),
  z.object({id,method:z.literal('acpDiscover'),params:z.object({}).strict()}),
  z.object({id,method:z.literal('acpMcpConfig'),params:z.object({agentId:z.string().min(1).max(200),servers:acpMcpServersSchema.optional()}).strict()}),
  z.object({id,method:z.literal('acpRegistry'),params:z.object({}).strict()}),
  z.object({id,method:z.literal('acpRegistryPrepare'),params:z.object({registryId:z.string().min(1).max(100),version:z.string().min(1).max(80)}).strict()}),
  z.object({id,method:z.literal('acpNativeHistory'),params:z.object({agentId:z.string().min(1).max(200),projectId:id,worktreePath:z.string().max(4096).nullable().default(null),cursor:z.string().max(1000).optional(),nativeId:z.string().min(1).max(500).optional(),remove:z.literal(true).optional()}).strict().refine(value=>!value.remove||!!value.nativeId)}),
  z.object({id,method:z.literal('acpAuthTerminal'),params:z.object({sessionId:id,terminalId:id,action:z.enum(['read','write','resize','cancel']),input:z.string().max(32768).optional(),cols:z.number().int().min(2).max(500).optional(),rows:z.number().int().min(2).max(250).optional()}).strict()}),
  z.object({id,method:z.literal('acpLogout'),params:z.object({sessionId:id}).strict()}),
  z.object({id,method:z.literal('acpMedia'),params:z.object({sessionId:id,mediaId:z.string().regex(/^[a-f0-9]{64}$/),offset:z.number().int().min(0).max(8*1024*1024).multipleOf(4)}).strict()}),
  z.object({id,method:z.literal('acpCancel'),params:z.object({sessionId:id,childSessionId:z.string().min(1).max(1000).optional()}).strict()}),
  z.object({id,method:z.literal('acpPermission'),params:z.object({sessionId:id,permissionId:z.string().min(1).max(200),optionId:z.string().max(500).nullable()}).strict()}),
  z.object({id,method:z.literal('acpElicitation'),params:z.object({sessionId:id,requestId:z.string().min(1).max(200),action:z.enum(['accept','decline','cancel']),content:z.record(z.string(),z.union([z.string().max(40000),z.number().finite(),z.boolean(),z.array(z.string().max(40000)).max(200)])).optional()}).strict()}),
  z.object({id,method:z.literal('acpConfigure'),params:z.object({sessionId:id,configId:z.string().min(1).max(200),value:z.union([z.string().max(1000),z.boolean()])}).strict()}),
  z.object({id,method:z.literal('acpAuthenticate'),params:z.object({sessionId:id,methodId:z.string().min(1).max(1000),terminalApproved:z.literal(true).optional()}).strict()}),
  z.object({id,method:z.literal('acpProbe'),params:acpConfigSchema}),
  z.object({id,method:z.literal('acpOptions'),params:z.object({agentId:z.string().min(1).max(200),projectId:id}).strict()}),
  z.object({id,method:z.literal('acpTerminal'),params:z.object({sessionId:id,terminalId:z.string().min(1).max(200)}).strict()}),
  z.object({ id, method: z.literal('resources'), params: z.object({ appPids: z.array(z.number().int().positive()).max(128).default([]), applicationPids: z.record(z.string().regex(/^[a-z][a-z0-9.-]{0,63}$/),z.array(z.number().int().positive()).max(16)).default({}) }).strict() }),
  z.object({id,method:z.literal('isolatedWorkspace'),params:copyRequestSchema}),
  z.object({ id, method: z.literal('gitStatus'), params: z.object({ projectId: id, worktreePath: z.string().min(1).max(4096).nullable().default(null) }).strict() }),
  z.object({ id, method: z.literal('gitWorktrees'), params: z.object({ projectId: id }).strict() }),
  z.object({ id, method: z.literal('gitCreateWorktree'), params: z.object({ projectId: id, branch: z.string().trim().min(1).max(255).refine(value=>!value.startsWith('-')&&!/[\\\s\x00-\x1f]/.test(value),'分支名称无效'), createBranch: z.boolean().default(true), baseRef: z.string().trim().min(1).max(255).refine(value=>!value.startsWith('-')&&!/[\\\s\x00-\x1f]/.test(value),'起始引用无效').optional() }).strict() }),
  z.object({ id, method: z.literal('gitRemoveWorktree'), params: z.object({ projectId: id, path: z.string().min(1).max(4096), deleteSessions: z.boolean().default(false) }).strict() }),
  z.object({ id, method: z.literal('gitOperation'), params: gitOperationSchema }),
  z.object({ id, method: z.literal('gitDiff'), params: gitDiffSchema }),
  z.object({ id, method: z.literal('projectFiles'), params: z.object({ projectId: id, worktreePath: z.string().min(1).max(4096).nullable().default(null), path: z.string().max(4096).default(''), offset: z.number().int().min(0).max(10000).default(0), limit: z.number().int().min(1).max(300).default(200) }).strict() }),
  z.object({ id, method: z.literal('findProjectFiles'), params: z.object({ projectId: id, worktreePath: z.string().min(1).max(4096).nullable().default(null), query: z.string().trim().min(1).max(4096) }).strict() }),
  z.object({ id, method: z.literal('previewFile'), params: z.object({ projectId: id, worktreePath: z.string().min(1).max(4096).nullable().default(null), path: z.string().min(1).max(4096) }).strict() }),
  z.object({ id, method: z.literal('createProject'), params: z.object({ name: title, path: z.string().min(1).max(4096) }).strict() }),
  z.object({ id, method: z.literal('updateProject'), params: z.object({ projectId: id, name: title, path: z.string().min(1).max(4096) }).strict() }),
  z.object({ id, method: z.literal('deleteProject'), params: z.object({ projectId: id }).strict() }),
  z.object({ id, method: z.literal('createSession'), params: z.object({ projectId: id, requestId:id.optional(), ...sessionConfig }).strict() }),
  z.object({ id, method: z.literal('updateSession'), params: z.object({ sessionId: id, ...sessionConfig }).strict() }),
  z.object({ id, method: z.literal('deleteSession'), params: z.object({ sessionId: id }).strict() }),
  z.object({ id, method: z.literal('restoreDeleted'), params: z.object({ token: id }).strict() }),
  z.object({ id, method: z.literal('saveSettings'), params: settingsSchema }),
  z.object({ id, method: z.literal('createAgent'), params: agentDefinitionSchema }),
  z.object({ id, method: z.literal('updateAgent'), params: agentDefinitionSchema.extend({ agentId: agentSchema }) }),
  z.object({ id, method: z.literal('deleteAgent'), params: z.object({ agentId: agentSchema }).strict() }),
  z.object({ id, method: z.literal('probeAgentPlugin'), params: agentDefinitionSchema }),
  z.object({ id, method: z.literal('checkAgentPlugin'), params: z.object({ agentId: agentSchema }).strict() }),
  z.object({ id, method: z.literal('workspaceDirectories'), params: z.object({ path: z.string().min(1).max(4096).refine(value => !/[\x00-\x1f]/.test(value)).optional() }).strict() }),
  z.object({ id, method: z.literal('shutdownIdle'), params: z.object({}).strict() }),
  z.object({ id, method: z.literal('shutdown'), params: z.object({ restoreOnOpen: z.boolean().default(false) }).strict() }),
  z.object({ id, method: z.literal('restoreWorkspace'), params: z.object({}).strict() }),
  z.object({ id, method: z.literal('linkNativeSession'), params: z.object({ sessionId: id, nativeSessionId: nativeSessionIdSchema }).strict() }),
  z.object({ id, method: z.literal('unlinkNativeSession'), params: z.object({ sessionId: id }).strict() }),
  z.object({ id, method: z.literal('nativeSessionDetected'), params: z.object({ sessionId: id, runId: id, nativeSessionId: nativeSessionIdSchema, provider: z.enum(['claude', 'opencode', 'pi']), cwd: z.string().min(1).max(4096) }).strict() }),
  z.object({ id, method: z.literal('nativeHistories'), params: historyQuerySchema.extend({ sessionId: id }) }),
  z.object({ id, method: z.literal('discoverNativeHistories'), params: historyQuerySchema.extend({ sessionId: id }) }),
  z.object({ id, method: z.literal('nativeHistory'), params: z.object({ sessionId: id, nativeSessionId: nativeSessionIdSchema, refresh: z.boolean().default(false) }).strict() }),
  z.object({ id, method: z.literal('renameSession'), params: z.object({ sessionId: id, title }).strict() }),
  z.object({ id, method: z.literal('archiveSession'), params: z.object({ sessionId: id }).strict() }),
  z.object({ id, method: z.literal('start'), params: z.object({ sessionId: id, resume: z.boolean().default(false), ...size }).strict() }),
  z.object({ id, method: z.literal('serviceAction'), params: z.object({ sessionId:id, action:z.enum(['start','stop','restart']), ...size }).strict() }),
  z.object({ id, method: z.literal('stop'), params: z.object({ sessionId: id }).strict() }),
  z.object({ id, method: z.literal('attach'), params: z.object({ sessionId: id }).strict() }),
  z.object({ id, method: z.literal('detach'), params: z.object({ sessionId: id }).strict() }),
  z.object({ id, method: z.literal('input'), params: z.object({ sessionId: id, runId: id, data: z.string().max(65536), binary: z.boolean().optional() }).strict() }),
  z.object({ id, method: z.literal('resize'), params: z.object({ sessionId: id, runId: id, ...size }).strict() }),
  z.object({ id, method: z.literal('runs'), params: z.object({ sessionId: id }).strict() }),
  z.object({ id, method: z.literal('deleteRun'), params: z.object({ runId: id }).strict() }),
  z.object({ id, method: z.literal('clearFinishedRuns'), params: z.object({ sessionId: id }).strict() }),
  z.object({ id, method: z.literal('output'), params: z.object({ runId: id }).strict() }),
  z.object({ id, method: z.literal('importHistory'), params: z.object({ sessionId: id, path: z.string().min(1).max(4096) }).strict() }),
  z.object({ id, method: z.literal('refreshHistory'), params: z.object({ sessionId: id }).strict() }),
  z.object({ id, method: z.literal('history'), params: z.object({ sessionId: id, full: z.boolean().default(false) }).strict() }),
]);
export type Request = z.infer<typeof requestSchema>;
export type Method = Request['method'];
export type RunStatus = 'running' | 'stopping' | 'exited' | 'stopped' | 'failed' | 'interrupted';
export interface Project { remoteWorkspace?: boolean; id: string; name: string; path: string; createdAt: string }
/** A short-lived receipt returned by a deletion so the UI can offer an exact restore. */
export interface DeletionUndo { token: string; kind: 'project' | 'session' | 'runs'; label: string; projectId: string; sessionId?: string; runIds?: string[] }
export interface ProjectFile { name: string; path: string; kind: 'directory' | 'file' | 'other'; ignored: boolean; symlink: boolean; unavailable?: boolean }
export interface ProjectFilePage { path: string; entries: ProjectFile[]; nextOffset: number | null; total: number; truncated: boolean; gitAvailable: boolean; warning?: string }
export interface FilePreview { path: string; name: string; size: number; modifiedAt: string; kind: 'text' | 'image' | 'binary'; content: string | null; truncated: boolean; encoding?: string; mime?: string; message?: string }
export interface ResourceUsage {cpuPercent:number|null;memoryBytes:number|null;processCount:number;partial:boolean}
export interface ResourceSnapshot {sampledAt:string;cpuCount:number;sessions:Record<string,ResourceUsage&{runId:string}>;projects:Record<string,ResourceUsage>;workspace:ResourceUsage;applications?:Record<string,ResourceUsage>;desktopIncluded:boolean;error?:string}
export interface GitFile { path: string; originalPath?: string; index: string; worktree: string; conflict: boolean }
export interface GitRemoteBranch { ref: string; remote: string; branch: string; head: string; localBranches: string[] }
export interface GitStatus {
  kind: 'repository' | 'not-repository' | 'unavailable'; message?: string; busy: boolean;
  root: string; commonDirectory: string; branch: string | null; head: string | null; upstream: string | null;
  upstreamRemote: string | null; upstreamBranch: string | null; ahead: number; behind: number;
  staged: number; modified: number; untracked: number; conflicts: number; total: number; files: GitFile[];
  remoteBranches?: GitRemoteBranch[]; remoteBranchesTruncated?: boolean;
  branches: string[]; remotes: string[]; operation: string | null; fetchedAt: string | null;
}
export interface GitWorktree { path:string; workingPath:string; branch:string|null; head:string|null; main:boolean; detached:boolean; locked:boolean; prunable:boolean; sessionCount?:number }
export interface GitResult { status: GitStatus; message: string; output: string }
export interface GitDiff { path: string; staged: boolean; patch: string; binary: boolean; truncated: boolean; message?: string }
export interface Run { id: string; sessionId: string; pid: number | null; status: RunStatus; startedAt: string; endedAt: string | null; exitCode: number | null; command: string; shell: string; error: string | null; recordOutput?: number }
export const managedSessionsSchema=z.object({kind:z.literal('superagent'),taskId:z.uuid(),projectId:z.uuid(),sessionIds:z.array(z.uuid()).min(1).max(2)}).strict();
export type ManagedSessions=z.infer<typeof managedSessionsSchema>;
export interface SessionOwner {kind:'superagent';pluginId:string;taskId:string;projectId:string}
export interface Session { service?:boolean; owner?:SessionOwner; remote?: RemoteConfig | null; worktreePath?: string | null; id: string; projectId: string; title: string; agent: Agent; command: string; terminal: TerminalConfig | null; createdAt: string; updatedAt: string; nativeSessionId: string | null; transcriptPath: string | null; latestRun: Run | null }
export interface WindowsPty { backend: 'conpty' | 'winpty'; buildNumber: number }
export interface WorkspaceRecovery { id: string; status: 'restoring' | 'completed'; total: number; restored: number; resumed: number; skipped: number; errors: {sessionId: string; title: string; message: string}[] }
export interface State { server?:import('./workspace-server').WorkspaceServerInfo; agentActivities?:import('./pet').AgentActivity[];extensions?:ExtensionSnapshot; recovery?: WorkspaceRecovery; projects: Project[]; sessions: Session[]; agents?: AgentDefinition[]; maxActiveTerminals: number; maxSshTerminals: number; platform: string; windowsPty?: WindowsPty; settings: Settings; apiVersion: number }
export interface HistoryMessage { role: 'user' | 'assistant'; text: string; timestamp: string | null }
export interface History { messages: HistoryMessage[]; nativeSessionId: string | null; path: string | null; warnings: string[] }
export interface NativeHistoryItem { nativeSessionId: string; title: string; updatedAt: string | null; path: string | null }
export interface NativeHistoryPage { items: NativeHistoryItem[]; nextCursor: string | null; total?: number; warnings: string[] }
export interface Attachment { terminalReplies?: boolean; run: Run | null; snapshot: string; seq: number; cols: number; rows: number }
export type TerminalEvent =
  | { event: 'output'; data: { sessionId: string; runId: string; seq: number; text: string } }
  | { event: 'resize'; data: { sessionId: string; runId: string; seq: number; cols: number; rows: number } };
export interface RemoteInfo { commandTracking?: 'posix' | 'none'; sessionId: string; runId: string; host: string; connection: 'connecting' | 'connected' | 'disconnected'; owner: 'user' | 'agent'; phase: 'unknown' | 'idle' | 'busy'; cwd: string | null; error: string | null }
/** Transport lifecycle cannot grant or revoke the user's input permission. */
export type RemoteStatusUpdate = Partial<Omit<RemoteInfo, 'owner'>>;
export interface RemoteAction { sequence: number; id: string; sessionId: string; runId: string; kind: 'command' | 'input' | 'control' | 'connection' | 'transfer'; label: string; status: 'running' | 'completed' | 'unknown'; startedAt: string; endedAt: string | null; exitCode: number | null; transfer?:RemoteTransfer }
export interface OutputSearchResult {query:string;caseSensitive:boolean;contextLines:number;maxBytes:number;offset:number;limit:number;totalMatches:number;returnedMatches:number;nextOffset:number|null;startCursor:number;endCursor:number;lineNumbering:'range';omitted:boolean;groups:{startLine:number;cursor:number;text:string;matchLines:number[]}[]}
export interface McpCallMetric {callId:string;tool:string;success:boolean}
export interface McpMetrics {since:string;total:number;succeeded:number;failed:number;successRate:number|null;tools:{tool:string;total:number;succeeded:number;failed:number}[]}
export interface RemoteCommandOutput { search?:OutputSearchResult; text: string; nextCursor: number; earliestCursor: number | null; truncated: boolean; hasMore: boolean; available: boolean; format: 'terminal'; mode?:'summary'|'page'; omitted?:boolean; cacheLost?:boolean; totalBytes?:number;totalLines?:number;returnedBytes?:number }
export interface RemoteCommandResult extends RemoteAction { output: RemoteCommandOutput; info: RemoteInfo; elapsedMs: number; requestMs?: number }
export type ServerEvent =
  | {event:'acp';data:{sessionId:string;event?:AcpEvent;notice?:AcpNotice;terminal?:AcpTerminal;authOutput?:{terminalId:string;sequence:number;output:string};state?:Omit<AcpSnapshot,'events'|'before'|'hasMore'>}}
  | {event:'mcpMetrics';data:McpMetrics}
  | { event: 'terminalActivity'; data: { sessionId: string; runId: string; seq: number } }
  | { event: 'sshChallenge'; data: SshChallenge }
  | { event: 'remote'; data: RemoteInfo }
  | { event: 'remoteAction'; data: RemoteAction }
  | { event: 'remoteTransfer'; data: RemoteTransfer }
  | { event: 'state'; data: State }
  | TerminalEvent
  | { event: 'connection'; data: { connected: boolean; error?: string; workspaceFailure?:import('./workspace-server').WorkspaceFailure } };
export interface Response { id: string; result?: unknown; error?: string; errorCode?: string; errorDetails?: import('./remote-errors').RemoteErrorDetails }
export interface RuntimeInfo { version: number; pid: number; port: number; token: string }
export interface AppInfo { version: string; platform: string; arch: string; osRelease: string; electron: string; node: string; packaged: boolean }
export interface SshWindowState { detached: boolean; sessionId: string }
export interface DesktopApi {
  pluginBrowser:(request:import('./extensions').PluginBrowserRequest)=>Promise<void>;
  resourcePids():Promise<{applicationPids:Record<string,number[]>}>;
  extensions<T=ExtensionSnapshot>(request:ExtensionRequest):Promise<T>;
  installExtension(development?:boolean):Promise<ExtensionSnapshot|null>;
  pet<T = import('./pet').PetSnapshot>(request: import('./pet').PetRequest): Promise<T>;
  onPet(listener: (state: import('./pet').PetSnapshot) => void): () => void;
  onPetSession(listener: (sessionId: string) => void): () => void;
  onPetSettings(listener: () => void): () => void;
  sshWindow(action: 'state' | 'open' | 'dock' | 'select', sessionId?: string): Promise<SshWindowState>;
  onSshWindow(listener: (state: SshWindowState) => void): () => void;
  openSshConnection(alias: string): Promise<{sessionId: string; runId: string; info: RemoteInfo}>;
  saveSshConnection(config: SshConnectionConfig, connectionId?: string, secret?: SshSecret, remember?: boolean): Promise<SshConnection>;
  deleteSshConnection(connectionId: string): Promise<void>;
  chooseSshKey(): Promise<string | null>;
  appInfo(): Promise<AppInfo>;
  mcpConfig(provider?: 'claude' | 'opencode'): Promise<string>;
  setAppearance(mode: AppearanceMode, resolved?: import('./appearance').ResolvedAppearance, palette?: UiPalette): Promise<void>;
  openDataDirectory(): Promise<void>;
  rpc<T = unknown>(method: Method, params?: Record<string, unknown>): Promise<T>;
  onEvent(listener: (event: ServerEvent) => void): () => void;
  skills(request: import('./skills').SkillRequest): Promise<import('./skills').SkillPage | { content: string }>;
  chooseDirectory(): Promise<string | null>;
  chooseTranscript(): Promise<string | null>;
  chooseExecutable(kind?:'acp'): Promise<string | null>;
  saveAcpMarkdown(title:string,markdown:string): Promise<string|null>;
  exportPluginKit(): Promise<string | null>;
  pluginDevelopmentPrompt(folder?: string,topic?:'superagent-source'): Promise<string>;
  copyText(text: string): Promise<void>;
  readClipboard(): Promise<string>;
  openExternal(url: string): Promise<void>;
  openProject(path: string): Promise<void>;
  reconnect(): Promise<void>;
  quitDesktop(): Promise<void>;
  workspaceSsh(request:import('./workspace-server').WorkspaceSshAction):Promise<import('./workspace-server').WorkspaceSshProbe|import('./workspace-server').WorkspaceTarget|undefined>;
  chooseWorkspaceSshKey():Promise<string|null>;
  onWorkspaceProvision(listener:(progress:import('./workspace-server').WorkspaceProvisionProgress)=>void):()=>void;
  workspaceTarget(request: import('./workspace-server').WorkspaceTargetAction): Promise<import('./workspace-server').WorkspaceTarget | string | null>;
  restartBackend(): Promise<void>;
}
