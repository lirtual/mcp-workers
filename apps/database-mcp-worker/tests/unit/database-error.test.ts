import { describe, expect, it } from 'vitest';
import { mapDatabaseError, PublicError, toPublicError } from '../../src/errors.js';
import { ConfirmedNoSqlFailure, ConfirmedReadFailure } from '../../src/db/completion.js';

describe('database server error diagnostics', () => {
  it('retains MySQL syntax error metadata without copying driver text', () => {
    const error = mapDatabaseError({
      code: 'ER_PARSE_ERROR', errno: 1064, sqlState: '42000',
      message: 'secret query value', sql: 'secret SQL'
    });
    expect(error).toMatchObject({
      code: 'DATABASE_ERROR', message: 'The database rejected the request.',
      database: { errno: 1064, sqlstate: '42000' }
    });
    expect(JSON.stringify(error)).not.toContain('secret');
  });

  it('retains PostgreSQL SQLSTATE and preserves existing categories', () => {
    expect(mapDatabaseError({ code: '42883', severity: 'ERROR' })).toMatchObject({
      code: 'DATABASE_ERROR', database: { sqlstate: '42883' }
    });
    expect(mapDatabaseError({ code: '42501', severity: 'ERROR' })).toMatchObject({
      code: 'ACCESS_DENIED', database: { sqlstate: '42501' }
    });
    expect(mapDatabaseError({ code: 'ER_QUERY_TIMEOUT', errno: 3024, sqlState: 'HY000' })).toMatchObject({
      code: 'QUERY_TIMEOUT', database: { errno: 3024, sqlstate: 'HY000' }
    });
  });

  it('omits malformed metadata, transport codes, and unknown internal error text', () => {
    for (const cause of [
      { code: 'EPIPE' },
      { code: 'secret', sqlState: 'secret', errno: -1 },
      { sqlState: '42000\n', errno: 1.5 },
      { sqlState: 'secret query', errno: 65536 }
    ]) expect(mapDatabaseError(cause).database).toBeUndefined();
    expect(toPublicError({ code: '42883', severity: 'ERROR' }).database).toBeUndefined();
    const existing = new PublicError('READ_ONLY_VIOLATION', 'guard');
    expect(mapDatabaseError(existing)).toBe(existing);
  });

  it('preserves server facts through existing completion evidence wrappers', () => {
    const cause = { errno: 1064, code: 'ER_PARSE_ERROR', sqlState: '42000' };
    for (const error of [new ConfirmedReadFailure(cause), new ConfirmedNoSqlFailure(cause)]) {
      expect(toPublicError(error)).toBe(error);
      expect(error.database).toEqual({ errno: 1064, sqlstate: '42000' });
    }
  });
});
