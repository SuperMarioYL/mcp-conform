/**
 * Tools spec checks — `tools/list` shape + a `tools/call` round-trip.
 *
 * These are the behavioral core: a conformant server must advertise a valid
 * `ListToolsResult` and round-trip at least one `tools/call`. We validate the
 * SDK-returned shapes with a small zod schema rather than trusting the SDK's
 * own decode, so the failing assertion can be named precisely in the matrix.
 */
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";
import type { Axis, CheckResult, ClientId } from "../adapters/types.js";

const AXIS: Axis = "behavior";

/**
 * Safety bound on the `tools/list` pagination walk. A conformant server ends
 * pagination with an absent `nextCursor`; this cap only stops a server that
 * keeps handing out cursors forever from hanging the run.
 */
const MAX_TOOL_PAGES = 100;

/** Minimal shape of a single tool entry in a ListToolsResult. */
const ToolShape = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  inputSchema: z.object({ type: z.literal("object") }).passthrough(),
});

/** Minimal shape of a CallToolResult content block. */
const ContentBlock = z
  .object({ type: z.string() })
  .passthrough();

function row(
  client: ClientId,
  check_id: string,
  status: CheckResult["status"],
  detail: string
): CheckResult {
  return { client, axis: AXIS, check_id, status, detail };
}

/**
 * Run `tools/list` and a `tools/call`. The `callArg` shapes the round-trip
 * payload for the canonical echo fixture; adapters can pass a server-specific
 * argument when they know the tool surface. `requestTimeoutMs` bounds each
 * protocol request: without it a hang-after-handshake server rides the SDK's
 * DEFAULT_REQUEST_TIMEOUT_MSEC (60s) per request, blowing the §3 "sub-30s
 * total run" contract (the same failure class the m13 OAuth-probe timeout
 * fixed for the auth axis).
 */
export async function checkTools(
  client: ClientId,
  mcpClient: Client,
  callArg: {
    toolName?: string;
    args?: Record<string, unknown>;
    /** True when the user explicitly named the tool (--tool). */
    explicit?: boolean;
  } = {},
  requestTimeoutMs?: number
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const requestOptions = requestTimeoutMs
    ? { timeout: requestTimeoutMs }
    : undefined;

  // --- tools/list shape (every page) ---
  // `tools/list` is a PaginatedResult: a server with more tools than its page
  // size returns `nextCursor`, and the remaining tools are only returned when
  // that cursor is sent back. A single request therefore under-reports the
  // tool set and falsely fails an explicitly named `--tool` that the server
  // lists on a later page, so walk the cursor chain until it ends.
  let tools: Array<z.infer<typeof ToolShape>> = [];
  try {
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      if (pages >= MAX_TOOL_PAGES) {
        const detail = `tools/list pagination did not terminate after ${MAX_TOOL_PAGES} pages`;
        results.push(row(client, "tools.list_schema", "fail", detail));
        results.push(
          row(client, "tools.call_roundtrip", "skip", "skipped: tools/list pagination")
        );
        return results;
      }
      const listed = await mcpClient.listTools(
        cursor ? { cursor } : {},
        requestOptions
      );
      pages++;
      const parsed = z.array(ToolShape).safeParse(listed.tools);
      if (!parsed.success) {
        results.push(
          row(
            client,
            "tools.list_schema",
            "fail",
            `tools/list returned an invalid ListToolsResult: ${parsed.error.issues[0]?.message ?? "unknown"}`
          )
        );
        // Without a valid list we cannot meaningfully round-trip a call.
        results.push(
          row(client, "tools.call_roundtrip", "skip", "skipped: tools/list invalid")
        );
        return results;
      }
      tools.push(...parsed.data);

      const next = listed.nextCursor;
      if (!next) break;
      // A cursor that repeats cannot advance the walk — a server bug, and
      // retrying it would loop forever.
      if (seenCursors.has(next)) {
        const detail = `tools/list pagination repeated cursor "${next}"`;
        results.push(row(client, "tools.list_schema", "fail", detail));
        results.push(
          row(client, "tools.call_roundtrip", "skip", "skipped: tools/list pagination")
        );
        return results;
      }
      seenCursors.add(next);
      cursor = next;
    }
    results.push(
      row(
        client,
        "tools.list_schema",
        "pass",
        tools.length > 0
          ? `tools/list returned ${tools.length} tool(s): ${tools.map((t) => t.name).join(", ")}`
          : "tools/list returned a valid (empty) tool list"
      )
    );
  } catch (err) {
    results.push(
      row(
        client,
        "tools.list_schema",
        "fail",
        `tools/list threw: ${errMessage(err)}`
      )
    );
    results.push(
      row(client, "tools.call_roundtrip", "skip", "skipped: tools/list threw")
    );
    return results;
  }

  // --- tools/call round-trip ---
  // A user-named tool (--tool) is an explicit request, so a server that
  // advertises no tools at all cannot satisfy it: that is the same real fail as
  // naming a tool the (non-empty) list does not contain below. The implicit
  // echo probe has nothing to call, so it stays a skip.
  const explicit = callArg.explicit === true;
  if (tools.length === 0) {
    results.push(
      row(
        client,
        "tools.call_roundtrip",
        explicit ? "fail" : "skip",
        explicit
          ? `tools/call "${callArg.toolName}" failed: tool is not advertised by the server (tools/list returned no tools)`
          : "skipped: server advertises no tools to call"
      )
    );
    return results;
  }

  // Resolve the target tool. Prefer the adapter-requested toolName; if it is
  // not advertised by this server, fall back to the first tool — but only for
  // the implicit echo-probe default. When the user explicitly named a tool
  // (--tool), a missing tool is a REAL server failure (the user's intent was
  // explicit), not a synthesized skip.
  //
  // When we fall back we must NOT force the requested tool's args (e.g. the
  // echo fixture's {message}) onto an unrelated tool — that would false-fail
  // any conformant server whose first tool needs different args (e.g. a URL).
  // Instead we derive a minimal valid arguments object from the fallback
  // tool's OWN inputSchema required fields.
  //
  // The verdict follows the same split: `fail` is reserved for an EXPLICIT
  // user request that the server cannot satisfy; any failure of the implicit
  // harness probe (echo default, or the server's first tool with synthesized
  // args) is `skip`, because it stems from the harness being unable to drive a
  // real round-trip, NOT from the server being non-conformant. This covers
  // both a tool that is not advertised at all and a same-named tool whose
  // schema does not accept the harness's guessed args. A conformant server
  // that accepts the probe args still reaches `pass`.
  const requestedTool = callArg.toolName
    ? tools.find((t) => t.name === callArg.toolName)
    : undefined;
  if (callArg.toolName && !requestedTool && explicit) {
    results.push(
      row(
        client,
        "tools.call_roundtrip",
        "fail",
        `tools/call "${callArg.toolName}" failed: tool is not advertised by the server (tools/list: ${tools.map((t) => t.name).join(", ") || "no tools"})`
      )
    );
    return results;
  }
  const targetTool = requestedTool ?? tools[0]!;
  const target = targetTool.name;
  /** True when the adapter's implicit requested tool is not on this server. */
  const isFallback = !requestedTool;
  const args = isFallback
    ? deriveMinimalArgs(targetTool.inputSchema)
    : callArg.args ?? {};
  /** Detail suffix for a skip caused by the harness probe, not the server. */
  const probeHint = "(harness probe: use --tool/--args to drive an explicit round-trip)";

  try {
    const callResult = await mcpClient.callTool(
      { name: target, arguments: args },
      undefined,
      requestOptions
    );
    const content = (callResult as { content?: unknown }).content;
    const parsed = z.array(ContentBlock).safeParse(content);
    if (!parsed.success) {
      const detail = `tools/call "${target}" returned no valid content array: ${parsed.error.issues[0]?.message ?? "unknown"}`;
      results.push(
        row(
          client,
          "tools.call_roundtrip",
          explicit ? "fail" : "skip",
          explicit ? detail : `${detail} ${probeHint}`
        )
      );
    } else if ((callResult as { isError?: boolean }).isError) {
      const detail = `tools/call "${target}" responded with isError=true`;
      results.push(
        row(
          client,
          "tools.call_roundtrip",
          explicit ? "fail" : "skip",
          explicit ? detail : `${detail} ${probeHint}`
        )
      );
    } else {
      results.push(
        row(
          client,
          "tools.call_roundtrip",
          "pass",
          `tools/call "${target}" round-tripped (${parsed.data.length} content block(s))`
        )
      );
    }
  } catch (err) {
    const detail = `tools/call "${target}" threw: ${errMessage(err)}`;
    results.push(
      row(
        client,
        "tools.call_roundtrip",
        explicit ? "fail" : "skip",
        explicit ? detail : `${detail} ${probeHint}`
      )
    );
  }

  return results;
}

/**
 * Derive a minimal valid arguments object from a tool's `inputSchema`, so a
 * fallback `tools/call` (the adapter's requested tool is not on this server)
 * does not force the requested tool's args onto an unrelated tool. For each
 * `required` property a type-appropriate placeholder is supplied; a property
 * with a `default` uses it; unknown types fall back to `null`. A schema with
 * no `required` fields yields `{}` — a conformant server must accept that.
 */
function deriveMinimalArgs(inputSchema: unknown): Record<string, unknown> {
  const schema = (inputSchema ?? {}) as Record<string, unknown>;
  const required = Array.isArray(schema.required) ? schema.required : [];
  const properties =
    schema.properties && typeof schema.properties === "object"
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : {};
  const args: Record<string, unknown> = {};
  for (const field of required) {
    if (typeof field !== "string") continue;
    const prop = properties[field];
    if (prop && "default" in prop && prop.default !== undefined) {
      args[field] = prop.default;
    } else {
      args[field] = placeholderFor(prop);
    }
  }
  return args;
}

/** Type-appropriate placeholder for a synthesized argument value. */
function placeholderFor(prop: unknown): unknown {
  if (!prop || typeof prop !== "object") return null;
  const type = (prop as Record<string, unknown>).type;
  switch (type) {
    case "string":
      return "mcp-conform-probe";
    case "integer":
    case "number":
      return 0;
    case "boolean":
      return false;
    default:
      return null;
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
