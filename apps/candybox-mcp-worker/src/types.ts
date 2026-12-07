export interface Env {
  MCP_ACCESS_TOKEN: string;
  TEMPORARY_EMAIL_PROVIDER_CREDENTIAL?: string;
}

export type Fetcher = typeof fetch;

export type TemporaryEmailReadiness =
  | 'not_configured' | 'configured_unverified' | 'ready'
  | 'auth_failed' | 'rate_limited' | 'upstream_unavailable';
export type TemporaryEmailErrorCode =
  | 'not_configured' | 'auth_failed' | 'rate_limited'
  | 'upstream_unavailable' | 'indeterminate';

export class TemporaryEmailError extends Error {
  readonly code: TemporaryEmailErrorCode;
  constructor(code: TemporaryEmailErrorCode) {
    super(code);
    this.code = code;
    this.name = 'TemporaryEmailError';
  }
}
