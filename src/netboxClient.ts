import { Agent, fetch as undiciFetch } from 'undici';
import type { NetboxConfig } from './config.js';
import { NBAPI_COMMANDS, type NbapiCommandName } from './commands.js';
import { NbapiApiError, NbapiFailError } from './errors.js';
import { buildRequestXml, parseResponseXml, type NbapiParams } from './xml.js';

/** Minimal fetch-compatible signature, so tests can inject a hand-rolled HTTP
 * stub instead of hitting the network. Matches the subset of the global
 * `fetch`/undici `fetch` surface this client actually uses. `headers` is
 * optional so existing test stubs that never set it keep compiling — a
 * missing `Date` header just means {@link NetboxClient.lastServerDate} stays
 * `undefined`, same as any other genuinely absent header. */
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  statusText: string;
  text(): Promise<string>;
  headers?: { get(name: string): string | null };
}>;

export interface NbapiCallResult {
  notFound: boolean;
  data: unknown;
}

type InterpretedResponse =
  | { kind: 'apierror'; code: number }
  | { kind: 'success'; data: unknown }
  | { kind: 'fail'; errmsg: string | undefined }
  | { kind: 'not_found' };

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function textOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if ('#text' in obj) return String(obj['#text']);
    return undefined;
  }
  return String(value);
}

const MAX_FAIL_DETAIL_LENGTH = 500;

/** Every piece of text under a parsed value, labelled with its element name. */
function collectText(value: unknown, label = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => collectText(item, label));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, child]) =>
      key.startsWith('@_') ? [] : collectText(child, key === '#text' || key === 'ERRMSG' ? label : key)
    );
  }
  const content = value === undefined || value === null ? '' : String(value).trim();
  if (content === '') return [];
  return [label ? `${label}: ${content}` : content];
}

/**
 * The error text of a FAIL response. Normally that is DETAILS/ERRMSG, but some
 * failures carry it elsewhere (repeated ERRMSG elements, bare text in DETAILS,
 * another element, or directly under RESPONSE), so fall back to whatever text
 * the response does hold instead of reporting a failure with no reason.
 */
function failDetail(response: Record<string, unknown>): string | undefined {
  const errmsg = textOf(asRecord(response.DETAILS).ERRMSG)?.trim();
  if (errmsg) return errmsg;
  const { CODE: _code, DETAILS: details, ...rest } = response;
  const found = [...collectText(details), ...collectText(rest)].join('; ');
  return found === '' ? undefined : found.slice(0, MAX_FAIL_DETAIL_LENGTH);
}

/**
 * Resolves the outer envelope element of a parsed NBAPI response document.
 *
 * Per the Command reference (see spec Context/Login entry) and the doc's
 * general "XML Responses" section, every NBAPI *response* is wrapped in
 * `<NETBOX sessionid="...">` — documented as "the outermost element of the
 * response." `<NETBOX-API>` is documented as the *request* wrapper only (per
 * R2) and never appears in a response, so it is deliberately not accepted
 * here as a fallback.
 */
function responseRoot(parsed: unknown): Record<string, unknown> {
  const doc = asRecord(parsed);
  return asRecord(doc.NETBOX);
}

/**
 * Interprets a parsed NBAPI response document per the documented error model:
 *
 *   <NETBOX sessionid="...">
 *     <RESPONSE command="..." num="1">
 *       <CODE>SUCCESS</CODE>
 *       <DETAILS>...every returned field lives here...</DETAILS>
 *     </RESPONSE>
 *   </NETBOX>
 *
 *  - `<APIERROR>` is nested *inside* `<RESPONSE>` (not a direct child of
 *    `<NETBOX>`) and signals an API-level failure that happens before command
 *    processing — independent of, and mutually exclusive with, `<CODE>`.
 *  - Otherwise `<RESPONSE><CODE>` is one of SUCCESS, FAIL, or NOT FOUND.
 *  - On SUCCESS or FAIL, the data/errmsg-bearing fields live inside
 *    `<DETAILS>`, not as direct children of `<RESPONSE>`. NOT FOUND typically
 *    carries no `<DETAILS>` block at all.
 */
export function interpretResponse(parsed: unknown): InterpretedResponse {
  const root = responseRoot(parsed);
  const response = asRecord(root.RESPONSE);

  if ('APIERROR' in response) {
    const raw = textOf(response.APIERROR) ?? String(response.APIERROR);
    const code = Number.parseInt(raw, 10);
    return { kind: 'apierror', code: Number.isNaN(code) ? -1 : code };
  }

  const code = textOf(response.CODE)?.trim().toUpperCase();

  if (code === 'FAIL') {
    return { kind: 'fail', errmsg: failDetail(response) };
  }
  if (code === 'NOT FOUND') {
    return { kind: 'not_found' };
  }

  // SUCCESS, or an undocumented/absent CODE: treat as a successful
  // pass-through of whatever fields the controller returned inside DETAILS.
  // A few documented examples (AddTimeSpecGroup's TIMESPECGROUPKEY) show the
  // returned key directly under <RESPONSE> rather than inside <DETAILS>, so
  // any other RESPONSE-level child elements are merged in too — DETAILS wins
  // on a name clash, and the `command`/`num` attributes are never data.
  const details = asRecord(response.DETAILS);
  const responseLevel: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(response)) {
    if (key === 'CODE' || key === 'DETAILS' || key === 'APIERROR' || key.startsWith('@_')) continue;
    responseLevel[key] = value;
  }
  return { kind: 'success', data: { ...responseLevel, ...details } };
}

/**
 * Extracts the session id established by a successful Login call.
 *
 * Per the Command reference: "On SUCCESS there is no sessionid field inside
 * the response body — the session id is the `sessionid` *attribute* on the
 * outer `<NETBOX>` response element itself." There is deliberately no
 * fallback to a `SESSIONID` body field here — the spec is explicit that no
 * such field exists on a real response, and guessing one back in is exactly
 * the kind of invented field name the spec warns against.
 */
function extractSessionIdAttr(parsed: unknown): string | undefined {
  const root = responseRoot(parsed);
  const raw = root['@_sessionid'];
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

export class NetboxClient {
  private readonly config: NetboxConfig;
  private readonly fetchImpl: FetchLike;
  private readonly agent: Agent | undefined;
  private sessionId: string | null = null;
  private loginInFlight: Promise<void> | null = null;
  private commandSeq = 0;
  private lastResponseDateHeader: string | undefined;

  constructor(config: NetboxConfig, fetchImpl?: FetchLike) {
    this.config = config;
    if (fetchImpl) {
      this.fetchImpl = fetchImpl;
      this.agent = undefined;
    } else {
      this.agent = new Agent({
        connect: config.allowInsecureTls ? { rejectUnauthorized: false } : undefined,
      });
      const agent = this.agent;
      this.fetchImpl = ((url, init) =>
        undiciFetch(url, { ...init, dispatcher: agent } as Parameters<typeof undiciFetch>[1])) as FetchLike;
    }
  }

  /** True once a session has been established and cached. Exposed for tests/diagnostics. */
  get hasSession(): boolean {
    return this.sessionId !== null;
  }

  /**
   * Wall-clock time the controller's own web server reported on the most
   * recent request, parsed from the HTTP `Date` response header. Unlike any
   * NBAPI field, this is set by the controller's HTTP stack on *every*
   * response regardless of command or outcome, so it is a badge-activity-
   * independent signal of the controller's actual clock — used by
   * `scripts/live-check-write.ts`'s clock-skew guard in preference to
   * inferring the clock from the newest access-history record. `undefined`
   * before any request has been made, or if the header is missing/unparseable.
   */
  get lastServerDate(): Date | undefined {
    if (!this.lastResponseDateHeader) return undefined;
    const date = new Date(this.lastResponseDateHeader);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }

  private nextNum(): number {
    this.commandSeq += 1;
    return this.commandSeq;
  }

  /** R6: the request path for a given command — every command uses the
   * configured NETBOX_API_PATH except TriggerEvent, which uses the
   * (separately resolved) NETBOX_EVENT_API_PATH. */
  private defaultPathFor(command: NbapiCommandName): string {
    return command === NBAPI_COMMANDS.TRIGGER_EVENT ? this.config.eventApiPath : this.config.apiPath;
  }

  /** Public hook onto {@link defaultPathFor}, so callers (e.g. the live write
   * check's supervised `--action` mode) can report which URL path a call
   * used without touching credentials or any other config field. */
  pathFor(command: NbapiCommandName): string {
    return this.defaultPathFor(command);
  }

  private async postXml(xml: string, path: string): Promise<string> {
    const url = `${this.config.baseUrl}${path}`;
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml' },
      body: xml,
    });
    this.lastResponseDateHeader = response.headers?.get('date') ?? undefined;
    if (!response.ok) {
      // Never include credentials or the request body here (R21) — only the
      // status code and the request path.
      if (response.status === 410) {
        throw new Error(
          `NetBox NBAPI HTTP error: 410 Gone at path ${path}. The controller has retired this path; ` +
            'check NETBOX_API_PATH (NetBox 6.x uses /nbws/goforms/nbapi).'
        );
      }
      throw new Error(`NetBox NBAPI HTTP error: ${response.status} ${response.statusText} at path ${path}`);
    }
    return response.text();
  }

  private async ensureSession(): Promise<void> {
    if (this.sessionId) return;
    if (!this.loginInFlight) {
      this.loginInFlight = this.login().finally(() => {
        this.loginInFlight = null;
      });
    }
    await this.loginInFlight;
  }

  private async login(): Promise<void> {
    // Login never carries a sessionid attribute and is never retried by
    // callInternal's retry-on-expiry path (that would recurse into login()).
    const xml = buildRequestXml({
      sessionId: null,
      command: NBAPI_COMMANDS.LOGIN,
      num: this.nextNum(),
      params: { USERNAME: this.config.username, PASSWORD: this.config.password },
    });
    const responseXml = await this.postXml(xml, this.config.apiPath);
    const parsed = parseResponseXml(responseXml);
    const interpreted = interpretResponse(parsed);

    if (interpreted.kind === 'apierror') {
      throw new NbapiApiError(interpreted.code);
    }
    if (interpreted.kind === 'fail') {
      throw new NbapiFailError(interpreted.errmsg);
    }
    if (interpreted.kind === 'not_found') {
      throw new Error('NetBox NBAPI Login returned NOT FOUND, which is not a valid login outcome.');
    }

    const sessionId = extractSessionIdAttr(parsed);
    if (!sessionId) {
      throw new Error('NetBox NBAPI Login succeeded but no session ID was returned by the controller.');
    }
    this.sessionId = sessionId;
  }

  /**
   * Issues one NBAPI command and returns its interpreted result.
   *
   * - Throws NbapiApiError for any <APIERROR>.
   * - Throws NbapiFailError for <CODE>FAIL</CODE>.
   * - Returns { notFound: true } (not an error) for <CODE>NOT FOUND</CODE>.
   * - On APIERROR 5 (authentication failure / expired session), the session
   *   is dropped, a single re-login is attempted, and the original command
   *   is retried exactly once before giving up.
   */
  async call(command: NbapiCommandName, params: NbapiParams = {}, path?: string): Promise<NbapiCallResult> {
    await this.ensureSession();
    return this.callInternal(command, params, true, path ?? this.defaultPathFor(command));
  }

  private async callInternal(
    command: NbapiCommandName,
    params: NbapiParams,
    allowRetryOnExpiry: boolean,
    path: string
  ): Promise<NbapiCallResult> {
    const xml = buildRequestXml({ sessionId: this.sessionId, command, num: this.nextNum(), params });
    const responseXml = await this.postXml(xml, path);
    const interpreted = interpretResponse(parseResponseXml(responseXml));

    if (interpreted.kind === 'apierror') {
      if (interpreted.code === 5 && allowRetryOnExpiry) {
        this.sessionId = null;
        // ensureSession() re-logs-in; if the re-login itself fails (e.g. with
        // its own APIERROR 5), login() throws a plain NbapiApiError with no
        // R22 hint, and that propagates straight out of here.
        await this.ensureSession();
        return this.callInternal(command, params, false, path);
      }
      if (interpreted.code === 5 && !allowRetryOnExpiry) {
        // R22: we only reach this branch after a re-login that itself
        // returned SUCCESS (otherwise ensureSession() above would have
        // thrown), yet the retried command still got APIERROR 5. This is the
        // live-observed symptom of MAC-auth mode being enabled instead of
        // session-login mode.
        throw new NbapiApiError(
          interpreted.code,
          '— the controller accepted the credentials (re-login succeeded) but rejected the session for this ' +
            'command. Check that "Use login username/password for authentication (requires setup privilege)" is ' +
            'ticked under Configuration → Site Settings → Network Controller → Data Integration.'
        );
      }
      throw new NbapiApiError(interpreted.code);
    }
    if (interpreted.kind === 'fail') {
      throw new NbapiFailError(interpreted.errmsg, command);
    }
    if (interpreted.kind === 'not_found') {
      return { notFound: true, data: undefined };
    }
    return { notFound: false, data: interpreted.data };
  }

  /** Sends Logout for any active session. Best-effort: never throws, so it is
   * always safe to call from a shutdown handler. */
  async logout(): Promise<void> {
    if (!this.sessionId) return;
    const sessionId = this.sessionId;
    this.sessionId = null;
    try {
      const xml = buildRequestXml({ sessionId, command: NBAPI_COMMANDS.LOGOUT, num: this.nextNum(), params: {} });
      await this.postXml(xml, this.config.apiPath);
    } catch {
      // Best-effort on shutdown — the process is exiting either way.
    }
  }
}
