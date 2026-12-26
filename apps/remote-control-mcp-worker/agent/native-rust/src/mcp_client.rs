//! Local stdio protocol shared by curated MCP servers.
//! The caller owns process lifetime, authorization, deadline and receipts.
//! No process launch, installation, implicit retry or tool rewrite.
use crate::builtin_mcp::BuiltinMcp;
use crate::receipts::{Admission, Receipt, ReceiptError, ReceiptStore};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{BufRead, Read, Write};

const PROTOCOL: &str = "2025-11-25";
// Wire frames are bounded before JSON parsing; a paginated catalog is
// independently bounded before its aggregate is published.
pub(crate) const MAX_FRAME_BYTES: usize = crate::protocol_limits::MCP_UPSTREAM_FRAME_BYTES;
pub(crate) const MAX_CATALOG_BYTES: usize = crate::protocol_limits::MCP_CATALOG_BYTES;
const MAX_PAGES: usize = 64;
// Match the public Worker call adapter's UTF-8 byte limit.
const MAX_TOOL_NAME_BYTES: usize = 256;
pub(crate) fn valid_tool_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= MAX_TOOL_NAME_BYTES
}

// Validate the negotiated MCP tool-schema envelope, not every JSON Schema
// keyword or the call arguments (the upstream server owns that validation).
fn valid_tool_schema(schema: &Value) -> bool {
    schema.is_object()
        && schema["type"] == "object"
        && schema.get("$schema").is_none_or(Value::is_string)
        && schema.get("properties").is_none_or(|properties| {
            properties
                .as_object()
                .is_some_and(|fields| fields.values().all(|v| v.is_object() || v.is_boolean()))
        })
        && schema.get("required").is_none_or(|required| {
            required
                .as_array()
                .is_some_and(|names| names.iter().all(Value::is_string))
        })
}

// Validate only the negotiated content block envelope. Leave media decoding,
// resource access and the semantics of structured results to their consumers.
fn valid_content_block(block: &Value) -> bool {
    match block["type"].as_str() {
        Some("text") => block["text"].is_string(),
        Some("image" | "audio") => block["data"].is_string() && block["mimeType"].is_string(),
        Some("resource_link") => block["uri"].is_string() && block["name"].is_string(),
        Some("resource") => {
            let resource = &block["resource"];
            resource["uri"].is_string()
                && match (resource.get("text"), resource.get("blob")) {
                    (Some(text), None) => text.is_string(),
                    (None, Some(blob)) => blob.is_string(),
                    _ => false,
                }
        }
        _ => false,
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("MCP transport failed")]
    Transport(#[from] std::io::Error),
    #[error("invalid or unexpected MCP protocol message")]
    Protocol,
    #[error("MCP server identity, negotiated protocol or tool catalog is incompatible")]
    Incompatible,
    #[error("MCP result exceeds the bounded protocol budget")]
    Oversize,
    #[error("MCP connection is unusable; reconcile any uncertain operation")]
    Unusable,
    #[error("native browser connection unavailable; rediscover the selected instance")]
    SharedBrowserUnavailable,
    #[error("native browser connection changed during the operation; effect unknown")]
    SharedBrowserChanged,
    #[error("MCP catalog changed during discovery; discover again")]
    CatalogChanged,
    #[error("MCP catalog check failed before tool dispatch: {0}")]
    CatalogCheck(Box<Error>),
    #[error("tool not present in the current MCP catalog")]
    UnknownTool,
    #[error("tool arguments must be a JSON object")]
    InvalidArguments,
    #[error("upstream MCP JSON-RPC error")]
    Rpc(Value),
}

impl Error {
    /// Stable, safe diagnosis; upstream payload and raw stderr are not receipts.
    pub(crate) fn safe_summary(&self) -> &'static str {
        match self {
            Self::Transport(error) if error.kind() == std::io::ErrorKind::TimedOut => {
                "MCP protocol deadline exceeded."
            }
            Self::Transport(_) => "MCP transport failed; effect may be unknown.",
            Self::Protocol => "MCP protocol response invalid or incompatible.",
            Self::Incompatible => {
                "MCP server identity, negotiated protocol or tool catalog is incompatible."
            }
            Self::Oversize => "MCP protocol or catalog size limit exceeded.",
            Self::Unusable => "MCP connection unavailable before dispatch.",
            Self::SharedBrowserUnavailable => "Selected native browser connection unavailable or not approved; enable native remote debugging and rediscover the same instance.",
            Self::SharedBrowserChanged => "Selected native browser connection changed during the operation; reconcile any effect before rediscovery.",
            Self::CatalogChanged => "MCP catalog changed; discover again before calling.",
            Self::CatalogCheck(_) => "MCP catalog check failed before tool dispatch.",
            Self::UnknownTool => "Tool not in current MCP catalog.",
            Self::InvalidArguments => "MCP arguments must be a JSON object.",
            Self::Rpc(_) => "Upstream MCP returned a JSON-RPC error; effect unconfirmed.",
        }
    }
}

pub(crate) fn call_intent(
    mcp_id: &str,
    instance: &str,
    server: &Value,
    name: &str,
    args: &Value,
) -> Value {
    json!({"mcp_id":mcp_id,"instance":instance,"server":server,"name":name,"arguments":args})
}

pub(crate) fn call_outcome(result: &Result<Value, Error>) -> (&'static str, &'static str, bool) {
    match result {
        Ok(result) if result["isError"] == true => {
            ("failed", "Upstream MCP returned a tool error.", false)
        }
        Ok(_) => ("completed", "Upstream MCP returned a result.", false),
        Err(
            error @ (Error::UnknownTool
            | Error::InvalidArguments
            | Error::Unusable
            | Error::SharedBrowserUnavailable
            | Error::CatalogChanged
            | Error::CatalogCheck(_)),
        ) => ("failed", error.safe_summary(), true),
        Err(error) => ("unknown", error.safe_summary(), false),
    }
}

/// An actual upstream response is distinct from a historical receipt.
/// Historical receipts alone do not contain the original result payload.
#[derive(Debug)]
pub enum RecordedCall {
    Returned { receipt: Receipt, result: Value },
    PreviouslyRecorded(Receipt),
    Conflict(Receipt),
    Unavailable,
    Rejected { receipt: Receipt, error: Error },
    Uncertain { receipt: Receipt, error: Error },
}

/// Serialized client for one already-owned process. A lost or invalid response
/// poisons the connection; callers must never infer that an effect did not occur.
pub struct Client<R, W> {
    reader: R,
    writer: W,
    next_id: u64,
    usable: bool,
    catalog_changed: bool,
    list_changed_notifications: bool,
    tools: HashSet<String>,
    server_info: Value,
    builtin: BuiltinMcp,
}
impl<R: BufRead, W: Write> Client<R, W> {
    pub fn connect(builtin: BuiltinMcp, reader: R, writer: W) -> Result<Self, Error> {
        let mut client = Self {
            reader,
            writer,
            next_id: 1,
            usable: true,
            catalog_changed: false,
            list_changed_notifications: false,
            tools: HashSet::new(),
            server_info: Value::Null,
            builtin,
        };
        let result = client.request(
            "initialize",
            json!({
                "protocolVersion":PROTOCOL,"capabilities":{},
                "clientInfo":{"name":"rca","version":env!("CARGO_PKG_VERSION")}
            }),
        )?;
        if result["protocolVersion"] != PROTOCOL
            || !result["capabilities"]["tools"].is_object()
            || result["serverInfo"]["name"] != builtin.server_name
            || !result["serverInfo"]["version"]
                .as_str()
                .is_some_and(|v| !v.is_empty())
        {
            return Err(Error::Incompatible);
        }
        client.server_info = result["serverInfo"].clone();
        client.list_changed_notifications = result["capabilities"]["tools"]["listChanged"] == true;
        client.send(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}))?;
        Ok(client)
    }

    pub fn server_info(&self) -> &Value {
        &self.server_info
    }

    pub fn list_tools(&mut self) -> Result<Vec<Value>, Error> {
        self.tools.clear();
        self.catalog_changed = false;
        let mut tools = Vec::new();
        let mut names = HashSet::new();
        let mut cursors = HashSet::new();
        let mut params = json!({});
        let mut size = 2usize; // JSON array brackets
        for _ in 0..MAX_PAGES {
            let result = match self.request("tools/list", params) {
                Err(Error::Rpc(error)) if error["code"] == -32601 => {
                    // A server advertising tools must implement tools/list.
                    return Err(Error::Incompatible);
                }
                result => result?,
            };
            if self.catalog_changed {
                return Err(Error::CatalogChanged);
            }
            let page = result["tools"].as_array().ok_or(Error::Incompatible)?;
            for tool in page {
                let name = tool["name"]
                    .as_str()
                    .filter(|s| valid_tool_name(s))
                    .ok_or(Error::Incompatible)?;
                if !valid_tool_schema(&tool["inputSchema"])
                    || !tool.get("outputSchema").is_none_or(valid_tool_schema)
                    || !tool.get("description").is_none_or(Value::is_string)
                    || !tool.get("title").is_none_or(Value::is_string)
                    || !names.insert(name.to_owned())
                {
                    return Err(Error::Incompatible);
                }
                size = size.saturating_add(tool.to_string().len() + usize::from(!tools.is_empty()));
                if size > MAX_CATALOG_BYTES {
                    return Err(Error::Oversize);
                }
                tools.push(tool.clone());
            }
            match result.get("nextCursor") {
                None | Some(Value::Null) => {
                    self.tools = names;
                    return Ok(tools);
                }
                Some(Value::String(cursor))
                    if !cursor.is_empty() && cursors.insert(cursor.clone()) =>
                {
                    params = json!({"cursor":cursor});
                }
                _ => return Err(Error::Incompatible),
            }
        }
        Err(Error::Oversize)
    }

    /// Arguments are passed without rewriting; the official MCP validates its
    /// current inputSchema. Tool-level isError and all native result content are
    /// returned unchanged. A transport failure never causes a second call.
    pub fn call_tool(&mut self, name: &str, args: Value) -> Result<Value, Error> {
        if !self.usable {
            return Err(Error::Unusable);
        }
        if !self.tools.contains(name) {
            return Err(Error::UnknownTool);
        }
        if !args.is_object() {
            return Err(Error::InvalidArguments);
        }
        // Only servers advertising dynamic catalogs incur a protocol ping.
        // A queued list_changed notice is drained before dispatch, not after
        // the next mutating call. A concurrent change after the ping remains
        // an upstream protocol race; the server still validates the call.
        if self.list_changed_notifications {
            self.request("ping", json!({}))
                .map_err(|error| Error::CatalogCheck(Box::new(error)))?;
            if self.catalog_changed || !self.tools.contains(name) {
                return Err(Error::CatalogChanged);
            }
        }
        let result = self.request("tools/call", json!({"name":name,"arguments":args}))?;
        if !result["content"]
            .as_array()
            .is_some_and(|blocks| blocks.iter().all(valid_content_block))
            || result
                .get("isError")
                .is_some_and(|value| !value.is_boolean())
            || result
                .get("structuredContent")
                .is_some_and(|value| !value.is_object())
        {
            self.usable = false;
            return Err(Error::Protocol);
        }
        Ok(result)
    }

    /// The Agent supplies its existing receipt store and the identity of its
    /// owned MCP instance. The caller serializes calls and owns the deadline,
    /// cancellation and result retention. No new receipt database or replay.
    pub fn call_recorded(
        &mut self,
        receipts: &mut ReceiptStore,
        operation_id: &str,
        instance_id: &str,
        name: &str,
        args: Value,
        lease_active: impl Fn() -> bool,
    ) -> Result<RecordedCall, ReceiptError> {
        if !lease_active() {
            return Ok(RecordedCall::Unavailable);
        }
        if !crate::receipts::valid_id(instance_id) {
            return Err(ReceiptError::InvalidOperation);
        }
        let intent = call_intent(self.builtin.id, instance_id, &self.server_info, name, &args);
        match receipts.admit(operation_id, "mcp_call", &intent)? {
            Admission::Conflict(receipt) => return Ok(RecordedCall::Conflict(receipt)),
            Admission::Full => return Ok(RecordedCall::Unavailable),
            Admission::Same(receipt) => {
                let receipt = if matches!(receipt.state.as_str(), "admitted" | "running") {
                    receipts.update(
                        operation_id,
                        "unknown",
                        "Effect cannot be established.",
                        None,
                        false,
                    )?
                } else {
                    receipt
                };
                return Ok(RecordedCall::PreviouslyRecorded(receipt));
            }
            Admission::New(_) => {}
        }
        receipts.update(
            operation_id,
            "running",
            "MCP call in progress.",
            None,
            false,
        )?;
        if !lease_active() {
            receipts.update(
                operation_id,
                "failed",
                "Lease revoked before dispatch.",
                None,
                true,
            )?;
            return Ok(RecordedCall::Unavailable);
        }
        let result = self.call_tool(name, args);
        let (state, summary, no_effect) = call_outcome(&result);
        let receipt = receipts
            .update(operation_id, state, summary, None, no_effect)
            .map_err(|error| {
                if no_effect {
                    error
                } else {
                    error.after_effect()
                }
            })?;
        Ok(match result {
            Ok(result) => RecordedCall::Returned { receipt, result },
            Err(error) if no_effect => RecordedCall::Rejected { receipt, error },
            Err(error) => RecordedCall::Uncertain { receipt, error },
        })
    }

    fn send(&mut self, frame: &Value) -> Result<(), Error> {
        let bytes = serde_json::to_vec(frame).map_err(|_| Error::Protocol)?;
        if bytes.len() + 1 > MAX_FRAME_BYTES {
            return Err(Error::Oversize);
        }
        self.writer.write_all(&bytes)?;
        self.writer.write_all(b"\n")?;
        self.writer.flush()?;
        Ok(())
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, Error> {
        if !self.usable {
            return Err(Error::Unusable);
        }
        let id = self.next_id;
        self.next_id = id.checked_add(1).ok_or(Error::Protocol)?;
        let result = self.exchange(id, method, params);
        if result.as_ref().is_err_and(|e| !matches!(e, Error::Rpc(_))) {
            self.usable = false;
        }
        result
    }

    fn exchange(&mut self, id: u64, method: &str, params: Value) -> Result<Value, Error> {
        self.send(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
        for _ in 0..64 {
            let mut line = Vec::new();
            let len = (&mut self.reader)
                .take(MAX_FRAME_BYTES as u64 + 1)
                .read_until(b'\n', &mut line)?;
            if len > MAX_FRAME_BYTES {
                return Err(Error::Oversize);
            }
            if len == 0 || line.last() != Some(&b'\n') {
                return Err(Error::Protocol);
            }
            let reply: Value = serde_json::from_slice(&line).map_err(|_| Error::Protocol)?;
            if reply["jsonrpc"] != "2.0" {
                return Err(Error::Protocol);
            }
            if let Some(method) = reply["method"].as_str() {
                if let Some(request_id) = reply.get("id") {
                    // The client advertises no host facilities. Only ping can
                    // be fulfilled; no sampling, roots, elicitation or execution.
                    let answer = if method == "ping" {
                        json!({"jsonrpc":"2.0","id":request_id,"result":{}})
                    } else {
                        json!({"jsonrpc":"2.0","id":request_id,"error":{"code":-32601,"message":"Method not supported"}})
                    };
                    self.send(&answer)?;
                } else if method == "notifications/tools/list_changed" {
                    // An already dispatched call keeps its own result. A next
                    // call cannot use a catalog invalidated by this notice.
                    self.tools.clear();
                    self.catalog_changed = true;
                }
                continue;
            }
            if reply["id"] != id {
                return Err(Error::Protocol);
            }
            return match (reply.get("result"), reply.get("error")) {
                (Some(result), None) => Ok(result.clone()),
                (None, Some(error)) if error["code"].is_i64() && error["message"].is_string() => {
                    Err(Error::Rpc(error.clone()))
                }
                _ => Err(Error::Protocol),
            };
        }
        Err(Error::Protocol)
    }
}
