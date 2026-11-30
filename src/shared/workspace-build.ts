import type { WorkspaceBuild } from './workspace-server';

declare const WORKSPACE_BUILD:WorkspaceBuild|undefined;
export const workspaceBuildInfo=typeof WORKSPACE_BUILD==='undefined'?undefined:WORKSPACE_BUILD;
