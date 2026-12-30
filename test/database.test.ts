import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PeerCertificate } from 'node:tls';
import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { loadConfigFromEnv, NetboxConfigError, type DatabaseConfig } from '../src/config.js';
import { buildTlsOptions, createReportDatabase, describeDatabaseError, ReportDatabaseError, type ReportDatabase } from '../src/database.js';
import { buildInstructions } from '../src/instructions.js';
import { registerDatabaseTools } from '../src/tools/database.js';
import { READ_ONLY_TOOL } from '../src/toolHelpers.js';
import { byName, FakeServer } from './testUtils.js';

const ENV = { NETBOX_BASE_URL: 'https://netbox.example.internal:8443/', NETBOX_USERNAME: 'u', NETBOX_PASSWORD: 'p' };
const DB: DatabaseConfig = {
  host: 'netbox.example.internal',
  port: 5432,
  name: 's2config',
  user: 'report',
  password: 'hunter2hunter2',
  tlsCertFile: undefined,
  allowInsecureTls: false,
};

// Throwaway self-signed CN=postgres certificate, generated for this test. Its key was discarded.
const TEST_PEM = `-----BEGIN CERTIFICATE-----
MIIBXDCCAQKgAwIBAgIUCAnDKN4cYYwPbz0pB+D77Qk9iMUwCgYIKoZIzj0EAwIw
EzERMA8GA1UEAwwIcG9zdGdyZXMwIBcNMjYxMjMwMTc1MTQ2WhgPMjEyNjEyMDYx
NzUxNDZaMBMxETAPBgNVBAMMCHBvc3RncmVzMFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEMII2+OnSa8KdcvGQJrEvp6snGC6tOrBvTLCyNesN9eheoeA228MqEk8R
NHkBmtpdxEhLlGEazDwZcixsHehjGKMyMDAwHQYDVR0OBBYEFA8ryk17rgqP9yss
CkGdix7D9cZ1MA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIgWv/I
z2nkyqhs6B5s5WXfgnyyP2DT7CMT+Ghv9ekMxKMCIQCoFas2hu9Ts4N13BwHX96H
qydPAZaRpWFRyyJoYH70xQ==
-----END CERTIFICATE-----
`;

type Row = Record<string, unknown>;

/** Records every query and answers them from `answers` in order. */
function setup(...answers: Row[][]) {
  const queries: Array<{ sql: string; values: readonly unknown[] }> = [];
  const db: ReportDatabase = {
    query: async (sql, values = []) => {
      queries.push({ sql, values: [...values] });
      return answers.shift() ?? [];
    },
  };
  const server = new FakeServer();
  registerDatabaseTools(server as unknown as McpServer, db, 'https://netbox.example.internal');
  const call = async (name: string, args: Row) => {
    const result = await byName(server, name).handler(args);
    return { isError: result.isError, text: result.content[0].text, json: () => JSON.parse(result.content[0].text) };
  };
  const accepts = (name: string, args: Row) => z.object(byName(server, name).schema as z.ZodRawShape).safeParse(args).success;
  return { server, queries, call, accepts };
}

describe('NETBOX_DB_* configuration', () => {
  it('is off unless NETBOX_DB_PASSWORD is set, whatever else is', () => {
    expect(loadConfigFromEnv(ENV).database).toBeUndefined();
    expect(loadConfigFromEnv({ ...ENV, NETBOX_DB_HOST: 'h', NETBOX_DB_PASSWORD: '' }).database).toBeUndefined();
  });

  it('defaults to what a controller uses, taking the host from NETBOX_BASE_URL', () => {
    expect(loadConfigFromEnv({ ...ENV, NETBOX_DB_PASSWORD: 'x' }).database).toEqual({ ...DB, password: 'x' });
  });

  it('does not inherit the NBAPI TLS opt-out', () => {
    const env = { ...ENV, NETBOX_DB_PASSWORD: 'x', NETBOX_ALLOW_INSECURE_TLS: 'true' };
    expect(loadConfigFromEnv(env).database?.allowInsecureTls).toBe(false);
    expect(loadConfigFromEnv({ ...env, NETBOX_DB_ALLOW_INSECURE_TLS: 'true' }).database?.allowInsecureTls).toBe(true);
  });

  it.each(['0', '65536', 'abc', '54 32'])('rejects port %s by variable name', (port) => {
    const load = () => loadConfigFromEnv({ ...ENV, NETBOX_DB_PASSWORD: 'x', NETBOX_DB_PORT: port });
    expect(load).toThrow(NetboxConfigError);
    expect(load).toThrow(/NETBOX_DB_PORT/);
  });
});

describe('buildTlsOptions', () => {
  const certFile = join(mkdtempSync(join(tmpdir(), 'netbox-db-')), 'cert.pem');
  writeFileSync(certFile, TEST_PEM);
  const other = { raw: Buffer.from('other'), subject: { CN: 'postgres' }, subjectaltname: '' } as unknown as PeerCertificate;

  it('verifies by default and skips verification only on the explicit opt-in', () => {
    expect(buildTlsOptions(DB)).toEqual({ rejectUnauthorized: true });
    expect(buildTlsOptions({ ...DB, allowInsecureTls: true })).toEqual({ rejectUnauthorized: false });
  });

  it('accepts exactly the pinned certificate, and hostname-checks any other', async () => {
    const { X509Certificate } = await import('node:crypto');
    const options = buildTlsOptions({ ...DB, tlsCertFile: certFile });
    expect(options.rejectUnauthorized).toBe(true);
    expect(options.ca).toBe(TEST_PEM);
    const pinned = { raw: new X509Certificate(TEST_PEM).raw } as unknown as PeerCertificate;
    expect(options.checkServerIdentity?.(DB.host, pinned)).toBeUndefined();
    expect(options.checkServerIdentity?.(DB.host, other)).toBeInstanceOf(Error);
  });

  it('reports an unreadable certificate file through the tool-facing error', async () => {
    const db = createReportDatabase({ ...DB, tlsCertFile: join(tmpdir(), 'does-not-exist.pem') });
    await expect(db.query('SELECT 1')).rejects.toThrow(/NETBOX_DB_TLS_CERT_FILE/);
  });
});

describe('describeDatabaseError', () => {
  const describeCode = (code: string, config = DB) => describeDatabaseError(Object.assign(new Error('driver text'), { code }), config).message;

  it.each([
    ['28P01', /password was rejected/],
    ['28000', /NETBOX_DB_NAME/],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', /NETBOX_DB_TLS_CERT_FILE/],
    ['ECONNREFUSED', /ODBC is enabled/],
    ['57014', /took too long/],
    ['42P01', /does not provide a view/],
    ['22008', /date\/time/],
  ])('explains %s', (code, expected) => {
    expect(describeCode(code)).toMatch(expected);
  });

  it('mentions the 15-character limit only when the password is over it, and never the password', () => {
    expect(describeCode('28P01')).not.toContain('15');
    const long = { ...DB, password: 'abcdefghijklmnop' };
    expect(describeCode('28P01', long)).toContain('first 15 characters');
    expect(describeCode('28P01', long)).not.toContain('abcdefghijklmno');
  });
});

describe('registration', () => {
  it('adds exactly five read-only tools', () => {
    const { server } = setup();
    expect(server.registrations.map((r) => r.name).sort()).toEqual([
      'credential_audit',
      'find_credential',
      'get_audit_trail',
      'search_activity',
      'who_has_access',
    ]);
    for (const tool of server.registrations) expect(tool.annotations).toEqual(READ_ONLY_TOOL);
  });

  it('mentions the tools in the server instructions only when connected', () => {
    const gate = { writesEnabled: false, destructiveEnabled: false };
    expect(buildInstructions(gate)).not.toContain('find_credential');
    expect(buildInstructions(gate, true)).toContain('find_credential');
  });
});

describe('every query', () => {
  it('is a SELECT that keeps caller text out of the SQL', async () => {
    const evil = `x'; DROP TABLE report.person; --`;
    const calls: Array<[string, Row]> = [
      ['find_credential', { CARDNUMBER: evil }],
      ['search_activity', { TYPE: evil, REASON: evil, DOOR: evil, PERSONID: evil, CARDNUMBER: evil }],
      ['get_audit_trail', { USER: evil, OBJECT: evil, FIELD: evil, VALUE: evil }],
      ['who_has_access', { ACCESSLEVEL: evil }],
      ['credential_audit', {}],
    ];
    for (const [name, args] of calls) {
      const { queries, call } = setup();
      await call(name, args);
      expect(queries.length).toBeGreaterThan(0);
      for (const { sql, values } of queries) {
        expect(sql.trimStart()).toMatch(/^SELECT/);
        expect(sql).not.toContain('DROP');
        const highest = Math.max(0, ...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
        expect(highest).toBe(values.length);
      }
    }
  });

  it('reports a database failure as a tool error', async () => {
    const server = new FakeServer();
    const db: ReportDatabase = { query: async () => Promise.reject(new ReportDatabaseError('could not connect')) };
    registerDatabaseTools(server as unknown as McpServer, db, 'https://n');
    expect(await byName(server, 'credential_audit').handler({})).toEqual({
      content: [{ type: 'text', text: 'could not connect' }],
      isError: true,
    });
  });
});

describe('find_credential', () => {
  it('asks for one extra row to detect truncation', async () => {
    const { queries, call } = setup([{ CREDENTIALID: 1 }, { CREDENTIALID: 2 }]);
    const result = (await call('find_credential', { CARDNUMBER: '0042', MAXRECORDS: 1 })).json();
    expect(result).toEqual({ returned: 1, truncated: true, records: [{ CREDENTIALID: 1 }] });
    expect(queries[0].values).toEqual(['0042', 2]);
    expect(queries[0].sql).not.toContain('NOT k.disabled');
  });

  it('filters to active credentials on request', async () => {
    const { queries, call } = setup();
    await call('find_credential', { CARDNUMBER: '42', ACTIVEONLY: true });
    expect(queries[0].sql).toContain('NOT k.disabled');
  });

  it('rejects a number that is empty once zeros are ignored', () => {
    const { accepts } = setup();
    expect(accepts('find_credential', { CARDNUMBER: '000' })).toBe(false);
    expect(accepts('find_credential', { CARDNUMBER: '0042' })).toBe(true);
  });
});

describe('search_activity', () => {
  it.each([
    ['2030-01-02', '1 day'],
    ['2030-01-02 03:04', '1 minute'],
    ['2030-01-02T03:04:05', '1 second'],
  ])('covers the whole span an end value of %s names', async (end, span) => {
    const { queries, call } = setup();
    await call('search_activity', { STARTDTTM: '2030-01-01', ENDDTTM: end });
    expect(queries[0].sql).toContain(`interval '${span}'`);
    expect(queries[0].values).toEqual(['2030-01-01', end, 101]);
  });

  it('links only unidentified-card denials to the Card Decoder', async () => {
    const { call } = setup([
      { LOGID: 5, TYPECODE: 2, REASONCODE: 2 },
      { LOGID: 4, TYPECODE: 2, REASONCODE: 15 },
      { LOGID: 3, TYPECODE: 2, REASONCODE: 4 },
      { LOGID: 2, TYPECODE: 1, REASONCODE: 2 },
    ]);
    const { records } = (await call('search_activity', {})).json();
    expect(records.map((r: Row) => r.CARDDECODERURL)).toEqual([
      'https://netbox.example.internal/carddecoder.asp?&s2logid=5',
      'https://netbox.example.internal/carddecoder.asp?&s2logid=4',
      undefined,
      undefined,
    ]);
  });

  it('validates dates and limits', () => {
    const { accepts } = setup();
    expect(accepts('search_activity', { STARTDTTM: 'yesterday' })).toBe(false);
    expect(accepts('search_activity', { MAXRECORDS: 1001 })).toBe(false);
    expect(accepts('search_activity', { STARTDTTM: '2030-01-01 10:00', BEFORELOGID: 9 })).toBe(true);
  });
});

describe('get_audit_trail', () => {
  it('warns when NetBox capped the view, even if nothing matched', async () => {
    const { call } = setup([], [{ rows: 10000, oldest: 'a', newest: 'b' }]);
    const result = (await call('get_audit_trail', {})).json();
    expect(result.returned).toBe(0);
    expect(result.coverage).toMatchObject({ capped: true, newest: 'b', warning: expect.stringContaining('Audit Trail') });
  });

  it('does not warn below the cap', async () => {
    const { call } = setup([], [{ rows: 9999, oldest: 'a', newest: 'b' }]);
    expect((await call('get_audit_trail', {})).json().coverage).toEqual({ capped: false, rows: 9999, oldest: 'a', newest: 'b' });
  });

  it('redacts password-type fields before any filter sees them', async () => {
    const { queries, call } = setup();
    await call('get_audit_trail', { VALUE: 'x' });
    const { sql } = queries[0];
    expect(sql.match(/'\[redacted\]'/g)).toHaveLength(2);
    expect(sql.indexOf('[redacted]')).toBeLessThan(sql.indexOf('strpos'));
  });
});

describe('who_has_access', () => {
  it('suggests similar names when none matches', async () => {
    const { call } = setup([], [{ NAME: 'Front Doors' }]);
    expect((await call('who_has_access', { ACCESSLEVEL: 'front' })).json()).toMatchObject({ found: false, similarNames: ['Front Doors'] });
  });

  it('looks up holders by the matched keys', async () => {
    const { queries, call } = setup([{ ACCESSLEVELKEY: 7 }], [{ PERSONID: '_1' }]);
    const result = (await call('who_has_access', { ACCESSLEVEL: 'Front Doors' })).json();
    expect(result).toMatchObject({ found: true, returned: 1, truncated: false });
    expect(queries[1].values).toEqual([[7], 101]);
  });
});

describe('credential_audit', () => {
  it('returns each check separately with the log start date', async () => {
    const { queries, call } = setup([{ CREDENTIALID: 1 }], [], [{ CREDENTIALID: 2 }], [{ starts: '2030-01-01 00:00:00' }]);
    expect((await call('credential_audit', { UNUSEDDAYS: 30 })).json()).toEqual({
      logStarts: '2030-01-01 00:00:00',
      unusedDays: 30,
      duplicateNumbers: { returned: 1, truncated: false, records: [{ CREDENTIALID: 1 }] },
      activeCardsOnInactivePeople: { returned: 0, truncated: false, records: [] },
      unusedCards: { returned: 1, truncated: false, records: [{ CREDENTIALID: 2 }] },
    });
    expect(queries[2].values).toEqual([30, 101]);
  });
});
