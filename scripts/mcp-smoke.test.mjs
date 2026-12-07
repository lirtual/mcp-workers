import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseArgs, verifyExactToolInventory } from "./mcp-smoke.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "mcp-smoke.mjs");

function run(args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 5_000,
  });
}

test("help documents explicit safe tool selection and environment-only token", () => {
  const result = run(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--tool <name>/);
  assert.match(result.stdout, /--exact-tools <names>/);
  assert.match(result.stdout, /--list-only/);
  assert.match(result.stdout, /--token-env <name>/);
  assert.match(result.stdout, /never chooses tools from readOnlyHint/);
});

test("exact tool inventory parsing rejects duplicates and malformed names", () => {
  const parsed = parseArgs(["--url", "https://example.test/mcp", "--tool", "candybox_capabilities", "--exact-tools", "candybox_capabilities"]);
  assert.deepEqual(parsed.exactTools, ["candybox_capabilities"]);
  assert.throws(() => parseArgs(["--url", "https://example.test/mcp", "--tool", "safe_tool", "--exact-tools", "safe_tool,safe_tool"]), /unique tool names/);
  assert.throws(() => parseArgs(["--url", "https://example.test/mcp", "--tool", "safe_tool", "--exact-tools", "safe-tool"]), /unique tool names/);
});

test("list-only mode requires an exact inventory and does not require a tool call", () => {
  const parsed = parseArgs(["--url", "http://127.0.0.1:8788/mcp", "--exact-tools", "candybox_capabilities", "--list-only"]);
  assert.equal(parsed.listOnly, true);
  assert.equal(parsed.tool, undefined);
  assert.deepEqual(parsed.exactTools, ["candybox_capabilities"]);
  assert.throws(() => parseArgs(["--url", "https://example.test/mcp", "--list-only"]), /requires --exact-tools/);
});

test("exact tool inventory comparison fails on both missing and extra tools", () => {
  assert.equal(verifyExactToolInventory(["candybox_capabilities"], ["candybox_capabilities"]), true);
  assert.throws(() => verifyExactToolInventory(["candybox_capabilities", "candybox_create_temporary_email"], ["candybox_capabilities"]), /inventory mismatch/);
  assert.throws(() => verifyExactToolInventory([], ["candybox_capabilities"]), /inventory mismatch/);
});

test("pnpm-style argument separator is accepted", () => {
  const result = run(["--", "--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Usage:/);
});

test("raw token command-line option is rejected", () => {
  const result = run(["--token", "secret"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown option: --token/);
  assert.doesNotMatch(result.stdout + result.stderr, /secret/);
});

test("missing token environment variable fails before network access", () => {
  const envName = "MCP_SMOKE_TEST_TOKEN_MISSING";
  const result = run([
    "--url",
    "https://example.invalid/mcp",
    "--tool",
    "safe_read_tool",
    "--token-env",
    envName,
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, new RegExp(envName));
});

test("tool arguments must be a JSON object", () => {
  const result = run([
    "--url",
    "https://example.invalid/mcp",
    "--tool",
    "safe_read_tool",
    "--args-json",
    "[]",
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /must decode to a JSON object/);
});
