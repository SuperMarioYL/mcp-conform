/**
 * v0.9.0 amendment regression tests.
 *
 * Each block pins one milestone:
 *   - m1_fix_explicit_tool_verdicts: `fail` follows the user's explicit --tool
 *     intent; a harness-driven probe skips when it cannot drive a round-trip.
 *   - m2_fix_www_authenticate_multi_challenge: a legal multi-challenge
 *     WWW-Authenticate header is parsed per challenge and the Bearer one wins.
 *   - m3_fix_usage_exit_code_two: `run` with no server command is a usage error
 *     (exit 2), not the CLI's conformance-fail code (exit 1).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { checkTools } from "../src/spec/tools.js";
import { checkOAuth, parseWwwAuthenticate } from "../src/spec/oauth.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const cliPath = resolve(repoRoot, "dist/cli.js");
const echoServer = resolve(repoRoot, "dist/fixtures/echo-server/server.js");

interface CliRun {
  status: number;
  stdout: string;
  stderr: string;
}

/** Run the built CLI and capture its exit status even when it is non-zero. */
function runCli(args: string[]): CliRun {
  try {
    const stdout = execFileSync(process.execPath, [cliPath, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

/**
 * Run `fn` with a stdio server script written to a temp dir. Commander parses
 * `-e` as one of its own flags, so CLI-level tests launch a real file.
 */
function withServerScript<T>(source: string, fn: (scriptPath: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "mcp-conform-v090-"));
  try {
    const scriptPath = join(dir, "server.cjs");
    writeFileSync(scriptPath, source);
    return fn(scriptPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A stdio MCP server that advertises no tools at all. */
const noToolsServer = `
let acc = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  acc += d;
  let i;
  while ((i = acc.indexOf("\\n")) !== -1) {
    const line = acc.slice(0, i); acc = acc.slice(i + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize" && msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notools", version: "0.0.0" } } }) + "\\n");
    } else if (msg.method === "tools/list" && msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) + "\\n");
    } else if (msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } }) + "\\n");
    }
  }
});
`;

/**
 * A stdio MCP server whose tool is literally named `echo` but takes `{text}`,
 * not the harness default `{message}`. It answers JSON-RPC -32602 for a call
 * without `text` — conformant behaviour for invalid params.
 */
const echoTextServer = `
let acc = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  acc += d;
  let i;
  while ((i = acc.indexOf("\\n")) !== -1) {
    const line = acc.slice(0, i); acc = acc.slice(i + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === "initialize" && msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo-text", version: "0.0.0" } } }) + "\\n");
    } else if (msg.method === "tools/list" && msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] } }) + "\\n");
    } else if (msg.method === "tools/call" && msg.id !== undefined) {
      const a = (msg.params && msg.params.arguments) || {};
      if (typeof a.text === "string") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: a.text }] } }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid params: text is required" } }) + "\\n");
      }
    } else if (msg.id !== undefined) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } }) + "\\n");
    }
  }
});
`;

const textTool = {
  name: "echo",
  inputSchema: {
    type: "object" as const,
    properties: { text: { type: "string" } },
    required: ["text"],
  },
};

describe("v0.9.0 amendments", () => {
  describe("m1_fix_explicit_tool_verdicts", () => {
    it("fails an explicitly named tool when the server advertises no tools (was: skip + exit 0)", async () => {
      const fakeClient = {
        listTools: async () => ({ tools: [] }),
        callTool: async () => {
          throw new Error("must not be called: no tools are advertised");
        },
      } as unknown as Client;

      const rows = await checkTools("claude-code", fakeClient, {
        toolName: "echo",
        explicit: true,
      });
      const call = rows.find((r) => r.check_id === "tools.call_roundtrip");
      expect(call?.status).toBe("fail");
      expect(call?.detail).toContain('tools/call "echo" failed');
      expect(call?.detail).toContain("not advertised");
    });

    it("keeps the implicit probe on a zero-tool server a skip", async () => {
      const fakeClient = {
        listTools: async () => ({ tools: [] }),
        callTool: async () => ({ content: [] }),
      } as unknown as Client;

      const rows = await checkTools("claude-code", fakeClient, {});
      const call = rows.find((r) => r.check_id === "tools.call_roundtrip");
      expect(call?.status).toBe("skip");
      expect(call?.detail).toContain("no tools to call");
    });

    it("CLI: --tool against a zero-tool server exits 1 with a fail cell", () => {
      withServerScript(noToolsServer, (scriptPath) => {
        const out = runCli([
          "run",
          process.execPath,
          scriptPath,
          "--tool",
          "echo",
          "--json",
        ]);
        expect(out.status).toBe(1);
        const view = JSON.parse(out.stdout) as {
          cells: Array<{ client: string; axis: string; status: string }>;
        };
        const behavior = view.cells.find(
          (c) => c.client === "claude-code" && c.axis === "behavior"
        );
        expect(behavior?.status).toBe("fail");
      });
    });

    it("skips the implicit probe when a same-named echo tool rejects the harness args (was: hard fail)", async () => {
      const fakeClient = {
        listTools: async () => ({ tools: [textTool] }),
        callTool: async () => {
          throw new Error("MCP error -32602: Invalid params: text is required");
        },
      } as unknown as Client;

      // The adapter's implicit ECHO_CALL: toolName "echo", no explicit flag.
      const rows = await checkTools("claude-code", fakeClient, {
        toolName: "echo",
        args: { message: "mcp-conform ping" },
      });
      const call = rows.find((r) => r.check_id === "tools.call_roundtrip");
      expect(call?.status).toBe("skip");
      expect(call?.detail).toContain("text is required");
      expect(call?.detail).toContain("harness probe");
    });

    it("CLI: implicit probe of an echo-with-{text} server exits 0", () => {
      withServerScript(echoTextServer, (scriptPath) => {
        const out = runCli(["run", process.execPath, scriptPath, "--json"]);
        expect(out.status).toBe(0);
        const view = JSON.parse(out.stdout) as {
          cells: Array<{ client: string; axis: string; status: string }>;
        };
        const behavior = view.cells.find(
          (c) => c.client === "claude-code" && c.axis === "behavior"
        );
        expect(behavior?.status).toBe("pass");
      });
    });

    it("an explicit --tool with matching args still passes", async () => {
      const fakeClient = {
        listTools: async () => ({ tools: [textTool] }),
        callTool: async (req: { name: string }) => ({
          content: [{ type: "text", text: `ok:${req.name}` }],
        }),
      } as unknown as Client;

      const rows = await checkTools("claude-code", fakeClient, {
        toolName: "echo",
        args: { text: "hi" },
        explicit: true,
      });
      const call = rows.find((r) => r.check_id === "tools.call_roundtrip");
      expect(call?.status).toBe("pass");
    });
  });

  describe("m2_fix_www_authenticate_multi_challenge", () => {
    it("selects the Bearer challenge listed after Basic and keeps its params only", () => {
      const { scheme, params } = parseWwwAuthenticate(
        'Basic realm="api", Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource"'
      );
      expect(scheme).toBe("bearer");
      expect(params.resource_metadata).toBe(
        "https://api.example.com/.well-known/oauth-protected-resource"
      );
      expect(params).not.toHaveProperty("realm");
    });

    it("selects the Bearer challenge after a bare Negotiate token", () => {
      const { scheme, params } = parseWwwAuthenticate(
        'Negotiate, Bearer resource_metadata="https://a/b", error="invalid_token"'
      );
      expect(scheme).toBe("bearer");
      expect(params.resource_metadata).toBe("https://a/b");
      expect(params.error).toBe("invalid_token");
    });

    it("keeps a comma inside a quoted param value", () => {
      const { scheme, params } = parseWwwAuthenticate(
        'Bearer error_description="a, b", resource_metadata="https://a/b"'
      );
      expect(scheme).toBe("bearer");
      expect(params.error_description).toBe("a, b");
      expect(params.resource_metadata).toBe("https://a/b");
    });

    it("checkOAuth passes the WWW-Authenticate row for a Basic+Bearer 401", async () => {
      const metadata = { resource: "https://api.example.com" };
      const fakeFetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/.well-known/oauth-protected-resource")) {
          return new Response(JSON.stringify(metadata), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("unauthorized", {
          status: 401,
          headers: {
            "www-authenticate":
              'Basic realm="api", Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource"',
          },
        });
      }) as typeof fetch;

      const rows = await checkOAuth("claude-code", {
        baseUrl: "https://api.example.com/mcp",
        fetchImpl: fakeFetch,
      });
      const www = rows.find((r) => r.check_id === "oauth.www_authenticate");
      expect(www?.status).toBe("pass");
      expect(www?.detail).toContain("resource_metadata=");
    });

    it("a header with no Bearer challenge still fails and names the first scheme", async () => {
      const fakeFetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/.well-known/oauth-protected-resource")) {
          return new Response(JSON.stringify({ resource: "https://api.example.com" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("unauthorized", {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="api"' },
        });
      }) as typeof fetch;

      const rows = await checkOAuth("claude-code", {
        baseUrl: "https://api.example.com/mcp",
        fetchImpl: fakeFetch,
      });
      const www = rows.find((r) => r.check_id === "oauth.www_authenticate");
      expect(www?.status).toBe("fail");
      expect(www?.detail).toContain('scheme is "basic"');
    });
  });

  describe("m3_fix_usage_exit_code_two", () => {
    it("run with no server command exits 2 with a clean error", () => {
      const out = runCli(["run"]);
      expect(out.status).toBe(2);
      expect(out.stderr).toContain("error: no server command provided");
      expect(out.stderr).not.toContain("missing required argument");
      expect(out.stdout.trim()).toBe("");
    });

    it("a valid run still exits 0 with a green matrix", () => {
      const out = runCli(["run", process.execPath, echoServer, "--json"]);
      expect(out.status).toBe(0);
      expect(out.stdout).toContain('"status": "pass"');
    });
  });
});
