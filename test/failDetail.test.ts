import { describe, expect, it } from 'vitest';
import { NbapiFailError } from '../src/errors.js';
import { interpretResponse } from '../src/netboxClient.js';
import { parseResponseXml } from '../src/xml.js';

const errmsg = (inner: string): string | undefined => {
  const result = interpretResponse(parseResponseXml(`<NETBOX sessionid="secret"><RESPONSE command="SearchPersonData" num="1"><CODE>FAIL</CODE>${inner}</RESPONSE></NETBOX>`));
  if (result.kind !== 'fail') throw new Error(`expected fail, got ${result.kind}`);
  return result.errmsg;
};

describe('FAIL response detail', () => {
  it.each([
    ['a plain ERRMSG', '<DETAILS><ERRMSG>Missing LASTNAME</ERRMSG></DETAILS>', 'Missing LASTNAME'],
    ['only the ERRMSG when other fields are present', '<DETAILS><ERRMSG>Bad</ERRMSG><NEXTKEY>-1</NEXTKEY></DETAILS>', 'Bad'],
    ['repeated ERRMSG elements', '<DETAILS><ERRMSG>One</ERRMSG><ERRMSG>Two</ERRMSG></DETAILS>', 'One; Two'],
    ['an ERRMSG with nested content', '<DETAILS><ERRMSG><REASON>Busy</REASON></ERRMSG></DETAILS>', 'REASON: Busy'],
    ['bare text in DETAILS', '<DETAILS>NOT FOUND</DETAILS>', 'NOT FOUND'],
    ['another element in DETAILS', '<DETAILS><ERROR>Buffer full</ERROR></DETAILS>', 'ERROR: Buffer full'],
    ['an ERRMSG outside DETAILS', '<ERRMSG>Outside</ERRMSG>', 'Outside'],
  ])('reports %s', (_name, inner, expected) => {
    expect(errmsg(inner)).toBe(expected);
  });

  it.each(['', '<DETAILS></DETAILS>', '<DETAILS><ERRMSG></ERRMSG></DETAILS>'])('reports nothing for %j', (inner) => {
    expect(errmsg(inner)).toBeUndefined();
  });

  it('caps runaway detail', () => {
    expect(errmsg(`<DETAILS>${'x'.repeat(5000)}</DETAILS>`)).toHaveLength(500);
  });

  it('names the command when the controller gave no reason', () => {
    expect(new NbapiFailError(undefined, 'SearchPersonData').message).toBe(
      'NetBox NBAPI command failed. SearchPersonData returned FAIL with no error detail.'
    );
  });
});
