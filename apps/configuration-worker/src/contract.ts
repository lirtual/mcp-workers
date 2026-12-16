import {z} from 'zod';

export const configurationScopeName=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
export const configurationEntryNamePattern=/^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const configurationEntryName=z.string().regex(configurationEntryNamePattern);
export type ConfigurationScope={project:string;environment:string};
export type ConfigurationKey={kind:'variable'|'secret';name:string};
export const taskConfigurationSchema=z.strictObject({
 project:configurationScopeName,environment:configurationScopeName,
 keys:z.array(z.strictObject({kind:z.enum(['variable','secret']),name:configurationEntryName})).min(1).max(32),
}).refine(value=>new Set(value.keys.map(key=>key.name)).size===value.keys.length);
export type TaskConfiguration=z.infer<typeof taskConfigurationSchema>;

type ErrorCode='configuration_invalid'|'configuration_missing'|'configuration_scope_missing'|
 'configuration_key_missing'|'configuration_conflict'|'configuration_storage_unavailable'|
 'configuration_decrypt_failed'|'configuration_encrypt_failed'|'configuration_backup_failed'|
 'configuration_identity_invalid'|'configuration_name_conflict'|'configuration_lost'|'configuration_not_initialized';
export class ConfigurationError extends Error {
 readonly code:ErrorCode;
 constructor(code:ErrorCode){super(code);this.code=code;this.name='ConfigurationError';}
}
// HTTP Steps may reference more keys than GitHub Task's independent 32-key declaration limit.
export const requestSchema=z.strictObject({project:configurationScopeName,environment:configurationScopeName,
 keys:z.array(z.strictObject({kind:z.enum(['variable','secret']),name:configurationEntryName}))
}).refine(x=>new Set(x.keys.map(k=>k.kind+':'+k.name)).size===x.keys.length);
export type ConfigurationReadRequest=z.infer<typeof requestSchema>;
export type ConfigurationReadResult={ok:true;values:Record<string,string>}|{ok:false;code:ConfigurationError['code']};

