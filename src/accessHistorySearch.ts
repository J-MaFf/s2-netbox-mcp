import type { NetboxClient } from './netboxClient.js';
import { NBAPI_COMMANDS } from './commands.js';
import { asRecord, asRecordList, isBareNotFoundFail, text, type XmlRecord } from './paging.js';
import { enrichWithPersonNames, type PersonEnrichment } from './personEnrichment.js';
import { fetchReaderDescriptions } from './readerDescriptions.js';
import { withAccessCodeDescriptions, type AccessCodeDescriptions } from './accessCodes.js';

/**
 * Access history by date/time range, optionally narrowed to one reader.
 *
 * The controller can't do this itself: it rejects the documented
 * OLDESTDTTM/NEWESTDTTM filters and silently ignores STARTDATE/ENDDATE (see
 * issues #47 and #84), and it has no reader filter. LOGIDs do grow with time,
 * though, and AFTERLOGID returns the first records after any LOGID in
 * ascending order. So this binary-searches LOGIDs for the start of the range
 * (about 17 one-record calls for 100,000 log entries), then pages forward
 * until it is past the end.
 *
 * Log entries aren't perfectly time-ordered: a controller clock correction or
 * a node uploading late can put neighbours out of order. The walk therefore
 * starts LOOKBACK LOGIDs early, checks every record's own DTTM, and stops only
 * after a whole page lies past the end.
 */

const PAGE_SIZE = 200;
const LOOKBACK = 200;
/** Pages read per call. Hitting it returns a RESUMEAFTERLOGID, never a silent gap. */
export const MAX_SEARCH_PAGES = 50;
const DEFAULT_MAXMATCHES = 100;

export interface SearchAccessHistoryParams {
  STARTDTTM: string;
  ENDDTTM?: string;
  READERKEY?: string;
  MAXMATCHES?: number;
  RESUMEAFTERLOGID?: string;
  RESOLVENAMES?: boolean;
}

export type AccessSearchMatch = XmlRecord & { PERSONID: string } & AccessCodeDescriptions &
  Partial<PersonEnrichment> & { READERDESCRIPTION: string };

export interface SearchAccessHistoryResult {
  STARTDTTM: string;
  ENDDTTM: string | null;
  READERKEY?: string;
  matchCount: number;
  recordsScanned: number;
  /** False when a cap ended the search before the end of the range. */
  complete: boolean;
  /** Present only when `complete` is false. */
  RESUMEAFTERLOGID?: string;
  matches: AccessSearchMatch[];
}

/** Normalizes "YYYY-MM-DD[ HH:MM[:SS]]" to "YYYY-MM-DD HH:MM:SS", which sorts
 * as plain text the same way the controller's DTTM does. A partial end value
 * covers the whole day or minute it names. Returns undefined if invalid. */
export function normalizeDttm(value: string, edge: 'start' | 'end'): string | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::(\d{2}))?)?$/.exec(value.trim());
  if (!match) return undefined;
  const [, date, minutes, seconds] = match;
  const time = `${minutes ?? (edge === 'start' ? '00:00' : '23:59')}:${seconds ?? (edge === 'start' ? '00' : '59')}`;
  const parsed = new Date(`${date}T${time}Z`);
  // The round trip rejects impossible dates such as 2026-02-31, which Date rolls over.
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 19) !== `${date}T${time}`) return undefined;
  return `${date} ${time}`;
}

async function fetchRecords(client: NetboxClient, params: Record<string, string>): Promise<XmlRecord[]> {
  try {
    const result = await client.call(NBAPI_COMMANDS.GET_ACCESS_HISTORY, params);
    return result.notFound ? [] : asRecordList(asRecord(asRecord(result.data).ACCESSES).ACCESS);
  } catch (err) {
    if (isBareNotFoundFail(err)) return [];
    throw err;
  }
}

const logIdOf = (record: XmlRecord): number => Number(text(record.LOGID));

/** The LOGID to page from so that every record at or after `start` is covered. */
async function findStartLogId(client: NetboxClient, start: string): Promise<number> {
  const [newest] = await fetchRecords(client, { MAXRECORDS: '1' });
  if (!newest) return 0;
  let low = 0;
  let high = logIdOf(newest);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const [next] = await fetchRecords(client, { AFTERLOGID: String(middle), MAXRECORDS: '1' });
    if (!next || text(next.DTTM) >= start) high = middle;
    // LOGIDs have gaps (other log entries), so skip straight to the record found.
    else low = Math.max(middle + 1, logIdOf(next));
  }
  return Math.max(0, low - LOOKBACK);
}

/** `STARTDTTM`/`ENDDTTM` must already be normalized with {@link normalizeDttm}. */
export async function searchAccessHistory(
  client: NetboxClient,
  params: SearchAccessHistoryParams
): Promise<SearchAccessHistoryResult> {
  const { STARTDTTM: start, ENDDTTM: end, READERKEY: readerKey } = params;
  const maxMatches = params.MAXMATCHES ?? DEFAULT_MAXMATCHES;
  let after = params.RESUMEAFTERLOGID !== undefined ? Number(params.RESUMEAFTERLOGID) : await findStartLogId(client, start);

  const found: XmlRecord[] = [];
  let recordsScanned = 0;
  let complete = false;

  pages: for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
    const records = await fetchRecords(client, { AFTERLOGID: String(after), MAXRECORDS: String(PAGE_SIZE) });
    for (const record of records) {
      const dttm = text(record.DTTM);
      const inRange = dttm >= start && (end === undefined || dttm <= end);
      if (inRange && (readerKey === undefined || text(record.READERKEY) === readerKey)) {
        // Stop before an extra match, so the resume point still includes it.
        if (found.length === maxMatches) break pages;
        found.push(record);
      }
      after = logIdOf(record);
      recordsScanned += 1;
    }
    const pastEnd = end !== undefined && records.every((record) => text(record.DTTM) > end);
    if (records.length < PAGE_SIZE || pastEnd) {
      complete = true;
      break;
    }
  }

  const described = found.map((record) => ({
    ...withAccessCodeDescriptions(record),
    PERSONID: text(record.PERSONID),
  }));
  const named = params.RESOLVENAMES ? await enrichWithPersonNames(client, described) : described;
  const readers = found.length > 0 ? await fetchReaderDescriptions(client) : new Map<string, string>();

  return {
    STARTDTTM: start,
    ENDDTTM: end ?? null,
    ...(readerKey !== undefined ? { READERKEY: readerKey } : {}),
    matchCount: found.length,
    recordsScanned,
    complete,
    ...(complete ? {} : { RESUMEAFTERLOGID: String(after) }),
    matches: named.map((record) => ({
      ...record,
      READERDESCRIPTION: readers.get(text((record as XmlRecord).READERKEY)) ?? '',
    })),
  };
}
