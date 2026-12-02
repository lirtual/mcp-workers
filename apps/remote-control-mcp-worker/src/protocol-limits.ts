// One build-time source for Worker and native Agent. No runtime configuration.
import limits from "../agent/native-rust/protocol-limits.json" with { type: "json" };
export const protocolLimits = Object.freeze(limits);
export const mcpResultBytes = limits.mcpUpstreamFrameBytes + limits.mcpCatalogBytes + limits.mcpResultEnvelopeBytes;
