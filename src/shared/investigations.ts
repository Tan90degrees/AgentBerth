import { z } from 'zod';

export const INVESTIGATION_API_VERSION = 70;
const taskId = z.uuid();
const projectId = z.uuid();
const checkoutPath = z.string().min(1).max(4096);
const ref = z.string().trim().min(1).max(255)
  .refine(value => !value.startsWith('-') && !/[\\\s\x00-\x1f]/.test(value), '基线引用无效');
const repoInput = z.discriminatedUnion('mode', [
  z.object({ projectId, mode: z.literal('new'), baseRef: ref.optional() }).strict(),
  z.object({ projectId, mode: z.literal('existing'), worktreePath: checkoutPath.nullable() }).strict(),
]);
export const investigationRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({
    action: z.literal('create'), taskId, title: z.string().trim().min(1).max(100),
    repos: z.array(repoInput).min(1).max(16).refine(repos => new Set(repos.map(repo => repo.projectId)).size === repos.length, '每个项目只能选择一次'),
  }).strict(),
  z.object({ action: z.literal('prepare'), taskId, projectId }).strict(),
  z.object({ action: z.literal('inspect'), taskId, projectId }).strict(),
  z.object({ action: z.literal('saveNotes'), taskId, notes: z.string().max(4000), expected: z.string().max(4000) }).strict(),
  z.object({ action: z.literal('archive'), taskId, archived: z.boolean() }).strict(),
]);

export type InvestigationRequest = z.infer<typeof investigationRequestSchema>;
export interface InvestigationCheckout {
  path: string;
  root: string;
  branch: string | null;
}
export type InvestigationRepo = z.infer<typeof repoInput> & {
  projectName: string;
  projectPath: string;
  baseCommit?: string;
  checkout?: InvestigationCheckout;
  error?: string;
};
export interface Investigation {
  id: string;
  title: string;
  createdAt: string;
  archived: boolean;
  notes: string;
  repos: InvestigationRepo[];
}
export interface InvestigationInspection extends InvestigationCheckout {
  changes: number;
}
