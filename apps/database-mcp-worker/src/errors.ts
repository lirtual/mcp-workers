export type PublicErrorCode =
  | 'AUTH_REQUIRED'
  | 'AUTH_INVALID'
  | 'ACCESS_DENIED'
  | 'CONNECTION_NOT_FOUND'
  | 'CONNECTION_DISABLED'
  | 'CONNECTION_UNAVAILABLE'
  | 'TLS_VERIFICATION_FAILED'
  | 'CONFIGURATION_UNAVAILABLE'
  | 'ENCRYPTION_KEY_UNAVAILABLE'
  | 'REVISION_CONFLICT'
  | 'INVALID_INPUT'
  | 'MULTI_STATEMENT_REJECTED'
  | 'READ_ONLY_VIOLATION'
  | 'QUERY_TIMEOUT'
  | 'RESULT_LIMIT_EXCEEDED'
  | 'WRITE_NOT_CONFIGURED'
  | 'WRITE_LIMIT_EXCEEDED'
  | 'ADMIN_NOT_CONFIGURED'
  | 'ADMIN_OPERATION_NOT_SUPPORTED'
  | 'ADMIN_CONFIRMATION_REQUIRED'
  | 'BODY_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'DATABASE_ERROR'
  | 'INTERNAL_ERROR';

/** Database protocol metadata only; never driver messages or query values. */
export interface DatabaseErrorDiagnostic {
  readonly errno?: number;
  readonly sqlstate?: string;
}

export class PublicError extends Error {
  readonly code: PublicErrorCode;
  readonly database: DatabaseErrorDiagnostic | undefined;

  constructor(code: PublicErrorCode, message: string, database?: DatabaseErrorDiagnostic) {
    super(message);
    this.name = 'PublicError';
    this.code = code;
    this.database = database;
  }
}

interface DriverErrorLike {
  code?: unknown;
  errno?: unknown;
  sqlState?: unknown;
  severity?: unknown;
}

function driverCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value = error as DriverErrorLike;
  if (typeof value.code === 'string') return value.code;
  if (typeof value.errno === 'number') return String(value.errno);
  return undefined;
}

function sqlstate(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9A-Z]{5}$/.test(value) ? value : undefined;
}

function databaseDiagnostic(error: unknown): DatabaseErrorDiagnostic | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value = error as DriverErrorLike;
  // mysql2 exposes errno and sqlState from the server error packet.
  const errno = typeof value.errno === 'number' && Number.isInteger(value.errno)
    && value.errno > 0 && value.errno <= 65535 ? value.errno : undefined;
  // pg exposes SQLSTATE as code on a server ErrorResponse (with severity).
  // Ordinary Node transport codes such as EPIPE are not SQLSTATE.
  const state = sqlstate(value.sqlState)
    ?? (typeof value.severity === 'string' ? sqlstate(value.code) : undefined);
  if (errno === undefined && state === undefined) return undefined;
  return {
    ...(errno === undefined ? {} : { errno }),
    ...(state === undefined ? {} : { sqlstate: state })
  };
}

export function mapDatabaseError(error: unknown): PublicError {
  if (error instanceof PublicError) return error;

  const code = driverCode(error);
  const diagnostic = databaseDiagnostic(error);
  const timeoutCodes = new Set(['57014', 'ER_QUERY_TIMEOUT', '3024', 'PROTOCOL_SEQUENCE_TIMEOUT']);
  const unavailableCodes = new Set([
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'ENOTFOUND',
    'EHOSTUNREACH',
    'PROTOCOL_CONNECTION_LOST'
  ]);
  const tlsVerificationCodes = new Set([
    'HANDSHAKE_SSL_ERROR',
    'HANDSHAKE_NO_SSL_SUPPORT',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'CERT_HAS_EXPIRED',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'UNABLE_TO_GET_ISSUER_CERT',
    'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA'
  ]);
  const readOnlyCodes = new Set(['25006', 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION']);
  const deniedCodes = new Set([
    '42501',
    'ER_ACCESS_DENIED_ERROR',
    'ER_DBACCESS_DENIED_ERROR',
    'ER_TABLEACCESS_DENIED_ERROR',
    'ER_COLUMNACCESS_DENIED_ERROR',
    'ER_PROCACCESS_DENIED_ERROR',
    'ER_SPECIFIC_ACCESS_DENIED_ERROR'
  ]);

  if (code && timeoutCodes.has(code)) return new PublicError('QUERY_TIMEOUT', 'The database query timed out.', diagnostic);
  if (code && unavailableCodes.has(code)) {
    return new PublicError('CONNECTION_UNAVAILABLE', 'The database connection is unavailable.', diagnostic);
  }
  if (code && tlsVerificationCodes.has(code)) {
    return new PublicError('TLS_VERIFICATION_FAILED', 'Verified database TLS negotiation failed.', diagnostic);
  }
  if (code && readOnlyCodes.has(code)) {
    return new PublicError('READ_ONLY_VIOLATION', 'The read-only database path rejected the operation.', diagnostic);
  }
  if (code && deniedCodes.has(code)) {
    return new PublicError('ACCESS_DENIED', 'The database account is not permitted to access the requested object.', diagnostic);
  }
  return new PublicError('DATABASE_ERROR', 'The database rejected the request.', diagnostic);
}

export function toPublicError(error: unknown): PublicError {
  if (error instanceof PublicError) return error;
  return new PublicError('INTERNAL_ERROR', 'The request could not be completed.');
}
