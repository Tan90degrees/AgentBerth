import { z } from 'zod';

export const INVESTIGATION_API_VERSION = 70;
export const INVESTIGATION_EXPERIENCE_API_VERSION = 71;
export const INVESTIGATION_WORKSPACE_API_VERSION = 73;
export const INVESTIGATION_EXPERIENCE_PAGE_SIZE = 20;
export const INVESTIGATION_EXPERIENCE_REFERENCE_LIMIT = 16;
const taskId = z.uuid();
const projectId = z.uuid();
const checkoutPath = z.string().min(1).max(4096);
const repoInput = z.discriminatedUnion('mode', [
  z.object({ projectId, mode: z.literal('workspace'), worktreePath: checkoutPath.nullable() }).strict(),
  z.object({ projectId, mode: z.literal('existing'), worktreePath: checkoutPath.nullable() }).strict(),
]);
export const investigationRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('get'), taskId }).strict(),
  z.object({
    action: z.literal('create'), taskId, title: z.string().trim().min(1).max(100),
    repos: z.array(repoInput).min(1).max(16).refine(repos => new Set(repos.map(repo => repo.projectId)).size === repos.length, '每个项目只能选择一次'),
  }).strict(),
  z.object({ action: z.literal('prepare'), taskId, projectId }).strict(),
  z.object({ action: z.literal('inspect'), taskId, projectId }).strict(),
  z.object({ action: z.literal('saveNotes'), taskId, notes: z.string().max(4000), expected: z.string().max(4000) }).strict(),
  z.object({
    action: z.literal('archive'), taskId, archived: z.boolean(),
    draft: z.object({ notes: z.string().max(4000), expected: z.string().max(4000) }).strict().optional(),
  }).strict(),
  z.object({
    action: z.literal('searchExperience'), query: z.string().trim().max(200),
    projectId: projectId.optional(), confirmedOnly: z.boolean().default(false),
    offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER - INVESTIGATION_EXPERIENCE_PAGE_SIZE).default(0),
  }).strict(),
  z.object({ action: z.literal('relatedExperience'), taskId }).strict(),
  z.object({ action: z.literal('getExperience'), taskId }).strict(),
  z.object({ action: z.literal('confirmExperience'), taskId, confirmed: z.boolean(), expectedNotes: z.string().max(4000) }).strict(),
  z.object({ action: z.literal('referenceExperience'), taskId, sourceId: taskId, linked: z.boolean() }).strict(),
]);

export type InvestigationRequest = z.infer<typeof investigationRequestSchema>;
export interface InvestigationCheckout {
  path: string;
  root: string;
  branch: string | null;
}
// Older task records still point at their previously prepared checkouts.
export type InvestigationRepo = (z.infer<typeof repoInput>
  | { projectId: string; mode: 'new'; baseRef?: string }
  | { projectId: string; mode: 'clone'; remote: string; branch?: string }) & {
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
  experienceCollectedAt?: string;
  experienceUpdatedAt?: string;
  experienceConfirmed?: boolean;
  experienceReferences?: string[];
  validationResults?: InvestigationValidationResult[];
}
export interface InvestigationInspection extends InvestigationCheckout {
  changes: number | null;
}

export interface InvestigationValidationResult {
  runId: string;
  projectId: string;
  title: string;
  endedAt: string;
  exitCode: number;
}

export interface InvestigationExperience {
  taskId: string;
  title: string;
  notes: string;
  confirmed: boolean;
  updatedAt: string;
  repos: { id: string; name: string }[];
  validationResults: InvestigationValidationResult[];
  referenceCount: number;
}

export interface InvestigationExperiencePage {
  items: InvestigationExperience[];
  total: number;
}

export interface InvestigationExperienceLinks {
  related: InvestigationExperience[];
  references: { taskId: string; title: string; available: boolean }[];
}
