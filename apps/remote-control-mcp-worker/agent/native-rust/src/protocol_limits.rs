//! Build-time shared RCA wire and public payload limits.
include!(concat!(env!("OUT_DIR"), "/protocol_limits.rs"));

pub const MCP_RESULT_BYTES: usize =
    MCP_UPSTREAM_FRAME_BYTES + MCP_CATALOG_BYTES + MCP_RESULT_ENVELOPE_BYTES;
