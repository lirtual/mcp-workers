// Internal Agent protocol only. Public tool discovery/selection is a separate
// client acceptance decision. The existing DO owns device/grant/epoch routing.
import { parseOperationId } from "./local-read.ts";

const MAX_RESULT_BYTES = 4 * 1024 * 1024 + 4096;
const PAGE_BYTES = 32 * 1024;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}
function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function identifier(value: unknown): boolean {
  return parseOperationId({ operation_id: value }) !== null;
}
export function parseBuiltinStart(input: unknown): boolean {
  const args = object(input);
  return !!args && exact(args, ["mcp_id"]) && identifier(args.mcp_id);
}
export function parseBuiltinCall(input: unknown): boolean {
  const args = object(input);
  return !!args && exact(args, ["mcp_id", "instance_id", "name", "arguments"]) &&
    identifier(args.mcp_id) && typeof args.instance_id === "string" && UUID.test(args.instance_id) &&
    typeof args.name === "string" && args.name.length > 0 && encoder.encode(args.name).byteLength <= 256 &&
    object(args.arguments) !== null;
}
export function parseBuiltinResult(input: unknown): boolean {
  const args = object(input);
  return !!args && exact(args, ["operation_id", "offset"]) && identifier(args.operation_id) &&
    typeof args.offset === "number" && Number.isSafeInteger(args.offset) && args.offset >= 0 &&
    args.offset <= MAX_RESULT_BYTES;
}

// All pages are read from the exact same operation on the exact device. A
// partial/expired/malformed result is never returned as a native MCP success.
// No operation is dispatched or retried by this reader.
export async function readBuiltinResult(
  readPage: (offset: number) => Promise<unknown>,
  operationId: string,
): Promise<{ status: "available"; result: Record<string, unknown> } | { status: "result_unavailable" }> {
  const unavailable = { status: "result_unavailable" } as const;
  if (!identifier(operationId)) return unavailable;
  try {
    let bytes: Uint8Array | undefined;
    let offset = 0;
    while (offset <= MAX_RESULT_BYTES) {
      const page = object(await readPage(offset));
      if (!page || page.operation_id !== operationId || page.status !== "available" ||
          page.offset !== offset || typeof page.total_bytes !== "number" ||
          !Number.isSafeInteger(page.total_bytes) || page.total_bytes <= 0 ||
          page.total_bytes > MAX_RESULT_BYTES || typeof page.next_offset !== "number" ||
          !Number.isSafeInteger(page.next_offset) || page.next_offset <= offset ||
          page.next_offset > page.total_bytes || page.next_offset - offset > PAGE_BYTES ||
          page.encoding !== "base64" || typeof page.data !== "string" ||
          page.data.length > Math.ceil(PAGE_BYTES / 3) * 4 ||
          typeof page.eof !== "boolean" || page.eof !== (page.next_offset === page.total_bytes)) {
        return unavailable;
      }
      if (!bytes) bytes = new Uint8Array(page.total_bytes);
      if (bytes.length !== page.total_bytes) return unavailable;
      const decoded = atob(page.data);
      if (btoa(decoded) !== page.data || decoded.length !== page.next_offset - offset) return unavailable;
      // Agent pages are full except at EOF: bound the number of network reads.
      if (!page.eof && decoded.length !== PAGE_BYTES) return unavailable;
      for (let i = 0; i < decoded.length; i++) bytes[offset + i] = decoded.charCodeAt(i);
      offset = page.next_offset;
      if (page.eof) {
        const result = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
        return result ? { status: "available", result } : unavailable;
      }
    }
  } catch { /* Do not expose incomplete data or implicitly replay an operation. */ }
  return unavailable;
}
