import {PRODUCTION_PORTAL_ENDPOINT} from './mcp-public-fetch.ts';

// The Workflow Worker holds a shared Portal service token. The Portal then
// uses its stored Gateway identity upstream, so Owner-only Configuration tools
// must never be callable through Workflow Plans (a confused-deputy boundary).
const WORKFLOW_FORBIDDEN_PORTAL_TOOL_PREFIXES=['configuration_'] as const;

export function isWorkflowPortalToolAllowed(endpoint:string,tool:string):boolean{
 if(endpoint!==PRODUCTION_PORTAL_ENDPOINT)return true;
 return !WORKFLOW_FORBIDDEN_PORTAL_TOOL_PREFIXES.some(prefix=>tool.startsWith(prefix));
}
