/**
 * The six documented NBAPI `<APIERROR>` codes and their meanings, per the
 * NBAPI error model described in "Web-Based API for S2 NetBox and S2 Global"
 * (LenelS2, doc #API-UG-14).
 */
export const API_ERROR_DESCRIPTIONS: Readonly<Record<number, string>> = {
  1: 'The API failed to initialize.',
  2: 'The API is not enabled on the system.',
  3: 'The call contains an invalid API command.',
  4: 'The API was unable to parse the command request.',
  5: 'There was an authentication failure.',
  6: 'The XML code contains an unknown command.',
};

/** Formats an APIERROR code as "<code>: <documented description>". */
export function describeApiError(code: number): string {
  const description = API_ERROR_DESCRIPTIONS[code] ?? 'Undocumented APIERROR code.';
  return `${code}: ${description}`;
}

/** An NBAPI-level failure: the response contained an `<APIERROR>` element. */
export class NbapiApiError extends Error {
  readonly code: number;

  /**
   * @param hint Optional additional context appended to the message (e.g.
   *   the R22 "Use login username/password" guidance for a code-5 failure
   *   that follows a successful re-login). Never include credentials here.
   */
  constructor(code: number, hint?: string) {
    const base = `NetBox NBAPI error ${describeApiError(code)}`;
    super(hint ? `${base} ${hint}` : base);
    this.name = 'NbapiApiError';
    this.code = code;
  }
}

/** A command-level failure: the response's `<CODE>` was `FAIL`. */
export class NbapiFailError extends Error {
  readonly errmsg: string | undefined;

  /** @param command Named in the message only when there is no `errmsg` to show. */
  constructor(errmsg: string | undefined, command?: string) {
    super(
      errmsg
        ? `NetBox NBAPI command failed: ${errmsg}`
        : `NetBox NBAPI command failed.${command ? ` ${command} returned FAIL with no error detail.` : ''}`
    );
    this.name = 'NbapiFailError';
    this.errmsg = errmsg;
  }
}
