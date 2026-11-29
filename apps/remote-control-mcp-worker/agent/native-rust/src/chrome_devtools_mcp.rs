//! Local stdio protocol for the selected Chrome DevTools MCP.
//! The caller owns process lifetime, authorization, deadline and receipts.
//! No process launch, implicit retry, generic server configuration or tool rewrite.
use crate::receipts::{Admission, Receipt, ReceiptError, ReceiptStore};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{BufRead, Read, Write};

const PROTOCOL: &str = "2025-11-25";
const MAX_FRAME: u64 = 2 * 1024 * 1024;
const MAX_CATALOG: usize = 2 * 1024 * 1024;
const MAX_PAGES: usize = 64;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("MCP transport failed")]
    Transport(#[from] std::io::Error),
    #[error("invalid or unexpected MCP protocol message")]
    Protocol,
    #[error("MCP result exceeds the bounded protocol budget")]
    Oversize,
    #[error("MCP connection is unusable; reconcile any uncertain operation")]
    Unusable,
    #[error("MCP catalog changed during discovery; discover again")]
    CatalogChanged,
    #[error("tool not present in the current MCP catalog")]
    UnknownTool,
    #[error("tool arguments must be a JSON object")]
    InvalidArguments,
    #[error("upstream MCP JSON-RPC error")]
    Rpc(Value),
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
    tools: HashSet<String>,
    server_info: Value,
}
impl<R: BufRead, W: Write> Client<R, W> {
    pub fn connect(reader: R, writer: W) -> Result<Self, Error> {
        let mut client = Self {
            reader,
            writer,
            next_id: 1,
            usable: true,
            catalog_changed: false,
            tools: HashSet::new(),
            server_info: Value::Null,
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
            || result["serverInfo"]["name"] != "chrome_devtools"
            || !result["serverInfo"]["version"]
                .as_str()
                .is_some_and(|v| !v.is_empty())
        {
            return Err(Error::Protocol);
        }
        client.server_info = result["serverInfo"].clone();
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
        let mut size = 0usize;
        for _ in 0..MAX_PAGES {
            let result = self.request("tools/list", params)?;
            if self.catalog_changed {
                return Err(Error::CatalogChanged);
            }
            let page = result["tools"].as_array().ok_or(Error::Protocol)?;
            for tool in page {
                let name = tool["name"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .ok_or(Error::Protocol)?;
                if !tool["inputSchema"].is_object() || !names.insert(name.to_owned()) {
                    return Err(Error::Protocol);
                }
                size = size.saturating_add(tool.to_string().len());
                if size > MAX_CATALOG {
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
                _ => return Err(Error::Protocol),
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
        let result = self.request("tools/call", json!({"name":name,"arguments":args}))?;
        if !result["content"].is_array()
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
        let intent = json!({
            "instance":instance_id,"server":self.server_info,
            "name":name,"arguments":args
        });
        match receipts.admit(operation_id, "chrome_devtools_call", &intent)? {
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
        match self.call_tool(name, args) {
            Ok(result) => {
                // Tool-level errors may follow partial external effects.
                let (state, summary) = if result["isError"] == true {
                    ("failed", "Upstream MCP returned a tool error.")
                } else {
                    ("completed", "Upstream MCP returned a result.")
                };
                let receipt = receipts
                    .update(operation_id, state, summary, None, false)
                    .map_err(ReceiptError::after_effect)?;
                Ok(RecordedCall::Returned { receipt, result })
            }
            Err(error @ (Error::UnknownTool | Error::InvalidArguments | Error::Unusable)) => {
                let receipt = receipts.update(
                    operation_id,
                    "failed",
                    "MCP call rejected before dispatch.",
                    None,
                    true,
                )?;
                Ok(RecordedCall::Rejected { receipt, error })
            }
            Err(error) => {
                let receipt = receipts
                    .update(
                        operation_id,
                        "unknown",
                        "MCP effect cannot be established.",
                        None,
                        false,
                    )
                    .map_err(ReceiptError::after_effect)?;
                Ok(RecordedCall::Uncertain { receipt, error })
            }
        }
    }

    fn send(&mut self, frame: &Value) -> Result<(), Error> {
        let bytes = serde_json::to_vec(frame).map_err(|_| Error::Protocol)?;
        if bytes.len() as u64 + 1 > MAX_FRAME {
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
                .take(MAX_FRAME + 1)
                .read_until(b'\n', &mut line)?;
            if len as u64 > MAX_FRAME {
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
