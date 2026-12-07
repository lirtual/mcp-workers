#!/usr/bin/env node

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { pathToFileURL } from "node:url";

const DEFAULT_TOKEN_ENV = "MCP_ACCESS_TOKEN";
const TIMEOUT_MS = 30_000;

const HELP = `Usage:
  pnpm smoke:mcp -- --url <mcp-url> [--tool <explicit-safe-tool> | --list-only --exact-tools <names>] [options]

Required:
  --url <url>           Streamable HTTP MCP endpoint.
  --tool <name>         Explicitly selected safe/read-only tool to call (unless --list-only).

Options:
  --exact-tools <names> Comma-separated list; require an exact tools/list inventory.
  --list-only           Verify tools/list without invoking a tool (requires --exact-tools).
  --args-json <json>    JSON object passed as tool arguments. Default: {}.
  --token-env <name>    Environment variable holding the bearer token.
                        Default: ${DEFAULT_TOKEN_ENV}.
  --help                Show this help.

The bearer token is accepted only through an environment variable. This runner
never chooses tools from readOnlyHint or other annotations; tool calls require
an explicit --tool. List-only mode verifies discovery without invoking a tool.
Tool result bodies are not printed.
`;

class UsageError extends Error {}

export function parseArgs(argv) {
  const parsed = {
    url: undefined,
    tool: undefined,
    exactTools: undefined,
    listOnly: false,
    argsJson: "{}",
    tokenEnv: DEFAULT_TOKEN_ENV,
    help: false,
  };

  const valueOptions = new Map([
    ["--url", "url"],
    ["--tool", "tool"],
    ["--exact-tools", "exactTools"],
    ["--args-json", "argsJson"],
    ["--token-env", "tokenEnv"],
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      continue;
    }
    if (arg === "--list-only") {
      parsed.listOnly = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }

    const key = valueOptions.get(arg);
    if (!key) {
      throw new UsageError(`Unknown option: ${arg}`);
    }

    const value = argv[index + 1];
    if (!value || value.startsWith("--")) {
      throw new UsageError(`${arg} requires a value.`);
    }
    parsed[key] = value;
    index += 1;
  }

  if (parsed.help) return parsed;
  if (!parsed.url) throw new UsageError("--url is required.");
  if (!parsed.tool && !parsed.listOnly) throw new UsageError("--tool is required unless --list-only is used.");
  if (parsed.exactTools !== undefined) {
    const names = parsed.exactTools.split(",").map((name) => name.trim());
    if (!names.length || names.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) ||
        new Set(names).size !== names.length) {
      throw new UsageError("--exact-tools must be a comma-separated list of unique tool names.");
    }
    parsed.exactTools = names;
  }
  if (parsed.listOnly && !parsed.exactTools) throw new UsageError("--list-only requires --exact-tools.");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(parsed.tokenEnv)) {
    throw new UsageError("--token-env must be a valid environment variable name.");
  }

  let url;
  try {
    url = new URL(parsed.url);
  } catch {
    throw new UsageError("--url must be a valid URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new UsageError("--url must use http or https.");
  }

  let toolArguments;
  try {
    toolArguments = JSON.parse(parsed.argsJson);
  } catch {
    throw new UsageError("--args-json must be valid JSON.");
  }
  if (
    toolArguments === null ||
    typeof toolArguments !== "object" ||
    Array.isArray(toolArguments)
  ) {
    throw new UsageError("--args-json must decode to a JSON object.");
  }

  return {
    ...parsed,
    url,
    toolArguments,
  };
}

export function verifyExactToolInventory(actualNames, expectedNames) {
  const actual = [...actualNames].sort();
  const expected = [...expectedNames].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`MCP tool inventory mismatch: expected ${expected.length}, observed ${actual.length}.`);
  }
  return true;
}

function withTimeout(promise, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${TIMEOUT_MS}ms`)),
      TIMEOUT_MS,
    );
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function closeClient(client, transport) {
  try {
    await transport.terminateSession();
  } catch {
    // Session termination is best-effort; closing the client is still required.
  }
  try {
    await client.close();
  } catch {
    // Preserve the primary smoke result/error rather than failing during cleanup.
  }
}

async function runSmoke(options) {
  const token = process.env[options.tokenEnv];
  if (!token?.trim()) {
    throw new UsageError(
      `Environment variable ${options.tokenEnv} is not set or empty.`,
    );
  }

  const client = new Client(
    { name: "mcp-workers-smoke", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  const transport = new StreamableHTTPClientTransport(options.url, {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });

  try {
    await withTimeout(client.connect(transport), "MCP connect");

    const { tools } = await withTimeout(client.listTools(), "tools/list");
    if (options.exactTools) verifyExactToolInventory(tools.map((tool) => tool.name), options.exactTools);
    if (options.listOnly) {
      console.log(`MCP tool inventory verified (${tools.length} tool(s)).`);
      return;
    }
    const target = tools.find((tool) => tool.name === options.tool);
    if (!target) {
      throw new Error(
        `Explicit smoke tool '${options.tool}' was not found in tools/list.`,
      );
    }

    const result = await withTimeout(
      client.callTool({
        name: options.tool,
        arguments: options.toolArguments,
      }),
      `tools/call ${options.tool}`,
    );

    if (result.isError) {
      throw new Error(`Tool '${options.tool}' returned isError=true.`);
    }

    const era = client.getProtocolEra?.() ?? "unknown";
    console.log(
      `MCP smoke passed: tool=${options.tool} discovered=${tools.length} era=${era}`,
    );
  } finally {
    await closeClient(client, transport);
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`Usage error: ${error.message}`);
      console.error("Run with --help for usage.");
      process.exitCode = 2;
      return;
    }
    throw error;
  }

  if (options.help) {
    process.stdout.write(HELP);
    return;
  }

  try {
    await runSmoke(options);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`Usage error: ${error.message}`);
      process.exitCode = 2;
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`MCP smoke failed: ${message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
