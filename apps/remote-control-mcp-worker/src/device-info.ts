/** Non-sensitive, bounded runtime facts; not a grant of remote permissions. */
export type DeviceInfo = {
  hostname: string;
  os: "linux" | "windows" | "darwin";
  os_version: string;
  arch: string;
  environment: "native" | "wsl2" | "container";
  agent_version?: string;
  /** Signed runtime feature report, advisory only; never grants filesystem or Shell permissions. */
  capabilities?: Array<"read" | "file_write" | "shell">;
  /** Future native updater readiness, never inferred from a version or pairing. */
  upgrade_protocol?: "owner-one-shot-v1";
  wire_protocol?: "bounded";
  web_session_gui?: true;
  builtin_mcp_protocol?: "curated" | "curated-unattended" | "curated-managed";
};

/** First stable Agent build with runtime-derived (rather than legacy) capability hints.
 * Older signed Agents may carry the same wire field, but those claims are ignored. */
export function supportsRuntimeHints(version: unknown): boolean {
  if (typeof version !== "string") return false;
  const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return false;
  const major = Number(match[1]), minor = Number(match[2]), patch = Number(match[3]);
  return major > 0 || minor > 1 || (minor === 1 && patch >= 56);
}

export function parseDeviceInfo(raw: string): (DeviceInfo & { shared_browser_mcp?: true }) | null {
  if (raw.length > 1200) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  // Accept the retired capability from existing signed Agents without advertising it.
  const allowed = new Set(["kind", "hostname", "os", "os_version", "arch",
    "environment", "agent_version", "capabilities", "upgrade_protocol", "builtin_mcp_protocol", "wire_protocol", "browser_handoff_protocol", "web_session_gui"]);
  if (v.kind !== "device_info" || Object.keys(v).some(k => !allowed.has(k))) return null;
  const label = (x: unknown, max: number) =>
    typeof x === "string" && x.length > 0 && x.length <= max &&
    !/[\x00-\x1f\x7f]/.test(x);
  if (!label(v.hostname, 64) || !label(v.os_version, 96) ||
      !label(v.arch, 16) ||
      (v.agent_version !== undefined && !label(v.agent_version, 48)) ||
      (v.wire_protocol !== undefined && v.wire_protocol !== "bounded") ||
      (v.web_session_gui !== undefined && (v.web_session_gui !== true || v.os !== "linux" ||
        v.environment !== "native" || v.wire_protocol !== "bounded" || v.builtin_mcp_protocol !== "curated-managed")) ||
      (v.browser_handoff_protocol !== undefined && (v.browser_handoff_protocol !== "v1" ||
        v.os !== "linux" || v.environment !== "native" || v.wire_protocol !== "bounded" ||
        v.builtin_mcp_protocol !== "curated-managed")) ||
      (v.builtin_mcp_protocol !== undefined && ((v.builtin_mcp_protocol !== "curated" && v.builtin_mcp_protocol !== "curated-unattended" && v.builtin_mcp_protocol !== "curated-managed" && v.builtin_mcp_protocol !== "curated-shared") || !Array.isArray(v.capabilities) || !v.capabilities.includes("shell"))) ||
      (v.builtin_mcp_protocol === "curated-shared" && (v.os !== "windows" || v.environment !== "native")) ||
      (v.upgrade_protocol !== undefined &&
        (v.upgrade_protocol !== "owner-one-shot-v1" ||
         !((v.os === "windows" && v.arch === "x64" && v.environment === "native") ||
           (v.os === "linux" && ["x64", "arm64"].includes(String(v.arch)) &&
            ["native", "wsl2"].includes(String(v.environment)))))) ||
      !["linux", "windows", "darwin"].includes(String(v.os)) ||
      !["native", "wsl2", "container"].includes(String(v.environment)) ||
      // Accept the existing wire field, but never promote old Agent claims into capability hints.
      (v.capabilities !== undefined &&
        (!Array.isArray(v.capabilities) || v.capabilities.length < 1 ||
         v.capabilities.length > 3 || !v.capabilities.includes("read") ||
         new Set(v.capabilities).size !== v.capabilities.length ||
         v.capabilities.some(c => !["read", "file_write", "shell"].includes(c))))) return null;
  return {
    hostname: v.hostname as string,
    os: v.os as DeviceInfo["os"],
    os_version: v.os_version as string,
    arch: v.arch as string,
    environment: v.environment as DeviceInfo["environment"],
    ...(v.agent_version !== undefined ? { agent_version: v.agent_version as string } : {}),
    ...(v.capabilities !== undefined && supportsRuntimeHints(v.agent_version)
      ? { capabilities: v.capabilities as DeviceInfo["capabilities"] } : {}),
    ...(v.web_session_gui === true ? { web_session_gui: true as const } : {}),
    ...(v.wire_protocol === "bounded" ? { wire_protocol: v.wire_protocol } : {}),
    ...(v.upgrade_protocol === "owner-one-shot-v1" ? { upgrade_protocol: v.upgrade_protocol } : {}),
    ...((v.builtin_mcp_protocol === "curated" || v.builtin_mcp_protocol === "curated-unattended" || v.builtin_mcp_protocol === "curated-managed") ? { builtin_mcp_protocol: v.builtin_mcp_protocol } : {}),
    // The durable base protocol remains readable by a rolled-back Worker.
    ...(v.builtin_mcp_protocol === "curated-shared" ? { builtin_mcp_protocol: "curated-managed" as const, shared_browser_mcp: true as const } : {}),
  };
}
