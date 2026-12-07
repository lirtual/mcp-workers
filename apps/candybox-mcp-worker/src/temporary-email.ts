import { DuckDuckGoTemporaryEmailProvider } from './providers/duckduckgo.ts';
import type { Env, Fetcher, TemporaryEmailReadiness } from './types.ts';

export interface TemporaryEmailProvider {
  checkReadiness(): Promise<TemporaryEmailReadiness>;
  createTemporaryEmail(): Promise<string>;
}

// Provider selection stays behind the provider-neutral temporary_email contract.
export function createTemporaryEmailProvider(env: Env, send: Fetcher = fetch): TemporaryEmailProvider {
  return new DuckDuckGoTemporaryEmailProvider(env.TEMPORARY_EMAIL_PROVIDER_CREDENTIAL, send);
}
