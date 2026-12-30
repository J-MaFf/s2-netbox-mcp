/**
 * Environment-variable configuration for the NetBox NBAPI client.
 *
 * IMPORTANT: nothing in this module (or anywhere else in src/) may write the
 * value of NETBOX_PASSWORD to a log, console, or error message (see R19).
 * Error messages below only ever reference environment variable *names*.
 */
export interface NetboxConfig {
  baseUrl: string;
  username: string;
  password: string;
  allowInsecureTls: boolean;
  apiPath: string;
  /** Resolved per R6: NETBOX_EVENT_API_PATH unset/empty -> apiPath; a
   * non-empty override is used verbatim (leading `/` added if missing). */
  eventApiPath: string;
  /** R7/R1: gates every write tool (R9-R20). */
  enableWrites: boolean;
  /** R7/R2: additionally gates the 11 destructive tools. */
  enableDestructive: boolean;
  /** R7/R23: the three reserved holiday groups used by the (stage-2) managed
   * unlock window planner, in [first, middle, last] order. */
  unlockHolidayGroups: [number, number, number] | [number, number] | [number];
  /** R7/R25/R27: name prefix for the (stage-2) managed unlock-window objects. */
  unlockNamePrefix: string;
  /** Daily-unlock-window spec R1: the single reserved holiday group used by
   * the daily recurring unlock window planner. Never a member of
   * `unlockHolidayGroups` (enforced at load time), so the two features'
   * reserved groups can never collide. */
  dailyUnlockHolidayGroup: number;
  /** Daily-unlock-window spec R1: name prefix for the managed daily-unlock-
   * window objects. */
  dailyUnlockNamePrefix: string;
  /** R7/R30 (stage-2 live write check only): the PORTALKEY the operator has
   * designated safe to physically unlock during a live write smoke test. */
  liveTestPortalKey: string | undefined;
  /** Optional reporting database; undefined (NETBOX_DB_PASSWORD unset) leaves its tools unregistered. */
  database: DatabaseConfig | undefined;
}

/** Connection to the controller's ODBC (PostgreSQL) reporting views. */
export interface DatabaseConfig {
  host: string;
  port: number;
  name: string;
  user: string;
  password: string;
  /** PEM copy of the controller's certificate: accepted as is, or as the issuer of one valid for `host`. */
  tlsCertFile: string | undefined;
  allowInsecureTls: boolean;
}

export class NetboxConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetboxConfigError';
  }
}

/**
 * The NBAPI path on NetBox 6.x, verified live against a real 6.2.0
 * controller (see spec Context). The pre-6.x doc's `/goforms/nbapi` path
 * returns HTTP 410 Gone on 6.x and is available only as an explicit
 * `NETBOX_API_PATH` override for pre-6.x controllers (R20).
 */
export const DEFAULT_NETBOX_API_PATH = '/nbws/goforms/nbapi';

/**
 * Resolves NETBOX_API_PATH per R20: unset/empty defaults to
 * DEFAULT_NETBOX_API_PATH; a non-empty override is used verbatim except that
 * a missing leading `/` is added.
 */
function resolveApiPath(raw: string | undefined): string {
  if (!raw) return DEFAULT_NETBOX_API_PATH;
  return raw.startsWith('/') ? raw : `/${raw}`;
}

/**
 * Resolves NETBOX_EVENT_API_PATH per R6: unset/empty resolves to the
 * already-resolved NETBOX_API_PATH; a non-empty override is used verbatim
 * with a missing leading `/` added (same rule as NETBOX_API_PATH itself).
 * `/appd/nbapi` is the pre-6.x documented value for this override.
 */
function resolveEventApiPath(raw: string | undefined, apiPath: string): string {
  if (!raw) return apiPath;
  return raw.startsWith('/') ? raw : `/${raw}`;
}

const TRUTHY = /^(1|true|yes)$/i;

/** Explicit opt-in only; any value other than 1/true/yes (case-insensitive)
 * is falsy, per the spec's "no silent fallback" constraint. */
function parseBool(raw: string | undefined): boolean {
  return TRUTHY.test(raw ?? '');
}

export const DEFAULT_UNLOCK_HOLIDAY_GROUPS = '8,7,6';
export const DEFAULT_UNLOCK_NAME_PREFIX = 'MCP Unlock Window';

/**
 * Validates and parses NETBOX_UNLOCK_HOLIDAY_GROUPS per R7: 1-3 distinct
 * integers in 1..8, comma-separated. Throws a one-line NetboxConfigError
 * naming the variable and the rule on any violation.
 */
function resolveUnlockHolidayGroups(raw: string | undefined): [number, number, number] | [number, number] | [number] {
  const value = raw && raw.trim() !== '' ? raw : DEFAULT_UNLOCK_HOLIDAY_GROUPS;
  const rule =
    'NETBOX_UNLOCK_HOLIDAY_GROUPS must be 1-3 distinct integers in 1..8, separated by commas (e.g. "8,7,6").';
  const parts = value.split(',').map((part) => part.trim());
  if (parts.length < 1 || parts.length > 3 || parts.some((part) => !/^[1-8]$/.test(part))) {
    throw new NetboxConfigError(rule);
  }
  const numbers = parts.map((part) => Number.parseInt(part, 10));
  if (new Set(numbers).size !== numbers.length) {
    throw new NetboxConfigError(rule);
  }
  return numbers as [number, number, number] | [number, number] | [number];
}

/**
 * Validates NETBOX_UNLOCK_NAME_PREFIX per R7: 1-40 characters, so
 * `<prefix> time specs` (the longest managed-object NAME this prefix
 * produces) still fits the NBAPI's 64-character NAME limit.
 */
function resolveUnlockNamePrefix(raw: string | undefined): string {
  const value = raw && raw.trim() !== '' ? raw : DEFAULT_UNLOCK_NAME_PREFIX;
  if (value.length < 1 || value.length > 40) {
    throw new NetboxConfigError(
      'NETBOX_UNLOCK_NAME_PREFIX must be 1-40 characters (so "<prefix> time specs" fits the 64-character NAME limit).'
    );
  }
  return value;
}

export const DEFAULT_DAILY_UNLOCK_HOLIDAY_GROUP = '5';
export const DEFAULT_DAILY_UNLOCK_NAME_PREFIX = 'MCP Daily Unlock Window';

/**
 * Validates and parses NETBOX_DAILY_UNLOCK_HOLIDAY_GROUP (daily-unlock-window
 * spec R1): exactly one integer in 1..8, and never a member of the resolved
 * NETBOX_UNLOCK_HOLIDAY_GROUPS list (so the continuous and daily features'
 * reserved holiday groups can never collide). Throws a one-line
 * NetboxConfigError naming the variable and the rule on any violation.
 */
function resolveDailyUnlockHolidayGroup(raw: string | undefined, unlockHolidayGroups: readonly number[]): number {
  const value = raw && raw.trim() !== '' ? raw.trim() : DEFAULT_DAILY_UNLOCK_HOLIDAY_GROUP;
  if (!/^[1-8]$/.test(value)) {
    throw new NetboxConfigError('NETBOX_DAILY_UNLOCK_HOLIDAY_GROUP must be a single integer in 1..8.');
  }
  const group = Number.parseInt(value, 10);
  if (unlockHolidayGroups.includes(group)) {
    throw new NetboxConfigError(
      `NETBOX_DAILY_UNLOCK_HOLIDAY_GROUP (${group}) must not be a member of NETBOX_UNLOCK_HOLIDAY_GROUPS (${unlockHolidayGroups.join(',')}) — the two features' reserved holiday groups must never collide.`
    );
  }
  return group;
}

/**
 * Validates NETBOX_DAILY_UNLOCK_NAME_PREFIX (daily-unlock-window spec R1):
 * 1-40 characters, so `<prefix> time specs` (the longest managed-object NAME
 * this prefix produces) still fits the NBAPI's 64-character NAME limit.
 */
function resolveDailyUnlockNamePrefix(raw: string | undefined): string {
  const value = raw && raw.trim() !== '' ? raw : DEFAULT_DAILY_UNLOCK_NAME_PREFIX;
  if (value.length < 1 || value.length > 40) {
    throw new NetboxConfigError(
      'NETBOX_DAILY_UNLOCK_NAME_PREFIX must be 1-40 characters (so "<prefix> time specs" fits the 64-character NAME limit).'
    );
  }
  return value;
}

/**
 * Resolves the NETBOX_DB_* variables. NETBOX_DB_PASSWORD is the on switch; the
 * rest default to what a NetBox controller uses. TLS verification has its own
 * opt-out, so NETBOX_ALLOW_INSECURE_TLS never weakens this connection too.
 */
function resolveDatabaseConfig(env: NodeJS.ProcessEnv, baseUrl: string): DatabaseConfig | undefined {
  const password = env.NETBOX_DB_PASSWORD;
  if (!password) return undefined;

  let host = env.NETBOX_DB_HOST;
  if (!host) {
    try {
      host = new URL(baseUrl).hostname;
    } catch {
      throw new NetboxConfigError('NETBOX_DB_HOST must be set, because NETBOX_BASE_URL is not a valid URL to take it from.');
    }
  }

  const port = env.NETBOX_DB_PORT || '5432';
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new NetboxConfigError('NETBOX_DB_PORT must be a port number in 1..65535.');
  }

  return {
    host,
    port: Number(port),
    name: env.NETBOX_DB_NAME || 's2config',
    user: env.NETBOX_DB_USER || 'report',
    password,
    tlsCertFile: env.NETBOX_DB_TLS_CERT_FILE || undefined,
    allowInsecureTls: parseBool(env.NETBOX_DB_ALLOW_INSECURE_TLS),
  };
}

/**
 * Reads and validates NETBOX_BASE_URL, NETBOX_USERNAME, NETBOX_PASSWORD, and
 * the optional NETBOX_ALLOW_INSECURE_TLS, NETBOX_API_PATH, NETBOX_EVENT_API_PATH,
 * NETBOX_ENABLE_WRITES, NETBOX_ENABLE_DESTRUCTIVE, NETBOX_UNLOCK_HOLIDAY_GROUPS,
 * NETBOX_UNLOCK_NAME_PREFIX, NETBOX_DAILY_UNLOCK_HOLIDAY_GROUP,
 * NETBOX_DAILY_UNLOCK_NAME_PREFIX, NETBOX_LIVE_TEST_PORTALKEY, and NETBOX_DB_*
 * from the given environment (defaults to `process.env`). Throws NetboxConfigError with a
 * single-line, actionable message (naming only the missing/invalid variable
 * name, never any value) if any required variable is missing or any
 * optional variable's value is invalid.
 */
export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): NetboxConfig {
  const baseUrl = env.NETBOX_BASE_URL;
  const username = env.NETBOX_USERNAME;
  const password = env.NETBOX_PASSWORD;

  const missing: string[] = [];
  if (!baseUrl) missing.push('NETBOX_BASE_URL');
  if (!username) missing.push('NETBOX_USERNAME');
  if (!password) missing.push('NETBOX_PASSWORD');

  if (missing.length > 0) {
    throw new NetboxConfigError(
      `Missing required environment variable(s): ${missing.join(', ')}. ` +
        'Set them in your environment (or a .env file — see .env.example) before starting the server.'
    );
  }

  const allowInsecureTls = parseBool(env.NETBOX_ALLOW_INSECURE_TLS);
  const apiPath = resolveApiPath(env.NETBOX_API_PATH);
  const unlockHolidayGroups = resolveUnlockHolidayGroups(env.NETBOX_UNLOCK_HOLIDAY_GROUPS);

  return {
    baseUrl: baseUrl!.replace(/\/+$/, ''),
    username: username!,
    password: password!,
    allowInsecureTls,
    apiPath,
    eventApiPath: resolveEventApiPath(env.NETBOX_EVENT_API_PATH, apiPath),
    enableWrites: parseBool(env.NETBOX_ENABLE_WRITES),
    enableDestructive: parseBool(env.NETBOX_ENABLE_DESTRUCTIVE),
    unlockHolidayGroups,
    unlockNamePrefix: resolveUnlockNamePrefix(env.NETBOX_UNLOCK_NAME_PREFIX),
    dailyUnlockHolidayGroup: resolveDailyUnlockHolidayGroup(env.NETBOX_DAILY_UNLOCK_HOLIDAY_GROUP, unlockHolidayGroups),
    dailyUnlockNamePrefix: resolveDailyUnlockNamePrefix(env.NETBOX_DAILY_UNLOCK_NAME_PREFIX),
    liveTestPortalKey: env.NETBOX_LIVE_TEST_PORTALKEY || undefined,
    database: resolveDatabaseConfig(env, baseUrl!),
  };
}
