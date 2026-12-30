import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { checkServerIdentity, type ConnectionOptions } from 'node:tls';
import { Client } from 'pg';
import type { DatabaseConfig } from './config.js';

/**
 * Read-only access to the controller's reporting database: the PostgreSQL
 * views NetBox publishes when ODBC is enabled under Network Controller ->
 * Data Integration. Optional; see `DatabaseConfig`.
 *
 * Callers pass fixed SQL with `$n` placeholders. No tool accepts SQL.
 */
export interface ReportDatabase {
  query(sql: string, values?: readonly unknown[]): Promise<Record<string, unknown>[]>;
}

const CONNECT_TIMEOUT_MS = 10_000;
const STATEMENT_TIMEOUT_MS = 20_000;

/** The web UI field for this password silently keeps only this many characters. */
const NETBOX_PASSWORD_MAX = 15;

/** An error whose message is safe and useful to show. Never holds the password. */
export class ReportDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportDatabaseError';
  }
}

/**
 * TLS is always on. With a certificate file, only that certificate (or a
 * hostname-valid one it signed) is accepted: controllers present a self-signed
 * `CN=postgres`, which can never pass a normal hostname check.
 */
export function buildTlsOptions(config: DatabaseConfig): ConnectionOptions {
  if (config.allowInsecureTls) return { rejectUnauthorized: false };
  if (!config.tlsCertFile) return { rejectUnauthorized: true };

  let pem: string;
  let pinned: X509Certificate;
  try {
    pem = readFileSync(config.tlsCertFile, 'utf8');
    pinned = new X509Certificate(pem);
  } catch {
    throw new ReportDatabaseError('NETBOX_DB_TLS_CERT_FILE could not be read as a PEM certificate.');
  }
  return {
    rejectUnauthorized: true,
    ca: pem,
    checkServerIdentity: (host, cert) => (pinned.raw.equals(cert.raw) ? undefined : checkServerIdentity(host, cert)),
  };
}

const UNREACHABLE = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ECONNRESET']);
const UNTRUSTED_CERT = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** Turns a driver error into one that says what to check. */
export function describeDatabaseError(err: unknown, config: DatabaseConfig): ReportDatabaseError {
  if (err instanceof ReportDatabaseError) return err;
  const code = String((err as { code?: unknown } | null)?.code ?? '');
  const message = err instanceof Error ? err.message : String(err);
  const fail = (text: string): ReportDatabaseError => new ReportDatabaseError(`NetBox reporting database: ${text}`);

  if (code === '28P01') {
    const tooLong = config.password.length > NETBOX_PASSWORD_MAX;
    return fail(
      'the password was rejected. Check NETBOX_DB_PASSWORD against the ODBC Report user password in NetBox.' +
        (tooLong ? ` NetBox keeps only the first ${NETBOX_PASSWORD_MAX} characters, and the configured one is longer.` : '')
    );
  }
  if (code === '28000') return fail('access was refused. Check NETBOX_DB_NAME and NETBOX_DB_USER.');
  if (UNTRUSTED_CERT.has(code)) {
    return fail('the TLS certificate is not trusted. Set NETBOX_DB_TLS_CERT_FILE to a copy of the controller\'s certificate.');
  }
  if (UNREACHABLE.has(code) || /timeout expired|terminated due to connection timeout/i.test(message)) {
    return fail('could not connect. Check that ODBC is enabled under Network Controller > Data Integration and the port is reachable.');
  }
  if (/does not support SSL/i.test(message)) return fail('the server does not offer TLS. Tick SSL next to ODBC in NetBox.');
  if (code === '57014' || /query read timeout/i.test(message)) return fail('the query took too long. Narrow the filters.');
  if (code === '42P01' || code === '42703' || code === '42501') {
    return fail(`this controller does not provide a view or column the tool needs (${message}).`);
  }
  if (code === '22007' || code === '22008') return fail('a date/time value is not valid.');
  return fail(message);
}

/** Opens one short-lived connection per call, so none is held while idle. */
export function createReportDatabase(config: DatabaseConfig): ReportDatabase {
  return {
    async query(sql, values = []) {
      let client: Client | undefined;
      try {
        client = new Client({
          host: config.host,
          port: config.port,
          database: config.name,
          user: config.user,
          password: config.password,
          ssl: buildTlsOptions(config),
          connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
          statement_timeout: STATEMENT_TIMEOUT_MS,
          query_timeout: STATEMENT_TIMEOUT_MS + 5_000,
          options: '-c default_transaction_read_only=on',
          application_name: 's2-netbox-mcp',
        });
        // A connection dropped between queries emits 'error'; unhandled, it would end the server.
        client.on('error', () => {});
        await client.connect();
        return (await client.query(sql, [...values])).rows as Record<string, unknown>[];
      } catch (err) {
        throw describeDatabaseError(err, config);
      } finally {
        await client?.end().catch(() => {});
      }
    },
  };
}
