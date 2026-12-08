/** Public contract shared by the GitHub and Cloudflare action executors. */
export type ActionExecutor = 'github' | 'cloudflare';
export type ActionType = 'task' | 'session';
export type OutputSchemaStatus = 'declared' | 'none' | 'not_declared';
export type ActionAvailability = 'available';

export type PublicActionContract = {
  action_id: string;
  executor: ActionExecutor;
  type: ActionType;
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
  output_schema_status: OutputSchemaStatus;
  output_schema?: Record<string, unknown>;
  contract_digest: string;
  availability: ActionAvailability;
  side_effect?: string;
  error_codes?: string[];
  max_input_bytes?: number;
  selected_file?: unknown;
};

/** Public approvals preserve the exact source identity needed by each executor. */
export type GitHubActionApproval = {
  executor: 'github';
  repository: string;
  repository_id: number;
  workflow_id: number;
  workflow_path: string;
  commit_sha: string;
  type: ActionType;
  contract_digest: string;
};
export type CloudflareActionApproval = {
  executor: 'cloudflare';
  action_id: string;
  provider: string;
  contract_digest: string;
  deployment_id: string | null;
};
export type ActionApproval = GitHubActionApproval | CloudflareActionApproval;

export const ACTION_ID = /^[a-z][a-z0-9_-]{0,31}\.[a-z][a-z0-9_-]{0,63}$/;
export const CLOUDFLARE_ACTION_ID = /^(?!github\.)[a-z][a-z0-9_-]{0,31}\.[a-z][a-z0-9_-]{0,63}$/;
export const GITHUB_ACTION_ID = /^github\.[a-z][a-z0-9_-]{0,63}$/;
