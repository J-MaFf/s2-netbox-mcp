import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { NBAPI_COMMANDS } from '../src/commands.js';
import { NbapiFailError } from '../src/errors.js';
import type { NetboxClient } from '../src/netboxClient.js';
import { photoFileName } from '../src/personPhoto.js';
import { registerPersonTools } from '../src/tools/person.js';
import { byName, fakeClient, FakeServer } from './testUtils.js';

const WRITES_ON = { writesEnabled: true, destructiveEnabled: false };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake image body')]);

let dir: string;
let jpeg: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'netbox-photo-'));
  jpeg = join(dir, 'photo.jpg');
  await writeFile(jpeg, JPEG);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

/** A person whose PICTUREURL changes once ModifyPerson runs, unless a command is overridden to fail. */
function setup(fail: { modify?: Error; readBack?: boolean } = {}) {
  const calls: Array<{ command: string; params: Record<string, unknown> }> = [];
  let pictureUrl = 'smith ann.jpg';
  const client = {
    call: async (command: string, params: Record<string, unknown>) => {
      calls.push({ command, params });
      if (command === NBAPI_COMMANDS.MODIFY_PERSON) {
        if (fail.modify) throw fail.modify;
        pictureUrl = String(params.PICTUREURL);
        return { notFound: false, data: { PERSONID: params.PERSONID } };
      }
      if (fail.readBack && calls.length > 1) throw new Error('timeout');
      return { notFound: false, data: { FIRSTNAME: 'Ann', LASTNAME: 'Smith', PICTUREURL: pictureUrl } };
    },
  } as unknown as NetboxClient;
  const server = new FakeServer();
  registerPersonTools(server as unknown as McpServer, client, WRITES_ON);
  return { tool: byName(server, 'set_person_photo'), calls };
}

describe('set_person_photo', () => {
  it('sends the file as Base64 with a per-person file name, and reports the old and new picture', async () => {
    const { tool, calls } = setup();
    const result = await tool.handler({ PERSONID: '_8', FILEPATH: jpeg });

    expect(calls[1]).toEqual({
      command: NBAPI_COMMANDS.MODIFY_PERSON,
      params: { PERSONID: '_8', PICTURE: JPEG.toString('base64'), PICTUREEXT: 'jpg', PICTUREURL: '_8.jpg' },
    });
    expect(result.isError).toBeUndefined();
    const [status, ...body] = result.content[0].text.split('\n');
    expect(status).toBe('SUCCESS');
    expect(JSON.parse(body.join('\n'))).toEqual({
      PERSONID: '_8',
      FIRSTNAME: 'Ann',
      LASTNAME: 'Smith',
      previousPictureUrl: 'smith ann.jpg',
      pictureUrl: '_8.jpg',
      sizeBytes: JPEG.length,
    });
  });

  it('still reports SUCCESS, with a warning, when only the read-back fails', async () => {
    const result = await setup({ readBack: true }).tool.handler({ PERSONID: '1', FILEPATH: jpeg });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('SUCCESS');
    expect(result.content[0].text).toContain('did not confirm');
  });

  it("returns the controller's error when the upload is refused", async () => {
    const result = await setup({ modify: new NbapiFailError('Failed to save picture.') }).tool.handler({ PERSONID: '1', FILEPATH: jpeg });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Failed to save picture.');
  });

  it('does not write when the person does not exist', async () => {
    const { client, calls } = fakeClient({ notFound: true, data: undefined });
    const server = new FakeServer();
    registerPersonTools(server as unknown as McpServer, client, WRITES_ON);
    await byName(server, 'set_person_photo').handler({ PERSONID: 'x', FILEPATH: jpeg });
    expect(calls.map((c) => c.command)).toEqual([NBAPI_COMMANDS.GET_PERSON]);
  });

  it('refuses a bad file before contacting the controller', async () => {
    const png = join(dir, 'fake.jpg');
    await writeFile(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d]));
    const big = join(dir, 'big.jpg');
    await writeFile(big, Buffer.concat([JPEG, Buffer.alloc(80 * 1024)]));

    const { tool, calls } = setup();
    for (const [FILEPATH, message] of [
      ['photo.jpg', /absolute path/],
      [join(dir, 'missing.jpg'), /ENOENT/],
      [png, /not a JPEG/],
      [big, /over the 80 KB limit/],
    ] as const) {
      const result = await tool.handler({ PERSONID: '1', FILEPATH });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(message);
    }
    expect(calls).toEqual([]);
    // The same file passes once the caller raises the limit.
    expect((await tool.handler({ PERSONID: '1', FILEPATH: big, MAXKB: 100 })).isError).toBeUndefined();
  });
});

describe('photoFileName', () => {
  it('is safe as a file name and distinct for distinct IDs', () => {
    expect(photoFileName('00208')).toBe('00208.jpg');
    expect(photoFileName('../a b')).toMatch(/^[A-Za-z0-9_-]+\.jpg$/);
    expect(new Set(['a b', 'a_b', 'a-b', 'ab', 'a-20-b'].map(photoFileName)).size).toBe(5);
  });
});

describe('modify_person PRINTBADGE', () => {
  it('passes the badge print request flag through to ModifyPerson', async () => {
    const { client, calls } = fakeClient();
    const server = new FakeServer();
    registerPersonTools(server as unknown as McpServer, client, WRITES_ON);
    await byName(server, 'modify_person').handler({ PERSONID: '1', PRINTBADGE: 'FALSE' });
    expect(calls[0]).toMatchObject({ command: NBAPI_COMMANDS.MODIFY_PERSON, params: { PERSONID: '1', PRINTBADGE: 'FALSE' } });
  });
});
