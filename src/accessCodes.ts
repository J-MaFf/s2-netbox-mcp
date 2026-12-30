import { text, type XmlRecord } from './paging.js';

/**
 * Meanings of the numeric TYPE/REASON codes on access-log records, from the
 * "Type Element Values" and "Reason Element Values" tables of
 * docs/reference/NetBox_API_V2.pdf (printed p. 9). Codes the guide lists as
 * unused, or doesn't list at all, are described as undocumented rather than
 * guessed at.
 */
export const ACCESS_TYPE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  '1': 'Valid access',
  '2': 'Invalid access',
  '37': 'Elevator valid access',
  '38': 'Elevator invalid access',
  '64': 'Access not completed',
};

export const ACCESS_REASON_DESCRIPTIONS: Readonly<Record<string, string>> = {
  '1': 'Card not in local database',
  '2': 'Card not in S2NC database',
  '3': 'Wrong time',
  '4': 'Wrong location',
  '5': 'Card misread',
  '6': 'Tailgate violation',
  '7': 'Anti-passback violation',
  '9': 'Wrong day',
  '14': 'Card expired',
  '15': 'Card bit length mismatch',
  '16': 'Wrong day',
  '17': 'Threat level (prevented access)',
};

export interface AccessCodeDescriptions {
  TYPEDESCRIPTION: string;
  REASONDESCRIPTION: string;
}

function describe(table: Readonly<Record<string, string>>, raw: unknown): string {
  const code = text(raw).trim();
  return code === '' ? '' : (table[code] ?? `Undocumented code ${code}`);
}

/** Adds TYPEDESCRIPTION/REASONDESCRIPTION next to a record's raw codes. An
 * empty code (REASON on a valid access) gets an empty description. */
export function withAccessCodeDescriptions<T extends XmlRecord | { TYPE: string; REASON: string }>(
  record: T
): T & AccessCodeDescriptions {
  return {
    ...record,
    TYPEDESCRIPTION: describe(ACCESS_TYPE_DESCRIPTIONS, record.TYPE),
    REASONDESCRIPTION: describe(ACCESS_REASON_DESCRIPTIONS, record.REASON),
  };
}
