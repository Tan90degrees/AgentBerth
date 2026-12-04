import { createReadStream } from 'node:fs';
import type { HistoryMessage } from '../shared/protocol';

const previewMessages = 1000;
const previewText = 512 * 1024;
const previewMessage = 32 * 1024;

export function truncatePreviewMessage(message: HistoryMessage): HistoryMessage {
  if (message.text.length <= previewMessage) return message;
  const last = message.text.charCodeAt(previewMessage - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? previewMessage - 1 : previewMessage;
  // Copy the preview so a sliced string cannot keep a large JSONL record alive.
  const text = Buffer.from(message.text.slice(0, end), 'utf16le').toString('utf16le');
  return { ...message, text };
}

export class ConversationPreview {
  private recent: HistoryMessage[] = [];
  private chars = 0;
  private partial = false;

  constructor(private full: boolean) {}

  add(message: HistoryMessage, truncated = false) {
    if (!this.full) {
      const bounded = truncatePreviewMessage(message);
      if (truncated || bounded !== message) this.partial = true;
      message = bounded;
    }
    this.recent.push(message);
    this.chars += message.text.length;
    while (!this.full && (this.recent.length > previewMessages || this.chars > previewText)) {
      this.chars -= this.recent.shift()!.text.length;
      this.partial = true;
    }
  }

  get messages() { return this.recent; }
  get truncated() { return this.partial; }
}

export async function* conversationLines(file: string) {
  const stream = createReadStream(file, { encoding: 'utf8' });
  const pending: string[] = [];
  // Newlines frame JSONL records. Unicode line separators may be inside strings.
  for await (const chunk of stream as AsyncIterable<string>) {
    const lines = chunk.split('\n');
    if (lines.length === 1) { pending.push(chunk); continue; }
    if (pending.length) {
      pending.push(lines[0]);
      yield pending.join('');
      pending.length = 0;
    } else yield lines[0];
    for (let index = 1; index < lines.length - 1; index++) yield lines[index];
    if (lines.at(-1)) pending.push(lines.at(-1)!);
  }
  if (pending.length) yield pending.join('');
}
