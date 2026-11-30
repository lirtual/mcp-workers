use rca_native_agent::builtin_mcp::{BuiltinMcp, CHROME_DEVTOOLS};
use rca_native_agent::mcp_client::{Client, Error};
use serde_json::{json, Value};
use std::io::Cursor;

#[cfg(windows)]
mod common;

fn receipt_root() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    #[cfg(windows)]
    common::seal_windows_dir(root.path());
    root
}

fn wire(frames: &[Value]) -> Cursor<Vec<u8>> {
    Cursor::new(
        frames
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            .into_bytes()
            .into_iter()
            .chain(*b"\n")
            .collect(),
    )
}
fn init() -> Value {
    json!({"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-11-25","capabilities":{"tools":{}},"serverInfo":{"name":"chrome_devtools","version":"fixture"}}})
}
fn tool() -> Value {
    json!({"name":"take_screenshot","description":"Capture","inputSchema":{"type":"object","properties":{"pageId":{"type":"number"}},"required":["pageId"]}})
}

#[test]
fn discovers_full_schema_and_preserves_native_result() {
    let expected = json!({"content":[{"type":"text","text":"screenshot"},{"type":"image","mimeType":"image/png","data":"iVBORw0KGgo="},{"type":"resource_link","uri":"file:///trace.json","name":"Trace"},{"type":"audio","data":"YWJj","mimeType":"audio/wav"},{"type":"resource","resource":{"uri":"file:///text","text":"example"}},{"type":"resource","resource":{"uri":"file:///blob","blob":"YWJj"}},{"type":"text","text":"extension","_meta":{"example":true}}],"structuredContent":{"pageId":1,"nested":[true,null]},"isError":false});
    let mut sent = Vec::new();
    {
        let mut client=Client::connect(CHROME_DEVTOOLS, wire(&[
            init(),
            json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()],"nextCursor":"opaque"}}),
            json!({"jsonrpc":"2.0","id":3,"result":{"tools":[{"name":"list_pages","inputSchema":{"type":"object"}}]}}),
            json!({"jsonrpc":"2.0","method":"notifications/message","params":{"data":"not a response"}}),
            json!({"jsonrpc":"2.0","id":4,"result":expected}),
        ]), &mut sent).unwrap();
        let tools = client.list_tools().unwrap();
        assert_eq!(tools[0], tool());
        assert_eq!(tools[1]["name"], "list_pages");
        assert_eq!(
            client
                .call_tool("take_screenshot", json!({"pageId":1}))
                .unwrap(),
            expected
        );
    }
    let frames: Vec<Value> = String::from_utf8(sent)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(frames[0]["method"], "initialize");
    assert_eq!(frames[1]["method"], "notifications/initialized");
    assert_eq!(frames[3]["params"], json!({"cursor":"opaque"}));
    assert_eq!(
        frames[4]["params"],
        json!({"name":"take_screenshot","arguments":{"pageId":1}})
    );
}

#[test]
fn upstream_tool_error_is_not_a_transport_failure() {
    let expected = json!({"content":[{"type":"text","text":"invalid pageId"}],"isError":true});
    let mut sent = Vec::new();
    let mut client = Client::connect(
        CHROME_DEVTOOLS,
        wire(&[
            init(),
            json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
            json!({"jsonrpc":"2.0","id":3,"result":expected}),
            json!({"jsonrpc":"2.0","id":4,"result":{"content":[]}}),
        ]),
        &mut sent,
    )
    .unwrap();
    client.list_tools().unwrap();
    assert!(matches!(
        client.call_tool("not_discovered", json!({})),
        Err(Error::UnknownTool)
    ));
    assert_eq!(
        client.call_tool("take_screenshot", json!({})).unwrap(),
        expected
    );
    assert_eq!(
        client
            .call_tool("take_screenshot", json!({"pageId":1}))
            .unwrap(),
        json!({"content":[]})
    );
}

#[test]
fn uncertain_response_poisoned_connection_does_not_dispatch_again() {
    let mut sent = Vec::new();
    {
        let mut client = Client::connect(
            CHROME_DEVTOOLS,
            wire(&[
                init(),
                json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
                json!({"jsonrpc":"2.0","id":999,"result":{"content":[]}}),
            ]),
            &mut sent,
        )
        .unwrap();
        client.list_tools().unwrap();
        assert!(matches!(
            client.call_tool("take_screenshot", json!({"pageId":1})),
            Err(Error::Protocol)
        ));
        assert!(matches!(
            client.call_tool("take_screenshot", json!({"pageId":1})),
            Err(Error::Unusable)
        ));
    }
    assert_eq!(
        String::from_utf8(sent)
            .unwrap()
            .lines()
            .filter(|s| s.contains("\"tools/call\""))
            .count(),
        1
    );
}

#[test]
fn failed_discovery_cannot_leave_a_stale_catalog() {
    let mut sent = Vec::new();
    let mut client = Client::connect(
        CHROME_DEVTOOLS,
        wire(&[
            init(),
            json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
            json!({"jsonrpc":"2.0","id":3,"error":{"code":-32603,"message":"catalog unavailable"}}),
        ]),
        &mut sent,
    )
    .unwrap();
    client.list_tools().unwrap();
    assert!(matches!(client.list_tools(), Err(Error::Rpc(_))));
    assert!(matches!(
        client.call_tool("take_screenshot", json!({"pageId":1})),
        Err(Error::UnknownTool)
    ));
}

#[test]
fn catalog_changed_during_listing_is_not_published() {
    let mut sent = Vec::new();
    let mut client = Client::connect(
        CHROME_DEVTOOLS,
        wire(&[
            init(),
            json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()],"nextCursor":"next"}}),
            json!({"jsonrpc":"2.0","method":"notifications/tools/list_changed"}),
            json!({"jsonrpc":"2.0","id":3,"result":{"tools":[]}}),
            json!({"jsonrpc":"2.0","id":4,"result":{"tools":[]}}),
        ]),
        &mut sent,
    )
    .unwrap();
    assert!(matches!(client.list_tools(), Err(Error::CatalogChanged)));
    assert!(matches!(
        client.call_tool("take_screenshot", json!({"pageId":1})),
        Err(Error::UnknownTool)
    ));
    assert!(client.list_tools().unwrap().is_empty());
}

#[test]
fn recorded_call_returns_native_result_and_never_replays_after_restart() {
    use rca_native_agent::mcp_client::RecordedCall;
    use rca_native_agent::receipts::ReceiptStore;
    let tmp = receipt_root();
    let dir = tmp.path().join("receipts");
    let mut receipts = ReceiptStore::open(&dir).unwrap();
    let result = json!({"content":[{"type":"image","mimeType":"image/png","data":"iVBORw0KGgo="}],"structuredContent":{"pageId":1}});
    let args = json!({"pageId":1});
    let instance = "11111111-1111-4111-8111-111111111111";
    let mut sent = Vec::new();
    {
        let mut client = Client::connect(
            CHROME_DEVTOOLS,
            wire(&[
                init(),
                json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
                json!({"jsonrpc":"2.0","id":3,"result":result}),
            ]),
            &mut sent,
        )
        .unwrap();
        client.list_tools().unwrap();
        match client
            .call_recorded(
                &mut receipts,
                "browser-1",
                instance,
                "take_screenshot",
                args.clone(),
                || true,
            )
            .unwrap()
        {
            RecordedCall::Returned {
                receipt,
                result: actual,
            } => {
                assert_eq!(receipt.state, "completed");
                assert_eq!(actual, result);
            }
            other => panic!("expected actual response: {other:?}"),
        }
        assert!(
            matches!(client.call_recorded(&mut receipts, "browser-1", instance, "take_screenshot", args.clone(), || true).unwrap(), RecordedCall::PreviouslyRecorded(r) if r.state == "completed")
        );
        assert!(matches!(
            client
                .call_recorded(
                    &mut receipts,
                    "browser-1",
                    instance,
                    "take_screenshot",
                    json!({"pageId":2}),
                    || true
                )
                .unwrap(),
            RecordedCall::Conflict(_)
        ));
    }
    assert_eq!(
        String::from_utf8(sent)
            .unwrap()
            .lines()
            .filter(|l| l.contains("\"tools/call\""))
            .count(),
        1
    );
    drop(receipts);
    let mut receipts = ReceiptStore::open(&dir).unwrap();
    let mut sent = Vec::new();
    {
        let mut client = Client::connect(
            CHROME_DEVTOOLS,
            wire(&[
                init(),
                json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
            ]),
            &mut sent,
        )
        .unwrap();
        client.list_tools().unwrap();
        assert!(
            matches!(client.call_recorded(&mut receipts, "browser-1", instance, "take_screenshot", args.clone(), || true).unwrap(), RecordedCall::PreviouslyRecorded(r) if r.state == "completed")
        );
        assert!(matches!(
            client
                .call_recorded(
                    &mut receipts,
                    "browser-1",
                    "22222222-2222-4222-8222-222222222222",
                    "take_screenshot",
                    args,
                    || true
                )
                .unwrap(),
            RecordedCall::Conflict(_)
        ));
    }
    assert!(!String::from_utf8(sent).unwrap().contains("\"tools/call\""));
}

#[test]
fn lost_upstream_response_remains_unknown_and_is_never_redispatched() {
    use rca_native_agent::mcp_client::RecordedCall;
    use rca_native_agent::receipts::ReceiptStore;
    let tmp = receipt_root();
    let dir = tmp.path().join("receipts");
    let mut receipts = ReceiptStore::open(&dir).unwrap();
    let mut sent = Vec::new();
    let instance = "11111111-1111-4111-8111-111111111111";
    let args = json!({"pageId":1});
    {
        let mut client = Client::connect(
            CHROME_DEVTOOLS,
            wire(&[
                init(),
                json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
            ]),
            &mut sent,
        )
        .unwrap();
        client.list_tools().unwrap();
        assert!(
            matches!(client.call_recorded(&mut receipts, "lost", instance, "take_screenshot", args.clone(), || true).unwrap(), RecordedCall::Uncertain { receipt, .. } if receipt.state == "unknown")
        );
    }
    assert_eq!(
        String::from_utf8(sent)
            .unwrap()
            .lines()
            .filter(|l| l.contains("\"tools/call\""))
            .count(),
        1
    );
    drop(receipts);
    let mut receipts = ReceiptStore::open(&dir).unwrap();
    let mut sent = Vec::new();
    {
        let mut client = Client::connect(
            CHROME_DEVTOOLS,
            wire(&[
                init(),
                json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
            ]),
            &mut sent,
        )
        .unwrap();
        client.list_tools().unwrap();
        assert!(
            matches!(client.call_recorded(&mut receipts, "lost", instance, "take_screenshot", args, || true).unwrap(), RecordedCall::PreviouslyRecorded(r) if r.state == "unknown")
        );
    }
    assert!(!String::from_utf8(sent).unwrap().contains("\"tools/call\""));
}

#[test]
fn revoked_lease_prevents_dispatch_and_tool_error_preserves_actual_response() {
    use rca_native_agent::mcp_client::RecordedCall;
    use rca_native_agent::receipts::ReceiptStore;
    use std::cell::Cell;
    let tmp = receipt_root();
    let mut receipts = ReceiptStore::open(&tmp.path().join("receipts")).unwrap();
    let instance = "11111111-1111-4111-8111-111111111111";
    let args = json!({"pageId":1});
    let expected = json!({"isError":true,"content":[{"type":"text","text":"upstream failed"}]});
    let mut sent = Vec::new();
    {
        let mut client = Client::connect(
            CHROME_DEVTOOLS,
            wire(&[
                init(),
                json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
                json!({"jsonrpc":"2.0","id":3,"result":expected}),
            ]),
            &mut sent,
        )
        .unwrap();
        client.list_tools().unwrap();
        assert!(matches!(
            client
                .call_recorded(
                    &mut receipts,
                    "revoked",
                    instance,
                    "take_screenshot",
                    args.clone(),
                    || false
                )
                .unwrap(),
            RecordedCall::Unavailable
        ));
        assert!(receipts.get("revoked").unwrap().is_none());
        let first = Cell::new(true);
        assert!(matches!(
            client
                .call_recorded(
                    &mut receipts,
                    "revoked-late",
                    instance,
                    "take_screenshot",
                    args.clone(),
                    || first.replace(false)
                )
                .unwrap(),
            RecordedCall::Unavailable
        ));
        assert_eq!(
            receipts.get("revoked-late").unwrap().unwrap().state,
            "failed"
        );
        assert!(
            matches!(client.call_recorded(&mut receipts, "unknown-tool", instance, "not_discovered", args.clone(), || true).unwrap(), RecordedCall::Rejected { receipt, error: Error::UnknownTool } if receipt.state == "failed")
        );
        match client
            .call_recorded(
                &mut receipts,
                "tool-error",
                instance,
                "take_screenshot",
                args,
                || true,
            )
            .unwrap()
        {
            RecordedCall::Returned { receipt, result } => {
                assert_eq!(receipt.state, "failed");
                assert_eq!(result, expected);
            }
            other => panic!("expected upstream error response: {other:?}"),
        }
    }
    assert_eq!(
        String::from_utf8(sent)
            .unwrap()
            .lines()
            .filter(|l| l.contains("\"tools/call\""))
            .count(),
        1
    );
}

#[test]
fn malformed_tool_result_cannot_be_recorded_as_success() {
    use rca_native_agent::mcp_client::RecordedCall;
    use rca_native_agent::receipts::ReceiptStore;
    for result in [
        json!({"content":[],"isError":"false"}),
        json!({"content":[123, null, {}]}),
        json!({"content":[{"type":"text","text":42}]}),
        json!({"content":[{"type":"image","data":"YWJj"}]}),
        json!({"content":[{"type":"audio","data":false,"mimeType":"audio/wav"}]}),
        json!({"content":[{"type":"resource_link","uri":"file:///trace.json"}]}),
        json!({"content":[{"type":"resource","resource":{"uri":"file:///trace.json"}}]}),
        json!({"content":[{"type":"unknown"}]}),
    ] {
        let tmp = receipt_root();
        let mut receipts = ReceiptStore::open(&tmp.path().join("receipts")).unwrap();
        let mut sent = Vec::new();
        {
            let mut client = Client::connect(
                CHROME_DEVTOOLS,
                wire(&[
                    init(),
                    json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
                    json!({"jsonrpc":"2.0","id":3,"result":result}),
                ]),
                &mut sent,
            )
            .unwrap();
            client.list_tools().unwrap();
            assert!(
                matches!(client.call_recorded(&mut receipts, "malformed", "11111111-1111-4111-8111-111111111111", "take_screenshot", json!({"pageId":1}), || true).unwrap(), RecordedCall::Uncertain {receipt, error: Error::Protocol} if receipt.state == "unknown"),
                "{result}"
            );
            assert!(matches!(
                client.call_tool("take_screenshot", json!({"pageId":1})),
                Err(Error::Unusable)
            ));
        }
        assert_eq!(
            String::from_utf8(sent)
                .unwrap()
                .matches("\"tools/call\"")
                .count(),
            1
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
#[ignore = "requires disposable ordinary-user Ubuntu, Node, Chrome, npm access and native supervisor"]
fn official_mcp_uses_owned_protocol_stream_and_effect_receipts() {
    use rca_native_agent::linux_managed::LinuxManagedSessions;
    use rca_native_agent::linux_supervisor::CleanupState;
    use rca_native_agent::mcp_client::RecordedCall;
    use rca_native_agent::receipts::ReceiptStore;
    use std::io::BufReader;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::time::{Duration, Instant};
    assert_ne!(unsafe { libc::geteuid() }, 0);
    let root = tempfile::Builder::new()
        .prefix("rca-rust-probe-1079-managed-")
        .tempdir_in("/tmp")
        .unwrap();
    std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    let home = root.path().join("browser");
    std::fs::create_dir(&home).unwrap();
    std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700)).unwrap();
    let supervisor = std::env::var("RCA_NATIVE_SUPERVISOR_BIN").unwrap();
    let registry = LinuxManagedSessions::new(
        Path::new(&supervisor),
        Path::new("/bin/sh"),
        Duration::from_secs(90),
    )
    .unwrap();
    let quote = |value: &str| format!("'{}'", value.replace('\'', "'\\''"));
    let home = quote(home.to_str().unwrap());
    let path = quote(&std::env::var("PATH").unwrap());
    let command = format!("exec env -i PATH={path} HOME={home} TMPDIR={home} npm_config_cache={home}/npm-cache npm_config_registry=https://registry.npmjs.org CI=1 npx -y {}@1.14.0 --headless --isolated --no-usage-statistics --no-performance-crux", CHROME_DEVTOOLS.npm_package);
    let mut receipts = ReceiptStore::open(&root.path().join("receipts")).unwrap();
    let (started, protocol) = registry
        .start_protocol(&command, Instant::now() + Duration::from_secs(60))
        .unwrap();
    let verified = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let deadline = protocol.deadline.clone();
        let mut client = Client::connect(
            CHROME_DEVTOOLS,
            BufReader::new(protocol.reader),
            protocol.writer,
        )
        .unwrap();
        deadline
            .set(Instant::now() + Duration::from_secs(10))
            .unwrap();
        let catalog = client.list_tools().unwrap();
        assert!(catalog.iter().any(|tool| tool["name"] == "take_screenshot"
            && tool["inputSchema"]["required"] == json!(["pageId"])));
        deadline
            .set(Instant::now() + Duration::from_secs(20))
            .unwrap();
        let pages = client
            .call_recorded(
                &mut receipts,
                "managed-list",
                &started.session_id,
                "list_pages",
                json!({}),
                || true,
            )
            .unwrap();
        assert!(
            matches!(pages, RecordedCall::Returned { receipt, result } if receipt.state == "completed" && result["content"][0]["text"].as_str().is_some_and(|s| s.contains("about:blank")))
        );
        let args = json!({"pageId":1});
        deadline
            .set(Instant::now() + Duration::from_secs(20))
            .unwrap();
        let response = client
            .call_recorded(
                &mut receipts,
                "managed-shot",
                &started.session_id,
                "take_screenshot",
                args.clone(),
                || true,
            )
            .unwrap();
        let RecordedCall::Returned { receipt, result } = response else {
            panic!("no native result");
        };
        assert_eq!(receipt.state, "completed");
        let content = result["content"].as_array().unwrap();
        let image = content.iter().find(|c| c["type"] == "image").unwrap();
        let data = image["data"].as_str().unwrap();
        assert_eq!(image["mimeType"], "image/png");
        assert!(data.starts_with("iVBORw0KGgo") && data.len() > 65536);
        assert!(
            matches!(client.call_recorded(&mut receipts, "managed-shot", &started.session_id, "take_screenshot", args, || true).unwrap(), RecordedCall::PreviouslyRecorded(r) if r.state == "completed")
        );
        println!(
            "OFFICIAL_MANAGED_MCP tools={} image_base64_chars={} receipt={}",
            catalog.len(),
            data.len(),
            receipt.state
        );
    }));
    assert_eq!(
        registry.stop_all(Duration::from_secs(10)),
        CleanupState::Confirmed
    );
    if let Err(panic) = verified {
        std::panic::resume_unwind(panic);
    }
}

#[test]
fn client_checks_configured_server_identity_without_chrome_dependency() {
    const OTHER: BuiltinMcp = BuiltinMcp {
        id: "other",
        server_name: "fixture-other",
        npm_package: "fixture-only",
    };
    let mut other = init();
    other["result"]["serverInfo"]["name"] = json!(OTHER.server_name);
    let mut sent = Vec::new();
    assert!(matches!(
        Client::connect(CHROME_DEVTOOLS, wire(&[other.clone()]), &mut sent),
        Err(Error::Incompatible)
    ));
    let mut sent = Vec::new();
    let expected = json!({"content":[{"type":"resource_link","uri":"file:///data.json","name":"Data"}],"structuredContent":{"ok":true}});
    let mut client = Client::connect(
        OTHER,
        wire(&[
            other,
            json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
            json!({"jsonrpc":"2.0","id":3,"result":expected}),
        ]),
        &mut sent,
    )
    .unwrap();
    assert_eq!(client.server_info()["name"], OTHER.server_name);
    assert_eq!(client.list_tools().unwrap(), vec![tool()]);
    assert_eq!(
        client
            .call_tool("take_screenshot", json!({"pageId":1}))
            .unwrap(),
        expected
    );
}

#[test]
fn oversized_wire_response_is_explicit_and_never_replayed() {
    let root = receipt_root();
    let mut receipts =
        rca_native_agent::receipts::ReceiptStore::open(&root.path().join("receipts")).unwrap();
    let mut sent = Vec::new();
    let mut client = Client::connect(CHROME_DEVTOOLS, wire(&[
        init(),
        json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
        json!({"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"x".repeat(2*1024*1024)}]}}),
    ]), &mut sent).unwrap();
    client.list_tools().unwrap();
    let result = client
        .call_recorded(
            &mut receipts,
            "oversized",
            "fixture-instance",
            "take_screenshot",
            json!({"pageId":1}),
            || true,
        )
        .unwrap();
    assert!(
        matches!(result, rca_native_agent::mcp_client::RecordedCall::Uncertain {receipt,error:Error::Oversize} if receipt.state=="unknown" && receipt.safe_result_summary.as_deref()==Some("MCP protocol or catalog size limit exceeded."))
    );
    assert!(
        matches!(client.call_recorded(&mut receipts,"oversized","fixture-instance","take_screenshot",json!({"pageId":1}),||true).unwrap(),rca_native_agent::mcp_client::RecordedCall::PreviouslyRecorded(r) if r.state=="unknown")
    );
    assert_eq!(
        String::from_utf8(sent)
            .unwrap()
            .lines()
            .filter(|s| s.contains("\"tools/call\""))
            .count(),
        1
    );
}

#[test]
fn dynamic_catalog_idle_notice_prevents_stale_tool_dispatch_until_discovery() {
    let mut dynamic = init();
    dynamic["result"]["capabilities"]["tools"]["listChanged"] = json!(true);
    let mut sent = Vec::new();
    {
        let mut client = Client::connect(
            CHROME_DEVTOOLS,
            wire(&[
                dynamic,
                json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
                json!({"jsonrpc":"2.0","method":"notifications/tools/list_changed"}),
                json!({"jsonrpc":"2.0","id":3,"result":{}}),
                json!({"jsonrpc":"2.0","id":4,"result":{"tools":[tool()]}}),
                json!({"jsonrpc":"2.0","id":5,"result":{}}),
                json!({"jsonrpc":"2.0","id":6,"result":{"content":[]}}),
            ]),
            &mut sent,
        )
        .unwrap();
        client.list_tools().unwrap();
        assert!(matches!(
            client.call_tool("take_screenshot", json!({"pageId":1})),
            Err(Error::CatalogChanged)
        ));
        assert!(matches!(
            client.call_tool("take_screenshot", json!({"pageId":1})),
            Err(Error::UnknownTool)
        ));
        client.list_tools().unwrap();
        assert_eq!(
            client
                .call_tool("take_screenshot", json!({"pageId":1}))
                .unwrap(),
            json!({"content":[]})
        );
    }
    let frames = String::from_utf8(sent)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str::<Value>(s).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        frames
            .iter()
            .filter(|f| f["method"] == "tools/call")
            .count(),
        1
    );
    assert_eq!(frames.iter().filter(|f| f["method"] == "ping").count(), 2);
}

#[test]
fn dynamic_catalog_check_failure_is_known_before_effect() {
    use rca_native_agent::mcp_client::RecordedCall;
    use rca_native_agent::receipts::ReceiptStore;
    let root = receipt_root();
    let mut receipts = ReceiptStore::open(&root.path().join("receipts")).unwrap();
    let mut dynamic = init();
    dynamic["result"]["capabilities"]["tools"]["listChanged"] = json!(true);
    let mut sent = Vec::new();
    {
        let mut client = Client::connect(
            CHROME_DEVTOOLS,
            wire(&[
                dynamic,
                json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
                json!({"jsonrpc":"2.0","id":3,"error":{"code":-32603,"message":"unavailable"}}),
            ]),
            &mut sent,
        )
        .unwrap();
        client.list_tools().unwrap();
        let result = client
            .call_recorded(
                &mut receipts,
                "catalog-failed",
                "11111111-1111-4111-8111-111111111111",
                "take_screenshot",
                json!({"pageId":1}),
                || true,
            )
            .unwrap();
        assert!(
            matches!(result,RecordedCall::Rejected{receipt,error:Error::CatalogCheck(_)} if receipt.state=="failed")
        );
    }
    assert!(!String::from_utf8(sent).unwrap().contains("\"tools/call\""));
}

#[test]
fn rejects_unusable_tool_catalog_without_publishing_partial_or_stale_tools() {
    let malformed = [
        json!({"name":"bad","inputSchema":{}}),
        json!({"name":"bad","description":123,"inputSchema":{"type":"object"}}),
        json!({"name":"bad","title":false,"inputSchema":{"type":"object"}}),
        json!({"name":"bad","inputSchema":{"type":"object","properties":{"pageId":123}}}),
        json!({"name":"bad","inputSchema":{"type":"object"},"outputSchema":{"type":"array"}}),
        json!({"name":"bad","inputSchema":{"type":"string"}}),
        json!({"name":"bad","inputSchema":{"type":["object"]}}),
        json!({"name":"bad","inputSchema":{"type":"object","properties":[]}}),
        json!({"name":"bad","inputSchema":{"type":"object","required":[42]}}),
        json!({"name":"bad","inputSchema":{"type":"object","$schema":42}}),
        json!({"name":"a".repeat(257),"inputSchema":{"type":"object"}}),
        json!({"name":"中".repeat(86),"inputSchema":{"type":"object"}}),
    ];
    for bad in malformed {
        let mut sent = Vec::new();
        {
            let mut client = Client::connect(
                CHROME_DEVTOOLS,
                wire(&[
                    init(),
                    json!({"jsonrpc":"2.0","id":2,"result":{"tools":[tool()]}}),
                    json!({"jsonrpc":"2.0","id":3,"result":{"tools":[{"name":"partial","inputSchema":{"type":"object"}}],"nextCursor":"next"}}),
                    json!({"jsonrpc":"2.0","id":4,"result":{"tools":[bad]}}),
                ]),
                &mut sent,
            ).unwrap();
            client.list_tools().unwrap();
            assert!(
                matches!(client.list_tools(), Err(Error::Incompatible)),
                "{bad}"
            );
            for name in ["take_screenshot", "partial"] {
                assert!(matches!(
                    client.call_tool(name, json!({})),
                    Err(Error::UnknownTool)
                ));
            }
        }
        assert!(!String::from_utf8(sent).unwrap().contains("\"tools/call\""));
    }
}

#[test]
fn accepts_callable_name_byte_boundaries_and_preserves_schema() {
    for name in ["a".repeat(256), format!("{}a", "中".repeat(85))] {
        let schema = json!({"type":"object","$schema":"https://json-schema.org/draft/2020-12/schema","properties":{"pageId":{"type":"number"}},"required":["pageId"],"additionalProperties":false});
        let definition = json!({"name":name,"inputSchema":schema});
        let mut sent = Vec::new();
        let mut client = Client::connect(
            CHROME_DEVTOOLS,
            wire(&[
                init(),
                json!({"jsonrpc":"2.0","id":2,"result":{"tools":[definition]}}),
                json!({"jsonrpc":"2.0","id":3,"result":{"content":[]}}),
            ]),
            &mut sent,
        )
        .unwrap();
        assert_eq!(client.list_tools().unwrap(), vec![definition]);
        assert_eq!(
            client.call_tool(&name, json!({"pageId":1})).unwrap(),
            json!({"content":[]})
        );
    }
}

#[test]
fn incompatible_catalog_is_distinct_from_transient_failure() {
    for result in [
        json!({"tools":null}),
        json!({"tools":[{"name":"bad","inputSchema":null}]}),
        json!({"tools":[tool(),tool()]}),
        json!({"tools":[],"nextCursor":42}),
    ] {
        let mut sent = Vec::new();
        let mut client = Client::connect(
            CHROME_DEVTOOLS,
            wire(&[init(), json!({"jsonrpc":"2.0","id":2,"result":result})]),
            &mut sent,
        )
        .unwrap();
        assert!(
            matches!(client.list_tools(), Err(Error::Incompatible)),
            "{result}"
        );
    }
    let mut sent = Vec::new();
    let mut client = Client::connect(
        CHROME_DEVTOOLS,
        wire(&[
            init(),
            json!({"jsonrpc":"2.0","id":2,"error":{"code":-32601,"message":"Method not found"}}),
        ]),
        &mut sent,
    )
    .unwrap();
    assert!(matches!(client.list_tools(), Err(Error::Incompatible)));
    let mut sent = Vec::new();
    let mut client = Client::connect(
        CHROME_DEVTOOLS,
        wire(&[
            init(),
            json!({"jsonrpc":"2.0","id":2,"error":{"code":-32603,"message":"Temporary error"}}),
        ]),
        &mut sent,
    )
    .unwrap();
    assert!(matches!(client.list_tools(), Err(Error::Rpc(_))));
}
