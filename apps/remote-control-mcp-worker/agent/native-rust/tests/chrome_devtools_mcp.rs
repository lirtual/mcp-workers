use rca_native_agent::chrome_devtools_mcp::{Client, Error};
use serde_json::{json, Value};
use std::io::Cursor;

fn wire(frames: &[Value]) -> Cursor<Vec<u8>> {
    Cursor::new(
        frames
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
            .into_bytes()
            .into_iter()
            .chain([b'\n'])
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
    let expected = json!({"content":[{"type":"text","text":"screenshot"},{"type":"image","mimeType":"image/png","data":"iVBORw0KGgo="},{"type":"resource_link","uri":"file:///trace.json","name":"Trace"}],"structuredContent":{"pageId":1,"nested":[true,null]},"isError":false});
    let mut sent = Vec::new();
    {
        let mut client=Client::connect(wire(&[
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
