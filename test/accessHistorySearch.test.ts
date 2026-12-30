import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { MAX_SEARCH_PAGES, normalizeDttm, searchAccessHistory } from '../src/accessHistorySearch.js';
import { withAccessCodeDescriptions } from '../src/accessCodes.js';
import { NBAPI_COMMANDS } from '../src/commands.js';
import { NbapiFailError } from '../src/errors.js';
import type { NetboxClient } from '../src/netboxClient.js';
import { registerEventsTools } from '../src/tools/events.js';
import { byName, FakeServer } from './testUtils.js';

type Entry = { LOGID: string; DTTM: string; READERKEY: string; PERSONID: string; TYPE: string; REASON: string };

const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString().slice(0, 19).replace('T', ' ');

/** `count` entries one minute apart from 2026-01-01 00:00, with LOGIDs 3 apart (real logs have gaps). */
function log(count: number, change: (entry: Entry, index: number) => Entry = (entry) => entry): Entry[] {
  return Array.from({ length: count }, (_, i) =>
    change({ LOGID: String(10 + i * 3), DTTM: at(i), READERKEY: i % 2 ? '190' : '191', PERSONID: '7', TYPE: '1', REASON: '' }, i)
  );
}

/** Answers GetAccessHistory the way the live controller does: newest first, or ascending after AFTERLOGID. */
function historyClient(entries: Entry[], empty: 'fail' | 'list' = 'list') {
  const calls: Array<{ command: string; params: Record<string, string> }> = [];
  const client = {
    call: async (command: string, params: Record<string, string>) => {
      calls.push({ command, params });
      if (command === NBAPI_COMMANDS.GET_READERS) {
        return { notFound: false, data: { READERS: { READER: { READERKEY: '190', DESCRIPTION: 'LOBBY' } }, NEXTKEY: '-1' } };
      }
      if (command === NBAPI_COMMANDS.GET_PERSON) {
        return { notFound: false, data: { FIRSTNAME: 'Ann', LASTNAME: 'Smith' } };
      }
      const after = params.AFTERLOGID;
      const ordered = after === undefined ? [...entries].reverse() : entries.filter((e) => Number(e.LOGID) > Number(after));
      const page = ordered.slice(0, Number(params.MAXRECORDS));
      if (page.length === 0 && empty === 'fail') throw new NbapiFailError('NOT FOUND');
      return { notFound: false, data: { ACCESSES: { ACCESS: page.length === 1 ? page[0] : page } } };
    },
  } as unknown as NetboxClient;
  return { client, calls };
}

describe('normalizeDttm', () => {
  it.each([
    ['2026-03-05', 'start', '2026-03-05 00:00:00'],
    ['2026-03-05', 'end', '2026-03-05 23:59:59'],
    ['2026-03-05 14:30', 'start', '2026-03-05 14:30:00'],
    ['2026-03-05T14:30', 'end', '2026-03-05 14:30:59'],
    ['2026-03-05 14:30:07', 'end', '2026-03-05 14:30:07'],
  ] as const)('%s (%s) -> %s', (input, edge, expected) => {
    expect(normalizeDttm(input, edge)).toBe(expected);
  });

  it.each(['2026-02-31', '2026-03-05 25:00', '03/05/2026', 'yesterday', ''])('rejects %j', (input) => {
    expect(normalizeDttm(input, 'start')).toBeUndefined();
  });
});

describe('searchAccessHistory', () => {
  it('returns exactly the records in the range, both ends inclusive, oldest first', async () => {
    const { client } = historyClient(log(5000));
    const result = await searchAccessHistory(client, { STARTDTTM: at(3000), ENDDTTM: at(3009) });
    expect(result.matches.map((m) => m.DTTM)).toEqual(Array.from({ length: 10 }, (_, i) => at(3000 + i)));
    expect(result).toMatchObject({ complete: true, matchCount: 10 });
    expect(result).not.toHaveProperty('RESUMEAFTERLOGID');
  });

  it('finds the range without scanning the whole log', async () => {
    const { client, calls } = historyClient(log(50000));
    const result = await searchAccessHistory(client, { STARTDTTM: at(40000), ENDDTTM: at(40010) });
    expect(result.matchCount).toBe(11);
    expect(calls.length).toBeLessThan(30);
  });

  it('filters by reader and adds the reader and code descriptions', async () => {
    const { client } = historyClient(log(100, (e, i) => (i === 51 ? { ...e, PERSONID: '', TYPE: '2', REASON: '15' } : e)));
    const result = await searchAccessHistory(client, { STARTDTTM: at(50), ENDDTTM: at(53), READERKEY: '190' });
    expect(result.matches.map((m) => m.DTTM)).toEqual([at(51), at(53)]);
    expect(result.matches[0]).toMatchObject({
      TYPE: '2',
      REASON: '15',
      TYPEDESCRIPTION: 'Invalid access',
      REASONDESCRIPTION: 'Card bit length mismatch',
      READERDESCRIPTION: 'LOBBY',
    });
    expect(result.matches[0]).not.toHaveProperty('FULLNAME');
  });

  it('runs to the newest record when ENDDTTM is omitted', async () => {
    const { client } = historyClient(log(1000));
    const result = await searchAccessHistory(client, { STARTDTTM: at(995) });
    expect(result).toMatchObject({ matchCount: 5, complete: true, ENDDTTM: null });
  });

  it('resolves names only when asked', async () => {
    const { client } = historyClient(log(10));
    const result = await searchAccessHistory(client, { STARTDTTM: at(9), RESOLVENAMES: true });
    expect(result.matches[0]).toMatchObject({ FULLNAME: 'Ann Smith' });
  });

  it('pages through more than MAXMATCHES records with RESUMEAFTERLOGID, losing and repeating none', async () => {
    const { client } = historyClient(log(2000));
    const seen: unknown[] = [];
    let resume: string | undefined;
    for (let call = 0; call < 10; call++) {
      const result = await searchAccessHistory(client, {
        STARTDTTM: at(500),
        ENDDTTM: at(999),
        MAXMATCHES: 150,
        RESUMEAFTERLOGID: resume,
      });
      seen.push(...result.matches.map((m) => m.DTTM));
      resume = result.RESUMEAFTERLOGID;
      if (result.complete) break;
    }
    expect(seen).toEqual(Array.from({ length: 500 }, (_, i) => at(500 + i)));
  });

  it('reports complete when the range holds exactly MAXMATCHES records', async () => {
    const { client } = historyClient(log(1000));
    const result = await searchAccessHistory(client, { STARTDTTM: at(100), ENDDTTM: at(109), MAXMATCHES: 10 });
    expect(result).toMatchObject({ matchCount: 10, complete: true });
  });

  it('reports an incomplete result, not an error, at the page cap', async () => {
    const { client } = historyClient(log(MAX_SEARCH_PAGES * 200 + 500));
    const result = await searchAccessHistory(client, { STARTDTTM: at(0), READERKEY: 'none' });
    expect(result).toMatchObject({ matchCount: 0, complete: false, recordsScanned: MAX_SEARCH_PAGES * 200 });
    expect(result.RESUMEAFTERLOGID).toBeDefined();
  });

  it('still finds records logged slightly out of order at either edge of the range', async () => {
    // Swap the timestamps of neighbours 10 apart around both edges.
    const swaps: Record<number, number> = { 495: 505, 505: 495, 595: 605, 605: 595 };
    const { client } = historyClient(log(2000, (e, i) => ({ ...e, DTTM: at(swaps[i] ?? i) })));
    const result = await searchAccessHistory(client, { STARTDTTM: at(500), ENDDTTM: at(600), MAXMATCHES: 200 });
    expect(result.matches.map((m) => m.DTTM as string).sort()).toEqual(Array.from({ length: 101 }, (_, i) => at(500 + i)));
  });

  it.each(['list', 'fail'] as const)('returns no matches for an empty log (%s)', async (empty) => {
    const { client } = historyClient([], empty);
    expect(await searchAccessHistory(client, { STARTDTTM: at(0) })).toMatchObject({ matchCount: 0, complete: true });
  });
});

describe('search_access_history tool', () => {
  const setup = () => {
    const server = new FakeServer();
    const { client, calls } = historyClient(log(100));
    registerEventsTools(server as unknown as McpServer, client, { writesEnabled: false, destructiveEnabled: false });
    return { tool: byName(server, 'search_access_history'), calls };
  };

  it('expands bare dates to whole days', async () => {
    const result = await setup().tool.handler({ STARTDTTM: '2026-01-01', ENDDTTM: '2026-01-01', MAXMATCHES: 500 });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ matchCount: 100, ENDDTTM: '2026-01-01 23:59:59' });
  });

  it.each([
    [{ STARTDTTM: 'nope' }, /valid dates/],
    [{ STARTDTTM: '2026-01-01', ENDDTTM: 'nope' }, /valid dates/],
    [{ STARTDTTM: '2026-01-02', ENDDTTM: '2026-01-01' }, /must not be before/],
  ])('rejects %j without calling the controller', async (args, message) => {
    const { tool, calls } = setup();
    const result = await tool.handler(args);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(message);
    expect(calls).toEqual([]);
  });
});

describe('withAccessCodeDescriptions', () => {
  it('describes known codes, flags undocumented ones, and leaves empty codes empty', () => {
    expect(withAccessCodeDescriptions({ TYPE: '2', REASON: '2' })).toEqual({
      TYPE: '2',
      REASON: '2',
      TYPEDESCRIPTION: 'Invalid access',
      REASONDESCRIPTION: 'Card not in S2NC database',
    });
    expect(withAccessCodeDescriptions({ TYPE: '99', REASON: '' })).toMatchObject({
      TYPEDESCRIPTION: 'Undocumented code 99',
      REASONDESCRIPTION: '',
    });
  });
});
