import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ReportDatabaseError, type ReportDatabase } from '../database.js';
import { clientGuardError, formatAsJson, READ_ONLY_TOOL, type ToolTextResult } from '../toolHelpers.js';

/**
 * Tools over the controller's reporting views (`report.*`). Registered only
 * when NETBOX_DB_PASSWORD is set. Every query is fixed and parameterized.
 *
 * View behaviour below was observed on a NetBox 6.2.0 controller; LenelS2
 * publishes no reference for these views.
 */

const DEFAULT_ROWS = 100;
const MAX_ROWS = 1000;

const PERSON_NAME = `nullif(concat_ws(' ', nullif(p.firstname, ''), nullif(p.lastname, '')), '') AS "FULLNAME"`;
const STAMP = `'YYYY-MM-DD HH24:MI:SS'`;

const maxRecords = z
  .number()
  .int()
  .min(1)
  .max(MAX_ROWS)
  .optional()
  .describe(`Optional. Maximum rows to return, 1-${MAX_ROWS} (default ${DEFAULT_ROWS}).`);

const DTTM = /^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?$/;
const dttm = (what: string) =>
  z
    .string()
    .regex(DTTM, 'Use "YYYY-MM-DD", "YYYY-MM-DD HH:MM" or "YYYY-MM-DD HH:MM:SS".')
    .optional()
    .describe(`Optional. ${what} "YYYY-MM-DD[ HH:MM[:SS]]", in the controller's own time zone.`);

/** Collects WHERE conditions and their values, keeping every value a placeholder. */
class Filters {
  readonly values: unknown[] = [];
  private readonly conditions: string[] = [];

  bind(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }

  add(condition: string): void {
    this.conditions.push(condition);
  }

  /** A partial end value covers the whole day or minute it names. */
  addRange(column: string, start: string | undefined, end: string | undefined): void {
    if (start !== undefined) this.add(`${column} >= ${this.bind(start)}::timestamp`);
    if (end !== undefined) {
      const span = end.length === 10 ? '1 day' : end.length === 16 ? '1 minute' : '1 second';
      this.add(`${column} < ${this.bind(end)}::timestamp + interval '${span}'`);
    }
  }

  /** Case-insensitive "contains"; `strpos` leaves `%` and `_` as plain text. */
  addContains(columns: string[], value: string | undefined): void {
    if (value === undefined) return;
    const placeholder = this.bind(value);
    this.add(`(${columns.map((c) => `strpos(lower(${c}), lower(${placeholder})) > 0`).join(' OR ')})`);
  }

  /** Matches either card number field, ignoring leading zeros ("00277" = "277"). */
  addCardNumber(alias: string, value: string | undefined): void {
    if (value === undefined) return;
    const wanted = `ltrim(${this.bind(value)}, '0')`;
    this.add(`(ltrim(${alias}.encodednum, '0') = ${wanted} OR ltrim(${alias}.hotstamp, '0') = ${wanted})`);
  }

  where(): string {
    return this.conditions.length > 0 ? `WHERE ${this.conditions.join(' AND ')}` : '';
  }
}

/** Queries ask for one row more than the limit, to tell "all of it" from "cut off". */
function limitRows(rows: Record<string, unknown>[], limit: number): { returned: number; truncated: boolean; records: Record<string, unknown>[] } {
  const records = rows.slice(0, limit);
  return { returned: records.length, truncated: rows.length > limit, records };
}

async function run(work: () => Promise<unknown>): Promise<ToolTextResult> {
  try {
    return { content: [{ type: 'text', text: formatAsJson(await work()) }] };
  } catch (err) {
    if (err instanceof ReportDatabaseError) return clientGuardError(err.message);
    return clientGuardError(`Unexpected error reading the NetBox reporting database: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const cardNumber = z
  .string()
  .trim()
  .regex(/[1-9A-Za-z]/, 'Must contain a digit other than 0.')
  .max(64);

export function registerDatabaseTools(server: McpServer, db: ReportDatabase, netboxBaseUrl: string): void {
  server.tool(
    'find_credential',
    'Finds every credential with a given card number across ALL card formats, with its format, facility code, status ' +
      'and owner (reads the reporting database). Matches the encoded number or hot stamp and ignores leading zeros. ' +
      'The same number under two facility codes is two different cards, so compare FACILITYCODE with the physical card.',
    {
      CARDNUMBER: cardNumber.describe('Required. Encoded card number or hot stamp, e.g. "277".'),
      ACTIVEONLY: z.boolean().optional().describe('Optional (default false). Leave out disabled credentials.'),
      MAXRECORDS: maxRecords,
    },
    READ_ONLY_TOOL,
    async ({ CARDNUMBER, ACTIVEONLY, MAXRECORDS }) =>
      run(async () => {
        const limit = MAXRECORDS ?? DEFAULT_ROWS;
        const filters = new Filters();
        filters.addCardNumber('k', CARDNUMBER);
        if (ACTIVEONLY) filters.add('NOT k.disabled');
        const rows = await db.query(
          `SELECT k.credentialkey AS "CREDENTIALID", k.encodednum AS "ENCODEDNUM", k.hotstamp AS "HOTSTAMP",
                  f.name AS "CARDFORMAT", f.facilitycode AS "FACILITYCODE", f.bitlen AS "BITLENGTH",
                  k.status AS "CARDSTATUS", k.disabled AS "DISABLED",
                  to_char(k.expiration_date, 'YYYY-MM-DD') AS "CARDEXPDATE",
                  to_char(k.last_modified_date, ${STAMP}) AS "LASTMOD",
                  p.personid AS "PERSONID", ${PERSON_NAME}, p.deleted AS "PERSONDELETED"
             FROM report.credential k
             LEFT JOIN report.cardformat f ON f.cardformatkey = k.cardformatkey
             LEFT JOIN report.person p ON p.personkey = k.personkey
             ${filters.where()}
            ORDER BY k.disabled, k.credentialkey
            LIMIT ${filters.bind(limit + 1)}`,
          filters.values
        );
        return limitRows(rows, limit);
      })
  );

  server.tool(
    'search_activity',
    'Searches the whole activity log by time, door, person, type, reason or card number, newest first (reads the ' +
      'reporting database). Covers access decisions plus unlocks, node, reader, login and backup entries. NetBox ' +
      'stores no card number for denials with reason Unknown or Card Bit Mismatch; those rows carry a CARDDECODERURL ' +
      'that a signed-in NetBox user can open to see the raw card read. For more rows, pass the last LOGID as BEFORELOGID.',
    {
      STARTDTTM: dttm('Earliest time,'),
      ENDDTTM: dttm('Latest time (a date covers the whole day),'),
      TYPE: z.string().min(1).optional().describe('Optional. Text in the entry type, e.g. "Access denied", "Unlock", "Logged in".'),
      REASON: z.string().min(1).optional().describe('Optional. Text in the reason, e.g. "Unknown", "Wrong location", "Wrong time".'),
      DOOR: z.string().min(1).optional().describe('Optional. Text in the portal or reader name.'),
      PERSONID: z.string().min(1).optional().describe('Optional. Exact PERSONID.'),
      CARDNUMBER: cardNumber.optional().describe('Optional. Encoded card number or hot stamp; leading zeros are ignored.'),
      BEFORELOGID: z.number().int().positive().optional().describe('Optional. Only entries with a lower LOGID, to page back.'),
      MAXRECORDS: maxRecords,
    },
    READ_ONLY_TOOL,
    async (args) =>
      run(async () => {
        const limit = args.MAXRECORDS ?? DEFAULT_ROWS;
        const filters = new Filters();
        filters.addRange('l.dttm', args.STARTDTTM, args.ENDDTTM);
        filters.addContains(['l.type'], args.TYPE);
        filters.addContains(['l.reason'], args.REASON);
        filters.addContains(['l.portalname', 'l.readername'], args.DOOR);
        if (args.PERSONID !== undefined) filters.add(`p.personid = ${filters.bind(args.PERSONID)}`);
        filters.addCardNumber('l', args.CARDNUMBER);
        if (args.BEFORELOGID !== undefined) filters.add(`l.logkey < ${filters.bind(args.BEFORELOGID)}`);
        const rows = await db.query(
          `SELECT l.logkey AS "LOGID", to_char(l.dttm, ${STAMP}) AS "DTTM", l.type AS "TYPE", l.reason AS "REASON",
                  l.typecode AS "TYPECODE", l.reasoncode AS "REASONCODE",
                  l.portalname AS "PORTAL", l.readername AS "READER", l.nodename AS "NODE", l.eventname AS "EVENT",
                  p.personid AS "PERSONID", ${PERSON_NAME},
                  l.encodednum AS "ENCODEDNUM", l.hotstamp AS "HOTSTAMP", l.cardformatname AS "CARDFORMAT"
             FROM report.s2logactivity l
             LEFT JOIN report.person p ON p.personkey = l.personkey
             ${filters.where()}
            ORDER BY l.logkey DESC
            LIMIT ${filters.bind(limit + 1)}`,
          filters.values
        );
        const result = limitRows(rows, limit);
        return { ...result, records: result.records.map((row) => withDecoderUrl(row, netboxBaseUrl)) };
      })
  );

  server.tool(
    'get_audit_trail',
    'Returns configuration and record changes: who changed what and when, with old and new values, newest first (reads ' +
      'the reporting database). CHECK "coverage" BEFORE CONCLUDING NOTHING CHANGED: NetBox caps this view at 10,000 ' +
      'rows in no guaranteed order, so on a busy system recent changes can be missing entirely. Password-type values ' +
      'are redacted.',
    {
      STARTDTTM: dttm('Earliest time,'),
      ENDDTTM: dttm('Latest time (a date covers the whole day),'),
      USER: z.string().min(1).optional().describe('Optional. Text in the name of the user who made the change.'),
      OBJECT: z.string().min(1).optional().describe('Optional. Text in the object type, e.g. "person", "accesscard", "portal".'),
      FIELD: z.string().min(1).optional().describe('Optional. Text in the changed field name.'),
      VALUE: z.string().min(1).optional().describe('Optional. Text in the old or new value.'),
      MAXRECORDS: maxRecords,
    },
    READ_ONLY_TOOL,
    async (args) =>
      run(async () => {
        const limit = args.MAXRECORDS ?? DEFAULT_ROWS;
        const filters = new Filters();
        filters.addRange('a.at', args.STARTDTTM, args.ENDDTTM);
        filters.addContains(['a."user"'], args.USER);
        filters.addContains(['a.data_object'], args.OBJECT);
        filters.addContains(['a.field'], args.FIELD);
        filters.addContains(['a.original_value', 'a.new_value'], args.VALUE);
        // Redaction happens inside the subquery, so VALUE cannot probe a hidden value either.
        const rows = await db.query(
          `SELECT to_char(a.at, ${STAMP}) AS "DTTM", a."user" AS "USER", a.data_object AS "OBJECT", a.field AS "FIELD",
                  a.action AS "ACTION", a.original_value AS "ORIGINALVALUE", a.new_value AS "NEWVALUE"
             FROM (SELECT date_time::timestamp AS at, "user", data_object, field::text AS field, action,
                          CASE WHEN field::text ~* '${SECRET_FIELD}' THEN '[redacted]' ELSE original_value END AS original_value,
                          CASE WHEN field::text ~* '${SECRET_FIELD}' THEN '[redacted]' ELSE new_value END AS new_value
                     FROM report.audit_trail) a
             ${filters.where()}
            ORDER BY a.at DESC
            LIMIT ${filters.bind(limit + 1)}`,
          filters.values
        );
        const [span] = await db.query(
          `SELECT count(*)::int AS rows, min(date_time) AS oldest, max(date_time) AS newest FROM report.audit_trail`
        );
        return { coverage: describeCoverage(span ?? {}), ...limitRows(rows, limit) };
      })
  );

  server.tool(
    'who_has_access',
    'Lists everyone who holds a given access level, with their active card count and any start or end dates (reads the ' +
      'reporting database). Deleted people and removed assignments are left out. The views do not say which doors a ' +
      'level opens: for a "who can open this door" question, first find the levels whose reader or reader group ' +
      'includes the door (get_access_level, get_reader_group), then call this for each.',
    {
      ACCESSLEVEL: z.string().trim().min(1).describe('Required. Full access level name, in any letter case.'),
      MAXRECORDS: maxRecords,
    },
    READ_ONLY_TOOL,
    async ({ ACCESSLEVEL, MAXRECORDS }) =>
      run(async () => {
        const limit = MAXRECORDS ?? DEFAULT_ROWS;
        const levels = await db.query(
          `SELECT accesslevelkey AS "ACCESSLEVELKEY", name AS "NAME", description AS "DESCRIPTION", is_disabled AS "DISABLED",
                  readerkey AS "READERKEY", readergroupkey AS "READERGROUPKEY", partitionkey AS "PARTITIONKEY"
             FROM report.accesslevel WHERE lower(name) = lower($1) ORDER BY accesslevelkey`,
          [ACCESSLEVEL]
        );
        if (levels.length === 0) {
          const similar = await db.query(
            `SELECT name AS "NAME" FROM report.accesslevel WHERE strpos(lower(name), lower($1)) > 0 ORDER BY name LIMIT 25`,
            [ACCESSLEVEL]
          );
          return { found: false, message: `No access level is named "${ACCESSLEVEL}".`, similarNames: similar.map((row) => row.NAME) };
        }
        const rows = await db.query(
          `SELECT p.personid AS "PERSONID", ${PERSON_NAME}, x.accesslevelkey AS "ACCESSLEVELKEY",
                  to_char(x.al_activation_dt, 'YYYY-MM-DD') AS "ACTDATE", to_char(x.al_expiration_dt, 'YYYY-MM-DD') AS "EXPDATE",
                  to_char(p.expdate, ${STAMP}) AS "PERSONEXPDATE",
                  (SELECT count(*)::int FROM report.credential k WHERE k.personkey = p.personkey AND NOT k.disabled) AS "ACTIVECARDS"
             FROM report.persontoaccesslevel x
             JOIN report.person p ON p.personkey = x.personkey
            WHERE x.accesslevelkey = ANY($1::int[]) AND x.deleted IS NOT TRUE AND p.deleted IS NOT TRUE
            ORDER BY lower(p.lastname), lower(p.firstname), p.personid
            LIMIT $2`,
          [levels.map((level) => level.ACCESSLEVELKEY), limit + 1]
        );
        return { found: true, accessLevels: levels, ...limitRows(rows, limit) };
      })
  );

  server.tool(
    'credential_audit',
    'Checks active credentials for cleanup problems (reads the reporting database): the same card number on more than ' +
      'one active credential, active cards on deleted or expired people, and active cards not used for a number of ' +
      'days. "Unused" is judged only from the activity log, which starts at logStarts. A duplicate number under ' +
      'different facility codes can be legitimate.',
    {
      UNUSEDDAYS: z
        .number()
        .int()
        .min(1)
        .max(3650)
        .optional()
        .describe('Optional (default 90). Report cards with no granted access, and no edit to the card, in this many days.'),
      MAXRECORDS: maxRecords,
    },
    READ_ONLY_TOOL,
    async ({ UNUSEDDAYS, MAXRECORDS }) =>
      run(async () => {
        const limit = MAXRECORDS ?? DEFAULT_ROWS;
        const days = UNUSEDDAYS ?? 90;
        const card = `k.credentialkey AS "CREDENTIALID", k.encodednum AS "ENCODEDNUM", k.hotstamp AS "HOTSTAMP",
                      f.name AS "CARDFORMAT", f.facilitycode AS "FACILITYCODE", p.personid AS "PERSONID", ${PERSON_NAME}`;
        const from = `FROM report.credential k
                      LEFT JOIN report.cardformat f ON f.cardformatkey = k.cardformatkey
                      LEFT JOIN report.person p ON p.personkey = k.personkey`;
        const duplicates = await db.query(
          `SELECT ${card} ${from}
             JOIN (SELECT ltrim(encodednum, '0') AS number FROM report.credential
                    WHERE NOT disabled AND ltrim(encodednum, '0') <> ''
                    GROUP BY 1 HAVING count(*) > 1) d ON d.number = ltrim(k.encodednum, '0')
            WHERE NOT k.disabled ORDER BY d.number, k.credentialkey LIMIT $1`,
          [limit + 1]
        );
        const inactivePeople = await db.query(
          `SELECT ${card}, p.deleted AS "PERSONDELETED", to_char(p.expdate, ${STAMP}) AS "PERSONEXPDATE" ${from}
            WHERE NOT k.disabled AND (p.personkey IS NULL OR p.deleted OR p.expdate < localtimestamp)
            ORDER BY k.credentialkey LIMIT $1`,
          [limit + 1]
        );
        const unused = await db.query(
          `SELECT ${card}, to_char(u.last_used, ${STAMP}) AS "LASTUSED", to_char(k.last_modified_date, ${STAMP}) AS "LASTMOD" ${from}
             LEFT JOIN (SELECT encodednum, cardformatname, max(dttm) AS last_used FROM report.s2logactivity
                         WHERE typecode = 1 GROUP BY 1, 2) u ON u.encodednum = k.encodednum AND u.cardformatname = f.name
            WHERE NOT k.disabled
              AND (u.last_used IS NULL OR u.last_used < localtimestamp - make_interval(days => $1))
              AND (k.last_modified_date IS NULL OR k.last_modified_date < localtimestamp - make_interval(days => $1))
            ORDER BY u.last_used NULLS FIRST, k.credentialkey LIMIT $2`,
          [days, limit + 1]
        );
        const [log] = await db.query(`SELECT to_char(min(dttm), ${STAMP}) AS starts FROM report.s2logactivity`);
        return {
          logStarts: log?.starts ?? null,
          unusedDays: days,
          duplicateNumbers: limitRows(duplicates, limit),
          activeCardsOnInactivePeople: limitRows(inactivePeople, limit),
          unusedCards: limitRows(unused, limit),
        };
      })
  );
}

const SECRET_FIELD = 'password$|^pin$|secret|token';

const ACCESS_DENIED = 2;
/** Denials logged with no card number: 2 = Unknown, 15 = Card Bit Mismatch. */
const UNIDENTIFIED_CARD_REASONS = new Set([2, 15]);

function withDecoderUrl(row: Record<string, unknown>, baseUrl: string): Record<string, unknown> {
  if (row.TYPECODE !== ACCESS_DENIED || !UNIDENTIFIED_CARD_REASONS.has(row.REASONCODE as number)) return row;
  return { ...row, CARDDECODERURL: `${baseUrl}/carddecoder.asp?&s2logid=${String(row.LOGID)}` };
}

/** `report.audit_trail` is defined in NetBox with `LIMIT 10000` and no ORDER BY. */
const AUDIT_VIEW_CAP = 10_000;

function describeCoverage(span: Record<string, unknown>): Record<string, unknown> {
  const rows = Number(span.rows ?? 0);
  const capped = rows >= AUDIT_VIEW_CAP;
  return {
    oldest: span.oldest ?? null,
    newest: span.newest ?? null,
    rows,
    capped,
    ...(capped
      ? { warning: `NetBox cut this view off at ${AUDIT_VIEW_CAP} rows. Changes are missing, including any after "newest". For those, use NetBox's own Audit Trail report (Administration > Reports > History).` }
      : {}),
  };
}
