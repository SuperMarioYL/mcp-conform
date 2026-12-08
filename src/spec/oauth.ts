/**
 * OAuth (auth-axis) spec checks — Zero-Touch OAuth *discovery shape* only.
 *
 * Scope per mvp_plan §6: v0.1 asserts the SHAPE of the discovery surface, NOT a
 * live end-to-end token grant. Two things are checked when an HTTP base URL is
 * known:
 *
 *   1. `.well-known/oauth-protected-resource` — RFC 9728 Protected Resource
 *      Metadata: a JSON document with at least `resource` and
 *      `authorization_servers`.
 *   2. The `WWW-Authenticate` challenge on a 401 — must be a `Bearer` challenge
 *      and, per RFC 9728 §5.1, should carry a `resource_metadata` parameter
 *      pointing at the metadata document above.
 *
 * stdio servers have no HTTP surface to probe, so for the canonical stdio path
 * the auth axis resolves to `skip` (optional, yellow in the matrix) rather than
 * `fail`. This keeps the echo-fixture demo honest: behavior is green, auth is a
 * yellow "not applicable over stdio" cell.
 */
import type { Axis, CheckResult, ClientId } from "../adapters/types.js";

const AXIS: Axis = "auth";

function row(
  client: ClientId,
  check_id: string,
  status: CheckResult["status"],
  detail: string
): CheckResult {
  return { client, axis: AXIS, check_id, status, detail };
}

export interface OAuthProbeOptions {
  /**
   * HTTP(S) base URL of the server's resource, if it exposes one. When absent
   * (the stdio case) the auth checks short-circuit to `skip`.
   */
  baseUrl?: string;
  /** Injectable fetch for testing; defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  /**
   * Per-probe timeout in milliseconds. Each `fetchImpl` call is wrapped in an
   * `AbortController` + `setTimeout` so a non-responsive HTTP resource (one
   * that accepts the TCP connection but never responds) is turned into a `fail`
   * row ("probe timed out after Nms") instead of stalling the CLI forever —
   * the §3 "sub-30s total run" contract. Defaults to 10000 (two probes bound
   * the worst case at ~20s, under the 30s contract).
   */
  probeTimeoutMs?: number;
}

/** One `WWW-Authenticate` challenge: its scheme plus that challenge's params. */
interface AuthChallenge {
  scheme: string;
  params: Record<string, string>;
}

/**
 * Split a `WWW-Authenticate` header into its top-level comma-separated tokens,
 * keeping commas that sit inside a quoted value in that value (RFC 7235 allows
 * a quoted auth-param value to contain commas).
 */
function splitChallengeTokens(header: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (const ch of header) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') inQuotes = !inQuotes;
    if (ch === "," && !inQuotes) {
      tokens.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  tokens.push(current);
  return tokens.map((t) => t.trim()).filter((t) => t.length > 0);
}

/** Parse the auth-params (`key="value"` / `key=value`) of one challenge. */
function parseAuthParams(text: string): Record<string, string> {
  const params: Record<string, string> = {};
  // Match key="value" or key=value pairs.
  const re = /([a-zA-Z0-9_-]+)\s*=\s*("([^"]*)"|[^,\s]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    params[m[1]!.toLowerCase()] = m[3] !== undefined ? m[3] : m[2]!;
  }
  return params;
}

/**
 * Parse a `WWW-Authenticate` header into every challenge it carries.
 *
 * RFC 7235 §4.1 defines the field as `WWW-Authenticate = 1#challenge`, so a
 * 401 may legally list several schemes (`Basic realm="api", Bearer
 * resource_metadata="..."`). Each challenge owns only its own auth-params; a
 * parameter token after the first one belongs to the challenge it follows.
 */
function parseChallenges(header: string): AuthChallenge[] {
  const challenges: AuthChallenge[] = [];
  for (const token of splitChallengeTokens(header)) {
    // A bare scheme (`Bearer`) or a scheme followed by its first param(s)
    // (`Bearer realm="x" ...`). A token that starts with `key=` is a param.
    const schemeMatch = /^([A-Za-z][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(token);
    if (schemeMatch) {
      challenges.push({
        scheme: schemeMatch[1]!,
        params: schemeMatch[2] ? parseAuthParams(schemeMatch[2]) : {},
      });
      continue;
    }
    const current = challenges[challenges.length - 1];
    if (current) Object.assign(current.params, parseAuthParams(token));
  }
  return challenges;
}

/**
 * Parse a WWW-Authenticate header and return the Bearer challenge when the
 * header lists one (RFC 9728 §5.1 grades the Bearer challenge), falling back to
 * the first challenge otherwise. Reading only the first scheme would false-fail
 * a legal `Basic realm="...", Bearer resource_metadata="..."` 401.
 */
export function parseWwwAuthenticate(header: string): {
  scheme: string;
  params: Record<string, string>;
} {
  const challenges = parseChallenges(header);
  const chosen =
    challenges.find((c) => c.scheme.toLowerCase() === "bearer") ?? challenges[0];
  if (!chosen) return { scheme: "", params: {} };
  return { scheme: chosen.scheme.toLowerCase(), params: chosen.params };
}

/** True iff s is a parseable absolute http(s) URL. RFC 9728 `resource` and
 * `authorization_servers` entries (and the WWW-Authenticate `resource_metadata`
 * param) are URLs, so a non-URL value is malformed discovery metadata, not a
 * passing shape — a conformance tool must not false-pass it. */
function isUrl(s: unknown): s is string {
  if (typeof s !== "string" || s.length === 0) return false;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Thrown when an OAuth HTTP probe exceeds its per-probe timeout. The §3
 * "sub-30s total run" contract requires that a non-responsive HTTP resource
 * (one that accepts the TCP connection but never responds) becomes a `fail`
 * auth row instead of an indefinite CLI stall. Only `client.connect` was
 * previously wrapped in a timeout; the two `fetchImpl` calls in `checkOAuth`
 * were not, so a hanging resource stalled forever with no matrix and no exit.
 */
class ProbeTimeoutError extends Error {
  constructor(ms: number) {
    super(`probe timed out after ${ms}ms`);
    this.name = "ProbeTimeoutError";
  }
}

/**
 * Run `fetchImpl(url)` bounded by a per-probe timeout. A single timer both
 * aborts the in-flight request (so a cooperative `fetch` releases its socket)
 * and rejects the race with a {@link ProbeTimeoutError}. The fetch promise is
 * also `.catch`-guarded so an abort that fires after the race has settled on
 * the timeout does not surface as an unhandled rejection (and a non-cooperative
 * fetch that ignores the signal is still bounded by the race).
 */
function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  probeTimeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ProbeTimeoutError(probeTimeoutMs));
    }, probeTimeoutMs);
  });
  const fetchP = fetchImpl(url, { ...init, signal: controller.signal });
  // Swallow the eventual AbortError once the race has settled on the timeout.
  fetchP.catch(() => {});
  return Promise.race([fetchP, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Fetch a JSON body bounded by the per-probe timeout — the timeout covers the
 * `res.json()` body read, not just the response headers.
 *
 * {@link fetchWithTimeout} clears its AbortController timer in `.finally` as
 * soon as the response headers arrive (the race settles on the fetch promise),
 * which leaves the caller's subsequent `await res.json()` outside any timeout.
 * A server that returns 200 + `content-type: application/json` then never
 * completes the body hangs `res.json()` indefinitely — reopening the m13
 * "hanging resource stalls the CLI" failure the per-probe timeout was meant to
 * close. This helper keeps the AbortController + timer alive across the body
 * read: the timer is only cleared in `.finally` once the try block (including
 * `res.json()`) settles, so a slow-dripping body is aborted and surfaced as a
 * {@link ProbeTimeoutError} ("probe timed out after Nms") instead of a stall.
 */
async function fetchJsonWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  probeTimeoutMs: number
): Promise<{ status: number; ok: boolean; doc?: unknown }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new ProbeTimeoutError(probeTimeoutMs));
    }, probeTimeoutMs);
  });
  // Swallow each promise's eventual late rejection once the other wins the
  // race: a fetch that loses to the timeout still rejects with an AbortError,
  // and the timeout that loses to fast headers still rejects — neither should
  // surface as an unhandled rejection. The abort's effect on the body read
  // surfaces via res.json() rejecting below.
  const fetchP = fetchImpl(url, { ...init, signal: controller.signal });
  fetchP.catch(() => {});
  timeout.catch(() => {});
  try {
    const res = await Promise.race([fetchP, timeout]);
    if (!res.ok) {
      return { status: res.status, ok: false };
    }
    // The timer has NOT been cleared yet — the body read is still bounded by
    // the per-probe timeout. A slow-dripping body aborts here and, because
    // `timedOut` was set, is re-thrown as a ProbeTimeoutError.
    let doc: unknown;
    try {
      doc = await res.json();
    } catch {
      if (timedOut) throw new ProbeTimeoutError(probeTimeoutMs);
      doc = undefined;
    }
    return { status: res.status, ok: true, doc };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Validate the SHAPE of a Protected Resource Metadata document (RFC 9728). */
export function validateProtectedResourceMetadata(doc: unknown): {
  ok: boolean;
  detail: string;
} {
  if (!doc || typeof doc !== "object") {
    return { ok: false, detail: "metadata is not a JSON object" };
  }
  const d = doc as Record<string, unknown>;
  if (!isUrl(d.resource)) {
    return {
      ok: false,
      detail: `metadata "resource" is not a valid http(s) URL (RFC 9728): ${JSON.stringify(d.resource)}`,
    };
  }
  // RFC 9728 §2.1: `authorization_servers` is OPTIONAL — it MAY be omitted
  // entirely when the set of authorization servers is not enumerable. Only
  // validate it when present; an absent field is conformant (`resource` is the
  // only REQUIRED member). A present-but-non-array / empty / non-URL value is
  // still malformed discovery metadata and must fail, not false-pass.
  const authServers = d.authorization_servers;
  if (authServers !== undefined) {
    if (
      !Array.isArray(authServers) ||
      authServers.length === 0 ||
      !authServers.every((s) => isUrl(s))
    ) {
      return {
        ok: false,
        detail:
          'metadata "authorization_servers" must be a non-empty http(s) URL[] (RFC 9728)',
      };
    }
  }
  // Guard the success-detail: when `authorization_servers` is absent the old
  // `d.authorization_servers.length` access threw once the field became
  // optional. Array.isArray distinguishes "validated array present" (count)
  // from "absent" (no count) without touching .length on a non-array.
  return {
    ok: true,
    detail: Array.isArray(authServers)
      ? `resource="${d.resource}", ${authServers.length} authorization_server(s)`
      : `resource="${d.resource}", no authorization_servers (RFC 9728 OPTIONAL)`,
  };
}

/**
 * Run the auth-axis checks. For stdio targets (no `baseUrl`) these are `skip`.
 * For HTTP targets they probe the discovery surface SHAPE.
 */
export async function checkOAuth(
  client: ClientId,
  opts: OAuthProbeOptions = {}
): Promise<CheckResult[]> {
  const { baseUrl } = opts;

  if (!baseUrl) {
    return [
      row(
        client,
        "oauth.protected_resource_metadata",
        "skip",
        "no HTTP surface (stdio transport): OAuth discovery is optional/not applicable"
      ),
      row(
        client,
        "oauth.www_authenticate",
        "skip",
        "no HTTP surface (stdio transport): WWW-Authenticate challenge not applicable"
      ),
    ];
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const probeTimeoutMs = opts.probeTimeoutMs ?? 10_000;
  const results: CheckResult[] = [];

  // Parse the HTTP origin up front. A malformed base URL (e.g. missing scheme)
  // throws ERR_INVALID_URL outside the per-probe try/catch blocks below, which
  // would reject the whole run and crash the CLI with no matrix. Fail both
  // auth rows gracefully instead — the CI contract is "exit 1 on a fail row".
  // (The parsed URL itself is recomputed in the metadata block below; here we
  // only validate parseability.)
  try {
    new URL(baseUrl);
  } catch (err) {
    const detail = `invalid base URL "${baseUrl}": ${errMessage(err)}`;
    results.push(
      row(client, "oauth.protected_resource_metadata", "fail", detail)
    );
    results.push(row(client, "oauth.www_authenticate", "fail", detail));
    return results;
  }

  // --- 1. Protected Resource Metadata ---
  // RFC 9728 §3.1 inserts the well-known prefix BETWEEN the host component and
  // the path component of the resource identifier (resource
  // https://host/p serves /.well-known/oauth-protected-resource/p). The
  // v0.6.0 probe asked the path-less root URL only, so a conformant resource
  // at the README's own documented shape (--base-url https://api.example.com/mcp)
  // serving only the path-inserted document false-failed with 404. When the
  // resource has a path, the legacy root URL is the compatibility fallback for
  // deployments that serve that form instead.
  //
  // A candidate counts as usable only when it answers 2xx AND its body
  // validates as Protected Resource Metadata. Falling back on the status alone
  // would leave a static host that answers the path-inserted URL with a 2xx
  // non-metadata page (an SPA catch-all) false-failing a resource whose root
  // URL does serve the document. A probe timeout is different: it escapes this
  // block (via the outer catch) so a non-responsive resource is not masked by
  // a second request.
  const parsed = new URL(baseUrl);
  const wellKnown = "/.well-known/oauth-protected-resource";
  const resourcePath = parsed.pathname.replace(/\/+$/, "");
  const metadataUrls =
    resourcePath && resourcePath !== "/"
      ? [`${parsed.origin}${wellKnown}${resourcePath}`, `${parsed.origin}${wellKnown}`]
      : [`${parsed.origin}${wellKnown}`];
  try {
    // fetchJsonWithTimeout bounds BOTH the response headers AND the res.json()
    // body read by the per-probe timeout — a slow-dripping 200 is aborted and
    // surfaced as a "probe timed out" fail instead of stalling the CLI.
    const failures: string[] = [];
    let valid: { url: string; detail: string } | undefined;
    for (const url of metadataUrls) {
      const result = await fetchJsonWithTimeout(
        fetchImpl,
        url,
        { headers: { accept: "application/json" } },
        probeTimeoutMs
      );
      if (!result.ok) {
        failures.push(
          `GET ${url} -> HTTP ${result.status} (expected 200 with metadata)`
        );
        continue;
      }
      const check = validateProtectedResourceMetadata(result.doc);
      if (check.ok) {
        valid = { url, detail: check.detail };
        break;
      }
      failures.push(
        `invalid Protected Resource Metadata at ${url}: ${check.detail}`
      );
    }
    if (valid) {
      results.push(
        row(
          client,
          "oauth.protected_resource_metadata",
          "pass",
          `valid Protected Resource Metadata at ${valid.url}: ${valid.detail}`
        )
      );
    } else {
      results.push(
        row(
          client,
          "oauth.protected_resource_metadata",
          "fail",
          failures.join("; ")
        )
      );
    }
  } catch (err) {
    results.push(
      row(
        client,
        "oauth.protected_resource_metadata",
        "fail",
        err instanceof ProbeTimeoutError
          ? `metadata ${err.message}`
          : `metadata probe threw: ${errMessage(err)}`
      )
    );
  }

  // --- 2. WWW-Authenticate challenge shape on a 401 ---
  try {
    const res = await fetchWithTimeout(
      fetchImpl,
      baseUrl,
      { headers: { accept: "application/json" } },
      probeTimeoutMs
    );
    const challenge = res.headers.get("www-authenticate");
    if (res.status !== 401) {
      results.push(
        row(
          client,
          "oauth.www_authenticate",
          res.status >= 200 && res.status < 300 ? "skip" : "fail",
          res.status >= 200 && res.status < 300
            ? `${baseUrl} -> HTTP ${res.status} (unauthenticated access allowed; no challenge to inspect)`
            : `${baseUrl} -> HTTP ${res.status} (expected 401 to inspect WWW-Authenticate)`
        )
      );
    } else if (!challenge) {
      results.push(
        row(
          client,
          "oauth.www_authenticate",
          "fail",
          "401 response carried no WWW-Authenticate header"
        )
      );
    } else {
      const { scheme, params } = parseWwwAuthenticate(challenge);
      if (scheme !== "bearer") {
        results.push(
          row(
            client,
            "oauth.www_authenticate",
            "fail",
            `WWW-Authenticate scheme is "${scheme}" (expected "Bearer")`
          )
        );
      } else if (!params.resource_metadata) {
        results.push(
          row(
            client,
            "oauth.www_authenticate",
            "fail",
            'Bearer challenge missing "resource_metadata" parameter (RFC 9728 §5.1)'
          )
        );
      } else if (!isUrl(params.resource_metadata)) {
        results.push(
          row(
            client,
            "oauth.www_authenticate",
            "fail",
            `Bearer challenge "resource_metadata" is not a valid http(s) URL (RFC 9728): ${JSON.stringify(params.resource_metadata)}`
          )
        );
      } else {
        results.push(
          row(
            client,
            "oauth.www_authenticate",
            "pass",
            `Bearer challenge points to resource_metadata=${params.resource_metadata}`
          )
        );
      }
    }
  } catch (err) {
    results.push(
      row(
        client,
        "oauth.www_authenticate",
        "fail",
        err instanceof ProbeTimeoutError
          ? `WWW-Authenticate ${err.message}`
          : `WWW-Authenticate probe threw: ${errMessage(err)}`
      )
    );
  }

  return results;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
