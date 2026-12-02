use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-changed=protocol-limits.json");
    let limits: serde_json::Value =
        serde_json::from_slice(&fs::read("protocol-limits.json").expect("protocol limits"))
            .expect("valid protocol limits");
    let names = [
        ("legacyWireBytes", "LEGACY_WIRE_BYTES"),
        ("legacyResponseChars", "LEGACY_RESPONSE_CHARS"),
        ("messageBytes", "MESSAGE_BYTES"),
        ("fileWriteBytes", "FILE_WRITE_BYTES"),
        ("fileReadPageBytes", "FILE_READ_PAGE_BYTES"),
        ("mcpLegacyPageBytes", "MCP_LEGACY_PAGE_BYTES"),
        ("mcpUpstreamFrameBytes", "MCP_UPSTREAM_FRAME_BYTES"),
        ("mcpCatalogBytes", "MCP_CATALOG_BYTES"),
        ("mcpResultEnvelopeBytes", "MCP_RESULT_ENVELOPE_BYTES"),
        ("browserJpegBytes", "BROWSER_JPEG_BYTES"),
    ];
    let object = limits.as_object().expect("limits object");
    assert_eq!(object.len(), names.len(), "unknown protocol limit");
    let mut source = String::new();
    for (key, constant) in names {
        let value = object[key].as_u64().expect("integer protocol limit");
        assert!(value > 0 && value <= 32 * 1024 * 1024);
        source.push_str(&format!("pub const {constant}: usize = {value};\n"));
    }
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR")).join("protocol_limits.rs"),
        source,
    )
    .expect("write protocol limits");
}
