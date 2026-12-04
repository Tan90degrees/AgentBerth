import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { JSONParser, TokenType } from '@streamparser/json';
import path from 'node:path';
import type { Agent, History } from '../shared/protocol';
import { ConversationPreview, conversationLines } from './history-preview';

type Json = Record<string, any>;
function textContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(item => item && typeof item.text === 'string' && ['text', 'input_text', 'output_text'].includes(item.type)).map(item => item.text).join('\n');
}
export function sameDirectory(a: string, b: string, platform = process.platform): boolean {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const normalize = (value: string) => {
    const resolved = api.resolve(value).replace(/[\\/]+$/, '');
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return normalize(a) === normalize(b);
}

export async function matchesProject(cwd: unknown, projectPath: string): Promise<boolean> {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return false;
  if (sameDirectory(cwd, projectPath)) return true;
  // Windows 8.3 paths and directory symlinks can name the same canonical project.
  try { return sameDirectory(await realpath(cwd), await realpath(projectPath)); }
  catch { return false; }
}

export async function readHistory(file: string, agent: Agent, projectPath: string, options: { full?: boolean } = {}): Promise<History> {
  if (!['codex', 'claude', 'opencode'].includes(agent)) throw new Error('当前 Agent 不支持导入原生对话记录');
  const canonical = await realpath(file);
  const extension = agent === 'opencode' ? '.json' : '.jsonl';
  if (path.extname(canonical).toLowerCase() !== extension) throw new Error(`请选择 ${extension} 对话记录`);
  if (!(await stat(canonical)).isFile()) throw new Error('请选择普通的对话记录文件');
  if (agent === 'opencode') {
    const stream = createReadStream(canonical);
    const closed = new Promise<void>(resolve => stream.once('close', resolve));
    try {
      return await readOpenCodeHistory(stream, projectPath, canonical, options.full ?? false);
    } finally {
      // A parse error can end iteration before Windows releases the handle.
      stream.destroy();
      await closed;
    }
  }
  const full = options.full ?? false;
  const messages = new ConversationPreview(full), events = new ConversationPreview(full);
  const warnings: string[] = [];
  let sessionId: unknown, cwd: unknown;
  let malformed = 0;
  let first = true;
  const add = (target: ConversationPreview, role: unknown, text: string, timestamp: unknown) => {
    if ((role !== 'user' && role !== 'assistant') || !text.trim()) return;
    target.add({ role, text, timestamp: typeof timestamp === 'string' ? timestamp : null });
  };
  for await (let line of conversationLines(canonical)) {
    if (first) { line = line.replace(/^\uFEFF/, ''); first = false; }
    if (!line.trim()) continue;
    let item: Json;
    try { item = JSON.parse(line); } catch { malformed++; continue; }
    if (!item || typeof item !== 'object' || Array.isArray(item)) { malformed++; continue; }
    if (agent === 'codex') {
      const payload = item.payload ?? {};
      if (item.type === 'session_meta') {
        sessionId = payload.session_id ?? payload.id ?? sessionId;
        cwd = payload.cwd ?? cwd;
      } else if (item.type === 'response_item') {
        const message = payload.item ?? payload;
        if (message.type === 'message') add(messages, message.role, textContent(message.content), item.timestamp);
      } else if (item.type === 'event_msg' && ['user_message', 'agent_message'].includes(payload.type)) {
        add(events, payload.type === 'user_message' ? 'user' : 'assistant', typeof payload.message === 'string' ? payload.message : '', item.timestamp);
      }
    } else {
      sessionId = item.sessionId ?? sessionId;
      cwd = item.cwd ?? cwd;
      if (['user', 'assistant'].includes(item.type)) add(messages, item.message?.role ?? item.type, textContent(item.message?.content), item.timestamp);
    }
  }
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(sessionId)) throw new Error('记录缺少有效的原生会话 ID');
  if (!await matchesProject(cwd, projectPath)) throw new Error('对话记录的工作目录与当前项目不一致');
  const selected = messages.messages.length ? messages : events;
  if (malformed) warnings.push(`跳过 ${malformed} 行不完整的记录`);
  return { messages: selected.messages, nativeSessionId: sessionId, path: canonical, warnings: [...warnings, ...historyWarnings(selected, full)] };
}

function historyWarnings(preview: ConversationPreview, full: boolean) {
  if (full) return ['已读取完整用户和助手文本；不改写 Agent 原生记录'];
  return preview.truncated ? ['仅显示最近的对话文本，完整记录可导入 Wiki'] : [];
}

export async function readOpenCodeHistory(
  stream: AsyncIterable<Buffer>, projectPath: string, canonical: string | null, full: boolean,
): Promise<History> {
  const messages = new ConversationPreview(full);
  let info: Json | undefined;
  let depth = 0, rootKey: unknown, previous: TokenType | undefined;
  let messagesArray: boolean | undefined;
  const parser = new JSONParser({ paths: ['$.info', '$.messages.*'], keepStack: false, separator: '', stringBufferSize: 64 * 1024 });
  parser.onToken = ({ token, value }) => {
    if (!depth && (previous !== undefined || token !== TokenType.LEFT_BRACE)) throw new Error('Expected one JSON object');
    if (depth === 1 && (previous === TokenType.LEFT_BRACE || previous === TokenType.COMMA)) rootKey = value;
    if (depth === 1 && previous === TokenType.COLON && rootKey === 'messages') {
      if (messagesArray !== undefined) throw new Error('Duplicate messages');
      messagesArray = token === TokenType.LEFT_BRACKET;
    }
    if (token === TokenType.RIGHT_BRACE || token === TokenType.RIGHT_BRACKET) {
      if (previous === TokenType.COMMA) throw new Error('Trailing comma');
      depth--;
    }
    if (token === TokenType.LEFT_BRACE || token === TokenType.LEFT_BRACKET) depth++;
    previous = token;
  };
  parser.onValue = ({ value, key, parent, stack }) => {
    if (key === 'info' && stack.length === 1) {
      info = value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
      return;
    }
    if (!Array.isArray(parent) || !value || typeof value !== 'object' || Array.isArray(value)) return;
    const message = value as Json;
    const role = message.info?.role ?? message.type;
    if (role !== 'user' && role !== 'assistant') return;
    const text = message.info ? textContent(message.parts)
      : role === 'user' ? typeof message.text === 'string' ? message.text : '' : textContent(message.content);
    if (!text.trim()) return;
    const created = message.info?.time?.created ?? message.time?.created;
    const timestamp = typeof created === 'number' && Number.isFinite(created) && Math.abs(created) < 8.64e15 ? new Date(created).toISOString() : null;
    messages.add({ role, text, timestamp });
  };

  // PowerShell 5 writes UTF-16LE with a BOM; PowerShell 7 and Unix use UTF-8.
  let decoder: TextDecoder | undefined;
  let prefix: Buffer | undefined;
  try {
    for await (let chunk of stream) {
      if (!decoder) {
        if (prefix) chunk = Buffer.concat([prefix, chunk]);
        if (chunk.length < 2) { prefix = chunk; continue; }
        decoder = new TextDecoder(chunk[0] === 0xff && chunk[1] === 0xfe ? 'utf-16le' : 'utf-8', { fatal: true });
        prefix = undefined;
      }
      parser.write(decoder.decode(chunk, { stream: true }));
    }
    if (!decoder || previous === undefined || depth !== 0) throw new Error('Incomplete JSON');
    parser.write(decoder.decode());
    if (!parser.isEnded) parser.end();
  } catch (error) {
    if (error instanceof Error && 'errno' in error) throw error;
    throw new Error('OpenCode 记录不是有效 JSON，请使用 opencode export 导出会话', { cause: error });
  }
  const nativeSessionId = info && Object.hasOwn(info, 'id') ? info.id : undefined;
  if (typeof nativeSessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(nativeSessionId)) throw new Error('记录缺少有效的原生会话 ID');
  const location = info && Object.hasOwn(info, 'location') ? info.location : undefined;
  const directory = info && Object.hasOwn(info, 'directory') ? info.directory : undefined;
  const locationDirectory = location && Object.hasOwn(location, 'directory') ? location.directory : undefined;
  if (!await matchesProject(directory ?? locationDirectory, projectPath)) throw new Error('对话记录的工作目录与当前项目不一致');
  if (!messagesArray) throw new Error('OpenCode 记录缺少 messages，请使用 opencode export 导出会话');
  return { messages: messages.messages, nativeSessionId, path: canonical, warnings: historyWarnings(messages, full) };
}
