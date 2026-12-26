//! Internal curated MCP dispatch. The existing Agent executor owns all receipts;
//! an owned protocol task performs only bounded upstream I/O. No public tool
//! tool definitions or remote-provided installation/launch command.
#![cfg(any(target_os = "linux", target_os = "macos", windows))]

use crate::builtin_install::{self, InstallError, LaunchSelection, PreparedLaunch};
use crate::builtin_mcp::{BuiltinMcp, BuiltinMcpLaunch};
#[cfg(target_os = "macos")]
use crate::darwin_managed::{CleanupState, DarwinManagedSessions as ManagedSessions, SessionState};
#[cfg(target_os = "linux")]
use crate::linux_managed::{LinuxManagedSessions as ManagedSessions, SessionState};
#[cfg(target_os = "linux")]
use crate::linux_supervisor::CleanupState;
use crate::mcp_client::{call_intent, call_outcome, valid_tool_name, Client, Error};
use crate::protocol_io::{ProtocolDeadline, ProtocolDiagnostics, ProtocolReader, ProtocolWriter};
use crate::receipts::{Admission, Receipt, ReceiptError, ReceiptStore};
use crate::session::ExecutionLease;
#[cfg(windows)]
use crate::windows_job::JobCleanup as CleanupState;
#[cfg(windows)]
use crate::windows_managed::{SessionState, WindowsManagedSessions as ManagedSessions};
use base64::Engine as _;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::io::BufReader;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{
    mpsc::{self, Receiver, TryRecvError},
    Arc,
};
use std::time::{Duration, Instant};

const START: &str = "mcp_start";
const CALL: &str = "mcp_call";
const RESULT: &str = "mcp_result";
const PAGE_BYTES: usize = crate::protocol_limits::MCP_LEGACY_PAGE_BYTES;
// Discovery combines a paginated catalog with serverInfo from initialize.
// Ordinary tool results remain subject to the smaller wire-frame limit.
const RESULT_BYTES: usize = crate::protocol_limits::MCP_RESULT_BYTES;
const CACHE_BYTES: usize = 8 * 1024 * 1024;
const CACHE_COUNT: usize = 8;
const CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const CALL_LIMIT: Duration = Duration::from_secs(120);
const START_LIMIT: Duration = Duration::from_secs(60);
// Idle protocol instances own processes too. Recycle only between operations.
const IDLE_LIMIT: Duration = Duration::from_secs(10 * 60);

// Valid MCP tool errors are failures even when the protocol exchange succeeds.
// Keep only the same safe summary and bounded private stderr as protocol errors.
fn failure_diagnostic_summary(tool: &str, result: &Result<Value, Error>) -> Option<&'static str> {
    match result {
        Ok(value) if tool == CALL && value["isError"] == true => Some(call_outcome(result).1),
        Err(error)
            if !matches!(
                error,
                Error::UnknownTool | Error::InvalidArguments | Error::CatalogChanged
            ) =>
        {
            Some(error.safe_summary())
        }
        _ => None,
    }
}

// Disconnect always retires the instance, but it cannot make a confirmed
// pre-dispatch rejection uncertain. Reuse the receipt classifier's no-effect
// evidence; only a possible upstream effect becomes unknown on connection loss.
fn settle_shared_call(result: Result<Value, Error>, current: bool) -> (Result<Value, Error>, bool) {
    if !current {
        let result = if call_outcome(&result).2 {
            result
        } else {
            Err(Error::SharedBrowserChanged)
        };
        return (result, false);
    }
    let keep = matches!(
        &result,
        Ok(_)
            | Err(Error::Rpc(_)
                | Error::UnknownTool
                | Error::InvalidArguments
                | Error::CatalogChanged)
    );
    (result, keep)
}

pub(crate) fn valid_operation(tool: &str, args: &Value) -> bool {
    let Some(object) = args.as_object() else {
        return false;
    };
    if !args["mcp_id"]
        .as_str()
        .is_some_and(crate::receipts::valid_id)
    {
        return false;
    }
    match tool {
        START => {
            object.len() == 1
                || (object.len() == 2
                    && args["mode"].as_str().is_some_and(crate::receipts::valid_id))
        }
        CALL => {
            object.len() == 4
                && args["instance_id"]
                    .as_str()
                    .is_some_and(crate::identity::valid_device_id)
                && args["name"].as_str().is_some_and(valid_tool_name)
                && args["arguments"].is_object()
        }
        _ => false,
    }
}

pub(crate) fn valid_result_read(tool: &str, args: &Value, wire_bytes: usize) -> bool {
    tool == RESULT
        && args.as_object().is_some_and(|o| {
            (o.len() == 2
                && crate::native_read::integer_in_range(&args["offset"], 0, RESULT_BYTES as i64)
                    .is_some())
                || (wire_bytes > crate::protocol_limits::LEGACY_WIRE_BYTES
                    && o.len() == 1
                    && !o.contains_key("offset"))
        })
        && args["operation_id"]
            .as_str()
            .is_some_and(crate::receipts::valid_id)
}

pub(crate) fn operation_result(id: &str, status: &str, receipt: Option<&Receipt>) -> Value {
    json!({"operation_id":id,"status":status,"receipt":receipt,
        "session_id":receipt.and_then(|r| r.session_id.as_deref())})
}

struct Cached {
    id: String,
    bytes: Vec<u8>,
    expires: Instant,
}
#[derive(Default)]
struct Results(VecDeque<Cached>);
impl Results {
    fn expire(&mut self) {
        self.0.retain(|v| v.expires > Instant::now());
    }
    fn insert(&mut self, id: &str, value: Value) -> bool {
        self.expire();
        let Ok(bytes) = serde_json::to_vec(&value) else {
            return false;
        };
        if bytes.len() > RESULT_BYTES {
            return false;
        }
        self.remove(id);
        while self.0.len() >= CACHE_COUNT
            || self.0.iter().map(|v| v.bytes.len()).sum::<usize>() + bytes.len() > CACHE_BYTES
        {
            self.0.pop_front();
        }
        self.0.push_back(Cached {
            id: id.to_owned(),
            bytes,
            expires: Instant::now() + CACHE_TTL,
        });
        true
    }
    fn remove(&mut self, id: &str) {
        self.0.retain(|v| v.id != id);
    }
    fn read(&mut self, id: &str, offset: Option<usize>, receipt: Option<&Receipt>) -> Value {
        self.expire();
        let Some(receipt) = receipt.filter(|r| matches!(r.tool_name.as_str(), START | CALL)) else {
            return json!({"operation_id":id,"status":"not_found"});
        };
        let Some(value) = self.0.iter().find(|v| v.id == id) else {
            let status = match receipt.state.as_str() {
                "admitted" | "running" => "running",
                _ => "result_unavailable",
            };
            return json!({"operation_id":id,"status":status,"receipt_state":receipt.state});
        };
        let Some(offset) = offset else {
            return match serde_json::from_slice::<Value>(&value.bytes) {
                Ok(result) => json!({"operation_id":id,"status":"available","result":result}),
                Err(_) => json!({"operation_id":id,"status":"result_unavailable"}),
            };
        };
        if offset > value.bytes.len() {
            return json!({"operation_id":id,"status":"invalid_offset"});
        }
        let end = (offset + PAGE_BYTES).min(value.bytes.len());
        json!({"operation_id":id,"status":"available","offset":offset,"next_offset":end,
            "eof":end==value.bytes.len(),"total_bytes":value.bytes.len(),"encoding":"base64",
            "data":base64::engine::general_purpose::STANDARD.encode(&value.bytes[offset..end])})
    }
}

type OwnedClient = Client<BufReader<ProtocolReader>, ProtocolWriter>;
struct Active {
    instance: String,
    lease: ExecutionLease,
    deadline: ProtocolDeadline,
    diagnostics: ProtocolDiagnostics,
    client: OwnedClient,
    installation: Option<(String, Option<String>)>,
    #[cfg(windows)]
    shared: Option<crate::shared_browser::SharedBrowser>,
}
impl Active {
    fn shared_current(&self) -> bool {
        #[cfg(windows)]
        return self
            .shared
            .as_ref()
            .is_none_or(|browser| browser.still_current());
        #[cfg(not(windows))]
        true
    }

    fn catalog(&mut self, builtin: BuiltinMcp) -> Result<Value, Error> {
        if !self.shared_current() {
            return Err(Error::SharedBrowserUnavailable);
        }
        let tools = self.client.list_tools()?;
        if !self.shared_current() {
            return Err(Error::SharedBrowserUnavailable);
        }
        let mut result = json!({"mcp_id":builtin.id,"instance_id":self.instance,"serverInfo":self.client.server_info(),"tools":tools});
        if let Some((version, fallback)) = &self.installation {
            result["installation"] = json!({"version":version,"fallback":fallback});
        }
        Ok(result)
    }

    fn initial_catalog(
        &mut self,
        builtin: BuiltinMcp,
        _sessions: &ManagedSessions,
    ) -> Result<Value, Error> {
        let catalog = self.catalog(builtin)?;
        // An upstream catalog alone proves neither browser availability nor
        // the actual user approval. Exercise the same native connection
        // users will call; do not publish its private page list as discovery.
        #[cfg(windows)]
        if let Some(shared) = &mut self.shared {
            let result = self.client.call_tool("list_pages", json!({}));
            match result {
                Ok(reply) if reply["isError"] != true => (),
                Ok(_) | Err(Error::Rpc(_) | Error::UnknownTool) => {
                    return Err(Error::SharedBrowserUnavailable)
                }
                Err(error) => return Err(error),
            }
            if !shared.pin_connection(|pid| _sessions.owns_protocol_process(&self.instance, pid))
                || !shared.still_current()
            {
                return Err(Error::SharedBrowserUnavailable);
            }
        }
        Ok(catalog)
    }
}
struct Finished {
    active: Option<Active>,
    result: Result<Value, Error>,
}
struct Pending {
    id: String,
    tool: &'static str,
    instance: String,
    lease: ExecutionLease,
    server: Option<Value>,
    startup_slot: Option<String>,
    cancelled: bool,
    diagnostics: ProtocolDiagnostics,
    rx: Receiver<Finished>,
}

struct Preparation {
    id: String,
    rollback: bool,
    lease: ExecutionLease,
    cancel: Arc<AtomicBool>,
    rx: Receiver<Result<(PreparedLaunch, LaunchSelection), InstallError>>,
}
impl Drop for Preparation {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
    }
}

struct McpInstance {
    builtin: BuiltinMcp,
    sessions: Arc<ManagedSessions>,
    // Supplied by the local trusted caller, never from the signed WSS request.
    launch: BuiltinMcpLaunch,
    preparing: Option<Preparation>,
    active: Option<Active>,
    pending: Option<Pending>,
    owned_instance: Option<String>,
    selection: Option<LaunchSelection>,
    idle_since: Instant,
    consent_generation: Option<String>,
    session_browser: bool,
    #[cfg(target_os = "linux")]
    browser: crate::session_browser::SessionBrowser,
}
impl McpInstance {
    fn new(
        sessions: Arc<ManagedSessions>,
        launch: BuiltinMcpLaunch,
        session_browser: bool,
    ) -> Self {
        Self {
            sessions,
            builtin: launch.builtin(),
            launch,
            preparing: None,
            active: None,
            pending: None,
            owned_instance: None,
            selection: None,
            idle_since: Instant::now(),
            consent_generation: None,
            session_browser,
            #[cfg(target_os = "linux")]
            browser: Default::default(),
        }
    }

    fn current_consent(&self) -> Option<String> {
        match &self.launch {
            BuiltinMcpLaunch::Fixture { .. } => Some("fixture".into()),
            BuiltinMcpLaunch::Installed {
                identity_parent,
                device_id,
                ..
            } => builtin_install::consent_generation(identity_parent, device_id, self.builtin),
        }
    }
    fn stop_instance(&self, instance: &str) {
        self.sessions.request_stop(instance);
    }

    #[cfg(target_os = "linux")]
    fn host_activity<'a>(
        preparing: bool,
        pending: bool,
        active: Option<&'a Active>,
        owned: bool,
    ) -> crate::session_browser::HostActivity<'a> {
        use crate::session_browser::HostActivity;
        if preparing || pending {
            HostActivity::Busy
        } else if let Some(active) = active {
            HostActivity::Active {
                id: &active.instance,
                lease_active: active.lease.is_active(),
            }
        } else if owned {
            HostActivity::Settling
        } else {
            HostActivity::Absent
        }
    }

    // Only an established, locally owned, idle instance can be shut down
    // for a manual upgrade. Preparation, exchanges and unsettled ownership
    // are not idle even when no shell command is running.
    #[cfg(any(windows, all(test, target_os = "linux")))]
    fn idle_owned_process(&self) -> Option<&str> {
        if self.session_browser || self.preparing.is_some() || self.pending.is_some() {
            return None;
        }
        let active = self.active.as_ref()?;
        (self.owned_instance.as_deref() == Some(active.instance.as_str())
            && active.lease.is_active()
            && self.running(&active.instance))
        .then_some(active.instance.as_str())
    }

    fn stop_idle_instance(&mut self) {
        let Some(active) = self.active.take() else {
            return;
        };
        self.stop_browser_instance(&active.instance);
    }

    fn stop_browser_instance(&mut self, instance: &str) {
        #[cfg(target_os = "linux")]
        if self.session_browser {
            let profile = self
                .selection
                .as_ref()
                .and_then(LaunchSelection::session_profile);
            self.browser
                .close_host(&self.sessions, instance, profile.as_deref());
        }
        self.stop_instance(instance);
    }

    #[cfg(target_os = "linux")]
    fn drainable_browser(&self) -> Option<&str> {
        if !self.session_browser {
            return None;
        }
        self.browser.drainable(
            &self.sessions,
            Self::host_activity(
                self.preparing.is_some(),
                self.pending.is_some(),
                self.active.as_ref(),
                self.owned_instance.is_some(),
            ),
        )
    }

    fn running(&self, instance: &str) -> bool {
        self.sessions
            .get(instance)
            .is_some_and(|s| s.state == SessionState::Running)
    }

    pub(crate) fn is_quiescent(&self) -> bool {
        self.active.is_none()
            && self.pending.is_none()
            && self.preparing.is_none()
            && self.owned_instance.is_none()
    }

    pub(crate) fn cancel(&mut self) {
        if let Some(preparing) = &self.preparing {
            preparing.cancel.store(true, Ordering::Release);
        }
        if let Some(active) = self.active.take() {
            self.stop_instance(&active.instance);
        }
        if let Some(pending) = &mut self.pending {
            pending.cancelled = true;
            self.sessions.request_stop(&pending.instance);
        }
    }

    fn reconcile(
        &mut self,
        receipts: &mut ReceiptStore,
        results: &mut Results,
    ) -> Result<(), ReceiptError> {
        // Re-read the local consent only when an instance or installation is live.
        // Disabling never requires restarting RCA or withdrawing the device grant.
        let enabled = (self.active.is_none() && self.pending.is_none() && self.preparing.is_none())
            || (self.consent_generation.is_some()
                && self.consent_generation == self.current_consent());
        if !enabled {
            self.cancel();
        }
        if self
            .active
            .as_ref()
            .is_some_and(|a| !a.lease.is_active() || !self.running(&a.instance))
        {
            if let Some(active) = self.active.take() {
                self.stop_instance(&active.instance);
            }
        } else if self.active.is_some() && self.idle_since.elapsed() >= IDLE_LIMIT {
            self.stop_idle_instance();
        }
        #[cfg(target_os = "linux")]
        self.browser.reconcile_close(&self.sessions);
        if self.active.is_none() && self.pending.is_none() {
            // Only the existing registry can settle ownership. Do not start
            // another instance while old cleanup remains running or unknown.
            if self.owned_instance.as_ref().is_some_and(|id| {
                self.sessions.get(id).is_none_or(|s| {
                    s.state != SessionState::Running && s.cleanup == Some(CleanupState::Confirmed)
                })
            }) {
                self.owned_instance = None;
            }
        }
        if let Some(preparing) = self.preparing.as_ref() {
            if !preparing.lease.is_active() {
                preparing.cancel.store(true, Ordering::Release);
            }
            let result = match preparing.rx.try_recv() {
                Ok(result) => result,
                Err(TryRecvError::Empty) => return Ok(()),
                Err(TryRecvError::Disconnected) => {
                    let p = self.preparing.take().expect("preparation");
                    receipts.update(
                        &p.id,
                        "unknown",
                        "MCP installation task result unavailable.",
                        None,
                        false,
                    )?;
                    return Ok(());
                }
            };
            let p = self.preparing.take().expect("preparation");
            match result {
                Ok((ready, selection))
                    if enabled && p.lease.is_active() && !p.cancel.load(Ordering::Acquire) =>
                {
                    self.selection = Some(selection);
                    self.start_prepared(
                        receipts,
                        &p.id,
                        &p.lease,
                        &ready.command,
                        Some((ready.slot, ready.version, ready.fallback)),
                    )?;
                }
                Ok(_) => {
                    receipts.update(
                        &p.id,
                        "failed",
                        "MCP instance launch cancelled after installation.",
                        None,
                        false,
                    )?;
                }
                Err(error) => {
                    let no_effect = !p.rollback
                        && matches!(
                            error,
                            InstallError::NotEnabled | InstallError::Account | InstallError::Busy
                        );
                    #[cfg(windows)]
                    let no_effect = no_effect
                        || (!p.rollback && matches!(error, InstallError::SharedBrowser(_)));
                    let summary = error.to_string();
                    let (state, owned, diagnostic_session) = match error {
                        InstallError::Owned { session_id, .. } => {
                            ("unknown", Some(session_id), None)
                        }
                        InstallError::State => ("unknown", None, None),
                        InstallError::CommandFailed { session_id, .. } => {
                            ("failed", None, Some(session_id))
                        }
                        _ => ("failed", None, None),
                    };
                    self.owned_instance = owned;
                    receipts.update(
                        &p.id,
                        state,
                        &summary,
                        self.owned_instance
                            .as_deref()
                            .or(diagnostic_session.as_deref()),
                        no_effect,
                    )?;
                }
            }
        }
        let Some(pending) = self.pending.as_ref() else {
            return Ok(());
        };
        if !pending.lease.is_active() {
            self.stop_instance(&pending.instance);
        }
        let finished = match pending.rx.try_recv() {
            Ok(result) => result,
            Err(TryRecvError::Empty) => return Ok(()),
            Err(TryRecvError::Disconnected) => Finished {
                active: None,
                result: Err(Error::Transport(std::io::Error::other(
                    "MCP task response unavailable",
                ))),
            },
        };
        let pending = self.pending.take().expect("pending task");
        if pending.lease.is_active() {
            if let (
                Some(summary),
                BuiltinMcpLaunch::Installed {
                    identity_parent,
                    device_id,
                    ..
                },
            ) = (
                failure_diagnostic_summary(pending.tool, &finished.result),
                &self.launch,
            ) {
                builtin_install::record_installed_failure(
                    identity_parent,
                    device_id,
                    self.builtin,
                    if pending.startup_slot.is_some() {
                        "startup"
                    } else if pending.tool == START {
                        "tool discovery"
                    } else {
                        "tool call"
                    },
                    &pending.instance,
                    summary,
                    // Shared browser diagnostics may contain unrelated
                    // page details. Keep the same safe cause, not raw stderr.
                    &if self.builtin.is_shared_browser() {
                        Vec::new()
                    } else {
                        pending.diagnostics.excerpt()
                    },
                );
            }
        }
        if enabled
            && !pending.cancelled
            && pending.lease.is_active()
            // A native approval failure is not package incompatibility.
            // The isolated installation candidate probe already provides
            // version fallback; never ask again silently in this intent.
            && !self.builtin.is_shared_browser()
            && matches!(
                finished.result,
                Err(Error::Incompatible | Error::Transport(_) | Error::Protocol | Error::Oversize)
            )
        {
            if let (
                Some(slot),
                BuiltinMcpLaunch::Installed {
                    identity_parent,
                    device_id,
                    ..
                },
            ) = (&pending.startup_slot, &self.launch)
            {
                match builtin_install::startup_fallback(
                    identity_parent,
                    device_id,
                    self.builtin.id,
                    slot,
                    matches!(finished.result, Err(Error::Incompatible)),
                ) {
                    Ok(true) => {
                        // Initialization failed before any user tool call.
                        // Recover once after the rejected instance has confirmed cleanup.
                        self.stop_instance(&pending.instance);
                        receipts.update(
                            &pending.id,
                            "running",
                            "Recovering previous MCP installation.",
                            Some(&pending.instance),
                            false,
                        )?;
                        self.start_installation(
                            receipts,
                            &pending.id,
                            &pending.lease,
                            Some((pending.instance.clone(), slot.clone())),
                        )?;
                        return Ok(());
                    }
                    Ok(false) => (),
                    Err(_) => {
                        self.stop_instance(&pending.instance);
                        receipts.update(
                            &pending.id,
                            "unknown",
                            "MCP startup incompatible; local rollback state unavailable.",
                            Some(&pending.instance),
                            false,
                        )?;
                        return Ok(());
                    }
                }
            }
        }
        let (state, mut summary, no_effect) = if pending.tool == CALL {
            call_outcome(&finished.result)
        } else if finished.result.is_ok() {
            ("completed", "Upstream MCP returned a result.", false)
        } else if matches!(finished.result, Err(Error::SharedBrowserUnavailable)) {
            (
                "failed",
                Error::SharedBrowserUnavailable.safe_summary(),
                true,
            )
        } else {
            (
                "unknown",
                finished.result.as_ref().err().map_or(
                    "MCP startup or catalog outcome unavailable.",
                    Error::safe_summary,
                ),
                false,
            )
        };
        let payload = match finished.result {
            Ok(result) => Some(result),
            // Preserve the actual upstream error for the authorized caller,
            // distinct from native tool results and from a durable receipt.
            Err(Error::Rpc(error)) => Some(json!({"rpc_error": error})),
            Err(_) => None,
        };
        let retained = payload.is_some_and(|result| {
            if results.insert(&pending.id, result) {
                true
            } else {
                summary = "Upstream MCP responded; result exceeds retention limit.";
                false
            }
        });
        if let Err(error) = receipts.update(
            &pending.id,
            state,
            summary,
            Some(&pending.instance),
            no_effect,
        ) {
            results.remove(&pending.id);
            self.stop_instance(&pending.instance);
            return Err(error.after_effect());
        }
        // A completed receipt is effect evidence, not a promise of retained
        // content. Read returns result_unavailable for missing/evicted content.
        if !retained {
            results.remove(&pending.id);
        }
        self.active = finished.active.filter(|a| {
            enabled && !pending.cancelled && a.lease.is_active() && self.running(&a.instance)
        });
        self.idle_since = Instant::now();
        if self.active.is_none() {
            if pending.tool == CALL && enabled && !pending.cancelled && pending.lease.is_active() {
                self.stop_browser_instance(&pending.instance);
            } else {
                self.stop_instance(&pending.instance);
            }
        }
        Ok(())
    }

    pub(crate) fn settle_shutdown(
        &mut self,
        receipts: &mut ReceiptStore,
        results: &mut Results,
    ) -> Result<(), ReceiptError> {
        self.cancel();
        let limit = Instant::now() + Duration::from_secs(2);
        while (self.pending.is_some() || self.preparing.is_some()) && Instant::now() < limit {
            self.reconcile(receipts, results)?;
            if self.pending.is_some() || self.preparing.is_some() {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        if let Some(preparing) = self.preparing.take() {
            receipts.update(
                &preparing.id,
                "unknown",
                "MCP installation unresolved after shutdown.",
                None,
                false,
            )?;
        }
        if let Some(pending) = self.pending.take() {
            receipts.update(
                &pending.id,
                "unknown",
                "MCP result unresolved after shutdown.",
                Some(&pending.instance),
                false,
            )?;
        }
        self.cancel();
        Ok(())
    }

    fn admission(
        receipts: &mut ReceiptStore,
        id: &str,
        tool: &str,
        intent: &Value,
        pending: bool,
    ) -> Result<Option<Value>, ReceiptError> {
        match receipts.admit(id, tool, intent)? {
            Admission::New(_) => Ok(None),
            Admission::Conflict(r) => Ok(Some(operation_result(id, "conflict", Some(&r)))),
            Admission::Full => Ok(Some(operation_result(id, "unavailable", None))),
            Admission::Same(mut r) => {
                if matches!(r.state.as_str(), "admitted" | "running") && !pending {
                    r = receipts.update(
                        id,
                        "unknown",
                        "Effect cannot be established.",
                        None,
                        false,
                    )?;
                }
                Ok(Some(operation_result(id, &r.state, Some(&r))))
            }
        }
    }

    fn start_installation(
        &mut self,
        receipts: &mut ReceiptStore,
        id: &str,
        lease: &ExecutionLease,
        rollback_from: Option<(String, String)>,
    ) -> Result<Value, ReceiptError> {
        let BuiltinMcpLaunch::Installed {
            identity_parent,
            device_id,
            ..
        } = &self.launch
        else {
            unreachable!("only installed MCPs have installation tasks");
        };
        let parent = identity_parent.clone();
        let device_id = device_id.clone();
        let builtin_id = self.builtin.id;
        let selection = self.selection.clone();
        let generation = self.consent_generation.clone();
        let builtin = self.builtin;
        let sessions = Arc::clone(&self.sessions);
        let owned_lease = lease.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        let task_cancel = Arc::clone(&cancel);
        let rollback = rollback_from.is_some();
        let (tx, rx) = mpsc::sync_channel(1);
        if std::thread::Builder::new()
            .name("rca-mcp-prepare".into())
            .spawn(move || {
                let result = (|| {
                    // Shared target preflight may perform bounded local OS
                    // queries. Keep it in the existing asynchronous
                    // preparation task rather than blocking the executor.
                    let selection = match selection {
                        Some(selection) => selection,
                        None if builtin.is_shared_browser() => {
                            LaunchSelection::resolve(builtin_id)?
                        }
                        None => return Err(InstallError::State),
                    };
                    let ready = builtin_install::prepare_selected(
                        &parent,
                        &device_id,
                        builtin_id,
                        &selection,
                        rollback_from
                            .as_ref()
                            .map(|(instance, slot)| (instance.as_str(), slot.as_str())),
                        &sessions,
                        || {
                            owned_lease.is_active()
                                && !task_cancel.load(Ordering::Acquire)
                                && generation.is_some()
                                && generation
                                    == builtin_install::consent_generation(
                                        &parent, &device_id, builtin,
                                    )
                        },
                    )?;
                    Ok((ready, selection))
                })();
                let _ = tx.send(result);
            })
            .is_err()
        {
            let r = receipts.update(
                id,
                "failed",
                "MCP installation task unavailable.",
                self.owned_instance.as_deref(),
                !rollback,
            )?;
            return Ok(operation_result(id, "failed", Some(&r)));
        }
        self.preparing = Some(Preparation {
            id: id.into(),
            rollback,
            lease: lease.clone(),
            cancel,
            rx,
        });
        let r = receipts.get(id)?.expect("running receipt");
        Ok(operation_result(id, "running", Some(&r)))
    }
    fn start_prepared(
        &mut self,
        receipts: &mut ReceiptStore,
        id: &str,
        lease: &ExecutionLease,
        command: &str,
        installation: Option<(String, String, Option<String>)>,
    ) -> Result<Value, ReceiptError> {
        if !lease.is_active() {
            let r = receipts.update(
                id,
                "failed",
                "Lease revoked before MCP instance launch.",
                None,
                false,
            )?;
            return Ok(operation_result(id, "failed", Some(&r)));
        }
        #[cfg(windows)]
        let shared = self
            .selection
            .as_ref()
            .and_then(LaunchSelection::shared_browser)
            .cloned();
        #[cfg(windows)]
        if self.builtin.is_shared_browser() && shared.is_none() {
            let r = receipts.update(
                id,
                "failed",
                Error::SharedBrowserUnavailable.safe_summary(),
                None,
                true,
            )?;
            return Ok(operation_result(id, "failed", Some(&r)));
        }
        let deadline = Instant::now() + START_LIMIT;
        #[cfg(target_os = "linux")]
        let launched = if self.session_browser {
            self.sessions.start_session_browser(command, deadline)
        } else {
            self.sessions.start_protocol(command, deadline)
        };
        #[cfg(not(target_os = "linux"))]
        let launched = self.sessions.start_protocol(command, deadline);
        let (started, io) = match launched {
            Ok(value) => value,
            Err(error) => {
                // The registry alone knows whether launch reached an OS
                // effect. Keep its identity for cleanup reconciliation.
                let instance = error.session_id;
                let (state, summary, no_effect) = if instance.is_some() {
                    (
                        "unknown",
                        "MCP launch outcome uncertain; reconcile owned session.",
                        false,
                    )
                } else {
                    let summary = match error.source.kind() {
                        std::io::ErrorKind::WouldBlock => {
                            "MCP launch rejected: session capacity exhausted."
                        }
                        std::io::ErrorKind::PermissionDenied => {
                            "MCP launch rejected: session admission closed."
                        }
                        std::io::ErrorKind::InvalidInput => {
                            "MCP launch rejected: invalid local command."
                        }
                        std::io::ErrorKind::Interrupted => {
                            "MCP launch rejected before process creation."
                        }
                        _ => "MCP launch failed before process creation.",
                    };
                    ("failed", summary, true)
                };
                self.owned_instance = instance;
                let r = receipts
                    .update(
                        id,
                        state,
                        summary,
                        self.owned_instance.as_deref(),
                        no_effect,
                    )
                    .map_err(|error| {
                        if no_effect {
                            error
                        } else {
                            error.after_effect()
                        }
                    })?;
                return Ok(operation_result(id, state, Some(&r)));
            }
        };
        let instance = started.session_id;
        self.owned_instance = Some(instance.clone());
        let r = match receipts.update(
            id,
            "running",
            "Built-in MCP instance recorded.",
            Some(&instance),
            false,
        ) {
            Ok(r) => r,
            Err(error) => {
                self.stop_instance(&instance);
                return Err(error.after_effect());
            }
        };
        let (tx, rx) = mpsc::sync_channel(1);
        let owned_instance = instance.clone();
        let builtin = self.builtin;
        let owned_lease = lease.clone();
        let startup_slot = installation.as_ref().map(|(slot, _, _)| slot.clone());
        let diagnostics = io.diagnostics();
        let active_diagnostics = diagnostics.clone();
        let owned_sessions = Arc::clone(&self.sessions);
        let spawned = std::thread::Builder::new()
            .name("rca-builtin-mcp-start".into())
            .spawn(move || {
                let finished = (|| {
                    let deadline = io.deadline;
                    if !owned_lease.is_active() {
                        return Err(Error::Unusable);
                    }
                    let client = Client::connect(builtin, BufReader::new(io.reader), io.writer)?;
                    let mut active = Active {
                        instance: owned_instance,
                        lease: owned_lease,
                        deadline,
                        diagnostics: active_diagnostics,
                        client,
                        installation: installation
                            .map(|(_, version, fallback)| (version, fallback)),
                        #[cfg(windows)]
                        shared,
                    };
                    let result = active.initial_catalog(builtin, &owned_sessions)?;
                    Ok(Finished {
                        active: Some(active),
                        result: Ok(result),
                    })
                })()
                .unwrap_or_else(|error| Finished {
                    active: None,
                    result: Err(error),
                });
                let _ = tx.send(finished);
            });
        if spawned.is_err() {
            self.stop_instance(&instance);
            let r = receipts.update(
                id,
                "unknown",
                "MCP startup task unavailable.",
                Some(&instance),
                false,
            )?;
            return Ok(operation_result(id, "unknown", Some(&r)));
        }
        self.pending = Some(Pending {
            id: id.into(),
            tool: START,
            instance,
            lease: lease.clone(),
            server: None,
            startup_slot,
            cancelled: false,
            diagnostics,
            rx,
        });
        Ok(operation_result(id, "running", Some(&r)))
    }

    pub(crate) fn execute(
        &mut self,
        receipts: &mut ReceiptStore,
        id: &str,
        tool: &str,
        args: &Value,
        lease: &ExecutionLease,
        reply_deadline: Instant,
    ) -> Result<Value, ReceiptError> {
        if !lease.is_active() || Instant::now() >= reply_deadline || !receipts.available() {
            return Ok(operation_result(id, "unavailable", None));
        }
        let old = receipts.get(id)?;
        let same_pending = self.pending.as_ref().is_some_and(|p| p.id == id)
            || self.preparing.as_ref().is_some_and(|p| p.id == id);
        if tool == START {
            // Explicit legacy modes are admitted only for historical receipt recovery.
            if old.is_none() && args.get("mode").is_some() {
                return Ok(
                    json!({"operation_id":id,"status":"unsupported_mode","not_dispatched":true}),
                );
            }
            // Preserve the original raw arguments for receipt matching. A
            // replay of a historical operation recovers its receipt only.
            if old.is_none()
                && (self.pending.is_some()
                    || self.preparing.is_some()
                    || (self.active.is_none() && self.owned_instance.is_some()))
            {
                return Ok(operation_result(id, "unavailable", None));
            }
            if let Some(result) = Self::admission(receipts, id, START, args, same_pending)? {
                return Ok(result);
            }
            receipts.update(id, "running", "Starting built-in MCP.", None, false)?;
            if !lease.is_active() {
                let r =
                    receipts.update(id, "failed", "Lease revoked before launch.", None, true)?;
                return Ok(operation_result(id, "failed", Some(&r)));
            }
            if let Some(mut active) = self.active.take() {
                let instance = active.instance.clone();
                let r = receipts.update(
                    id,
                    "running",
                    "Refreshing current MCP catalog.",
                    Some(&instance),
                    false,
                )?;
                let owned_lease = lease.clone();
                let builtin = self.builtin;
                let diagnostics = active.diagnostics.clone();
                let (tx, rx) = mpsc::sync_channel(1);
                let spawned = std::thread::Builder::new()
                    .name("rca-builtin-mcp-list".into())
                    .spawn(move || {
                        let result = (|| {
                            if !owned_lease.is_active()
                                || active.deadline.set(Instant::now() + START_LIMIT).is_err()
                            {
                                return Err(Error::Unusable);
                            }
                            active.catalog(builtin)
                        })();
                        let keep = result.is_ok();
                        let _ = tx.send(Finished {
                            active: keep.then_some(active),
                            result,
                        });
                    });
                if spawned.is_err() {
                    self.stop_instance(&instance);
                    let r = receipts.update(
                        id,
                        "failed",
                        "MCP catalog task unavailable.",
                        Some(&instance),
                        true,
                    )?;
                    return Ok(operation_result(id, "failed", Some(&r)));
                }
                self.pending = Some(Pending {
                    id: id.into(),
                    tool: START,
                    instance,
                    lease: lease.clone(),
                    server: None,
                    startup_slot: None,
                    cancelled: false,
                    diagnostics,
                    rx,
                });
                return Ok(operation_result(id, "running", Some(&r)));
            }
            self.consent_generation = match &self.launch {
                BuiltinMcpLaunch::Fixture { .. } => Some("fixture".into()),
                BuiltinMcpLaunch::Installed {
                    identity_parent,
                    device_id,
                    ..
                } => {
                    match builtin_install::admit_generation(
                        identity_parent,
                        device_id,
                        self.builtin,
                    ) {
                        Ok(generation) => Some(generation),
                        Err(error) => {
                            let r =
                                receipts.update(id, "failed", &error.to_string(), None, true)?;
                            return Ok(operation_result(id, "failed", Some(&r)));
                        }
                    }
                }
            };
            match &self.launch {
                BuiltinMcpLaunch::Fixture { command, .. } => {
                    let command = command.clone();
                    return self.start_prepared(receipts, id, lease, &command, None);
                }
                BuiltinMcpLaunch::Installed {
                    identity_parent, ..
                } => {
                    if self.builtin.is_shared_browser() {
                        self.selection = None;
                        return self.start_installation(receipts, id, lease, None);
                    }
                    let selected = if self.session_browser {
                        LaunchSelection::for_session(self.builtin.id, identity_parent)
                    } else {
                        LaunchSelection::resolve(self.builtin.id)
                    };
                    self.selection = match selected {
                        Ok(selection) => Some(selection),
                        Err(error) => {
                            let r =
                                receipts.update(id, "failed", &error.to_string(), None, true)?;
                            return Ok(operation_result(id, "failed", Some(&r)));
                        }
                    };
                    return self.start_installation(receipts, id, lease, None);
                }
            }
        }
        let instance = args["instance_id"].as_str().expect("validated instance");
        let name = args["name"].as_str().expect("validated tool");
        let server = self
            .active
            .as_ref()
            .filter(|a| a.instance == instance)
            .map(|a| a.client.server_info().clone())
            .or_else(|| {
                self.pending
                    .as_ref()
                    .filter(|p| p.instance == instance)
                    .and_then(|p| p.server.clone())
            });
        let Some(server) = server else {
            // An old instance is never silently rebound to a fresh process.
            // Its original receipt remains available via get_operation_status.
            return Ok(operation_result(id, "unavailable", old.as_ref()));
        };
        let intent = call_intent(self.builtin.id, instance, &server, name, &args["arguments"]);
        if old.is_none() && self.pending.is_some() {
            return Ok(operation_result(id, "unavailable", None));
        }
        if let Some(result) = Self::admission(receipts, id, CALL, &intent, same_pending)? {
            return Ok(result);
        }
        let Some(mut active) = self.active.take() else {
            let r = receipts.update(
                id,
                "failed",
                "MCP instance unavailable before dispatch.",
                None,
                true,
            )?;
            return Ok(operation_result(id, "failed", Some(&r)));
        };
        let r = receipts.update(
            id,
            "running",
            "MCP call in progress.",
            Some(instance),
            false,
        )?;
        let diagnostics = active.diagnostics.clone();
        let name = name.to_owned();
        let args = args["arguments"].clone();
        let owned_lease = lease.clone();
        let (tx, rx) = mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("rca-builtin-mcp-call".into())
            .spawn(move || {
                let (result, keep) = if !owned_lease.is_active()
                    || active.deadline.set(Instant::now() + CALL_LIMIT).is_err()
                {
                    (Err(Error::Unusable), false)
                } else if !active.shared_current() {
                    (Err(Error::SharedBrowserUnavailable), false)
                } else {
                    let result = active.client.call_tool(&name, args);
                    settle_shared_call(result, active.shared_current())
                };
                let _ = tx.send(Finished {
                    active: keep.then_some(active),
                    result,
                });
            });
        if spawned.is_err() {
            self.stop_instance(instance);
            let r = receipts.update(
                id,
                "failed",
                "MCP call task unavailable before dispatch.",
                Some(instance),
                true,
            )?;
            return Ok(operation_result(id, "failed", Some(&r)));
        }
        self.pending = Some(Pending {
            id: id.into(),
            tool: CALL,
            instance: instance.into(),
            lease: lease.clone(),
            server: Some(server),
            startup_slot: None,
            cancelled: false,
            diagnostics,
            rx,
        });
        Ok(operation_result(id, "running", Some(&r)))
    }
}

impl Drop for McpInstance {
    fn drop(&mut self) {
        self.cancel();
    }
}

/// All curated entries share the same receipt owner and global result budget.
/// Per-server state exists only to preserve the selected instance and its lease.
pub(crate) struct NativeMcp {
    instances: Vec<McpInstance>,
    results: Results,
}
impl NativeMcp {
    pub(crate) fn new(
        sessions: Arc<ManagedSessions>,
        launches: Vec<BuiltinMcpLaunch>,
        session_browser: bool,
    ) -> Option<Self> {
        let mut ids = std::collections::HashSet::new();
        if launches.iter().any(|launch| {
            !crate::receipts::valid_id(launch.builtin().id)
                || launch.builtin().server_name.is_empty()
                || !ids.insert(launch.builtin().id)
        }) {
            return None;
        }
        Some(Self {
            instances: launches
                .into_iter()
                .map(|launch| McpInstance::new(Arc::clone(&sessions), launch, session_browser))
                .collect(),
            results: Results::default(),
        })
    }
    pub(crate) fn is_quiescent(&self) -> bool {
        self.instances.iter().all(McpInstance::is_quiescent)
    }
    #[cfg(any(windows, all(test, target_os = "linux")))]
    pub(crate) fn idle_owned_processes(&self) -> Option<Vec<&str>> {
        self.instances
            .iter()
            .filter(|instance| !instance.is_quiescent())
            .map(McpInstance::idle_owned_process)
            .collect()
    }

    #[cfg(any(windows, all(test, target_os = "linux")))]
    pub(crate) fn drain_idle_owned(&mut self) {
        if self.idle_owned_processes().is_some() {
            for instance in &mut self.instances {
                if instance.idle_owned_process().is_some() {
                    instance.stop_idle_instance();
                }
            }
        }
    }

    /// Only established, otherwise idle browser processes may be excluded
    /// from the Session activity check. Preparation, closure and unknown
    /// ownership are never idle.
    #[cfg(target_os = "linux")]
    pub(crate) fn idle_browser_processes(&self) -> Option<Vec<&str>> {
        let mut live = self.instances.iter().filter(|i| !i.is_quiescent());
        let browser = live.next()?;
        if live.next().is_some() || !browser.session_browser {
            return None;
        }
        browser
            .browser
            .drainable(
                &browser.sessions,
                McpInstance::host_activity(
                    browser.preparing.is_some(),
                    browser.pending.is_some(),
                    browser.active.as_ref(),
                    browser.owned_instance.is_some(),
                ),
            )
            .map(|id| vec![id])
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn drainable_browser(&self) -> Option<&str> {
        let mut instances = self.instances.iter().filter(|i| !i.is_quiescent());
        let browser = instances.next()?.drainable_browser()?;
        instances.next().is_none().then_some(browser)
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn drain_browser(&mut self) {
        if self.drainable_browser().is_some() {
            for instance in &mut self.instances {
                if instance.drainable_browser().is_some() {
                    instance.stop_idle_instance();
                }
            }
        }
    }

    pub(crate) fn cancel(&mut self) {
        for instance in &mut self.instances {
            instance.cancel();
        }
    }
    pub(crate) fn reconcile(&mut self, receipts: &mut ReceiptStore) -> Result<(), ReceiptError> {
        self.results.expire();
        for instance in &mut self.instances {
            instance.reconcile(receipts, &mut self.results)?;
        }
        Ok(())
    }
    pub(crate) fn settle_shutdown(
        &mut self,
        receipts: &mut ReceiptStore,
    ) -> Result<(), ReceiptError> {
        self.cancel();
        for instance in &mut self.instances {
            instance.settle_shutdown(receipts, &mut self.results)?;
        }
        Ok(())
    }
    pub(crate) fn execute(
        &mut self,
        receipts: &mut ReceiptStore,
        id: &str,
        tool: &str,
        args: &Value,
        lease: &ExecutionLease,
        reply_deadline: Instant,
    ) -> Result<Value, ReceiptError> {
        self.reconcile(receipts)?;
        let Some(instance) = self
            .instances
            .iter_mut()
            .find(|i| args["mcp_id"] == i.builtin.id)
        else {
            return Ok(operation_result(id, "unavailable", None));
        };
        instance.execute(receipts, id, tool, args, lease, reply_deadline)
    }
    pub(crate) fn result(
        &mut self,
        receipts: &ReceiptStore,
        args: &Value,
    ) -> Result<Value, ReceiptError> {
        let id = args["operation_id"]
            .as_str()
            .expect("validated operation ID");
        let offset = args["offset"].as_f64().map(|v| v as usize);
        let receipt = receipts.get(id)?;
        Ok(self.results.read(id, offset, receipt.as_ref()))
    }
}

#[cfg(test)]
mod failure_diagnostic_tests {
    use super::*;

    // Use the actual MCP client with distinct on-wire evidence: a completed
    // catalog ping (with or without a list_changed notice), a rejected ping,
    // and an actual tools/call. Model exactly the subsequent connection loss.
    #[test]
    fn shared_disconnect_preserves_pre_dispatch_evidence_and_retires_connection() {
        use crate::builtin_mcp::CHROME_DEVTOOLS;
        use std::io::Cursor;

        for case in ["catalog_changed", "catalog_check_failed", "dispatched"] {
            let mut frames = vec![
                json!({"jsonrpc":"2.0","id":1,"result":{
                    "protocolVersion":"2025-11-25",
                    "capabilities":{"tools":{"listChanged":true}},
                    "serverInfo":{"name":"chrome_devtools","version":"fixture"}}}),
                json!({"jsonrpc":"2.0","id":2,"result":{"tools":[
                    {"name":"click","inputSchema":{"type":"object"}}]}}),
            ];
            match case {
                "catalog_changed" => {
                    frames
                        .push(json!({"jsonrpc":"2.0","method":"notifications/tools/list_changed"}));
                    frames.push(json!({"jsonrpc":"2.0","id":3,"result":{}}));
                }
                "catalog_check_failed" => frames.push(
                    json!({"jsonrpc":"2.0","id":3,"error":{"code":-32603,"message":"unavailable"}}),
                ),
                _ => {
                    frames.push(json!({"jsonrpc":"2.0","id":3,"result":{}}));
                    frames.push(json!({"jsonrpc":"2.0","id":4,"result":{"content":[]}}));
                }
            }
            let wire = frames
                .iter()
                .map(Value::to_string)
                .collect::<Vec<_>>()
                .join("\n")
                + "\n";
            let mut sent = Vec::new();
            let result = {
                let mut client =
                    Client::connect(CHROME_DEVTOOLS, Cursor::new(wire.into_bytes()), &mut sent)
                        .unwrap();
                client.list_tools().unwrap();
                client.call_tool("click", json!({}))
            };
            assert_eq!(
                String::from_utf8(sent)
                    .unwrap()
                    .lines()
                    .filter(
                        |line| serde_json::from_str::<Value>(line).unwrap()["method"]
                            == "tools/call"
                    )
                    .count(),
                usize::from(case == "dispatched"),
                "{case}: actual wire dispatch count"
            );
            let (result, keep) = settle_shared_call(result, false);
            assert!(!keep, "{case}: disconnected instance must not be reused");
            let (state, _, no_effect) = call_outcome(&result);
            if case == "dispatched" {
                assert!(matches!(result, Err(Error::SharedBrowserChanged)));
                assert_eq!((state, no_effect), ("unknown", false));
            } else {
                assert_eq!((state, no_effect), ("failed", true), "{case}");
                if case == "catalog_changed" {
                    assert!(matches!(result, Err(Error::CatalogChanged)));
                } else {
                    assert!(matches!(result, Err(Error::CatalogCheck(_))));
                }
            }
        }
    }

    #[test]
    fn upstream_tool_failure_has_safe_private_diagnostic() {
        let result = Ok(json!({
            "isError": true,
            "content": [{"type":"text","text":"private upstream detail"}]
        }));
        assert_eq!(
            failure_diagnostic_summary(CALL, &result),
            Some("Upstream MCP returned a tool error.")
        );
        assert_eq!(call_outcome(&result).0, "failed");
        assert_eq!(failure_diagnostic_summary(START, &result), None);
    }

    #[test]
    fn successful_calls_and_local_rejections_do_not_replace_diagnostic() {
        assert_eq!(
            failure_diagnostic_summary(CALL, &Ok(json!({"content": []}))),
            None
        );
        for error in [
            Error::UnknownTool,
            Error::InvalidArguments,
            Error::CatalogChanged,
        ] {
            assert_eq!(failure_diagnostic_summary(CALL, &Err(error)), None);
        }
    }

    #[test]
    fn protocol_failures_keep_existing_safe_diagnostic() {
        assert_eq!(
            failure_diagnostic_summary(START, &Err(Error::Protocol)),
            Some("MCP protocol response invalid or incompatible.")
        );
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::builtin_mcp::CHROME_DEVTOOLS;
    use crate::native_process::NativeProcessEngine;
    use std::path::Path;

    #[test]
    #[ignore = "requires disposable Linux runner, official MCP, Chrome and supervisor"]
    fn real_session_browser_timeout_closes_and_recovers_without_replay() {
        use std::io::{Read, Write};
        use std::sync::atomic::AtomicUsize;
        let temp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(temp.path()).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let helper = std::env::var("RCA_NATIVE_SUPERVISOR_BIN").unwrap();
        let sessions = Arc::new(
            ManagedSessions::new(
                Path::new(&helper),
                Path::new("/bin/sh"),
                Duration::from_secs(120),
            )
            .unwrap(),
        );
        let device = "123e4567-e89b-42d3-a456-426614174000";
        builtin_install::enable(&root, device, CHROME_DEVTOOLS.id).unwrap();
        let mut mcp = NativeMcp::new(
            Arc::clone(&sessions),
            vec![BuiltinMcpLaunch::Installed {
                builtin: CHROME_DEVTOOLS,
                identity_parent: root.clone(),
                device_id: device.into(),
            }],
            true,
        )
        .unwrap();
        let mut receipts = ReceiptStore::open(&root.join("receipts")).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let lease = ExecutionLease::test_live(&stop);
        let deadline = || Instant::now() + Duration::from_secs(10);
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        let dispatched = Arc::new(AtomicUsize::new(0));
        let hits = Arc::clone(&dispatched);
        let done = Arc::new(AtomicBool::new(false));
        let server_done = Arc::clone(&done);
        let server = std::thread::spawn(move || {
            let end = Instant::now() + Duration::from_secs(90);
            while !server_done.load(Ordering::Acquire) && Instant::now() < end {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream
                            .set_read_timeout(Some(Duration::from_secs(1)))
                            .unwrap();
                        let mut request = [0; 4096];
                        if let Ok(n) = stream.read(&mut request) {
                            if request[..n].starts_with(b"GET /started ") {
                                hits.fetch_add(1, Ordering::Release);
                            }
                            let body = "<title>RCA-timeout-fixture</title>";
                            let _ = write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10))
                    }
                    Err(e) => panic!("fixture server: {e}"),
                }
            }
        });
        let wait = |mcp: &mut NativeMcp, receipts: &mut ReceiptStore, op: &str, expected: &str| {
            let end = Instant::now() + Duration::from_secs(60);
            loop {
                mcp.reconcile(receipts).unwrap();
                let r = receipts.get(op).unwrap().unwrap();
                if !matches!(r.state.as_str(), "running" | "admitted") {
                    assert_eq!(r.state, expected, "{r:?}");
                    break;
                }
                assert!(Instant::now() < end, "{op}");
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        let start = json!({"mcp_id": CHROME_DEVTOOLS.id});
        let invoke = |mcp: &mut NativeMcp,
                      receipts: &mut ReceiptStore,
                      op: &str,
                      instance: &str,
                      name: &str,
                      arguments: Value| {
            let args = json!({"mcp_id":CHROME_DEVTOOLS.id,"instance_id":instance,"name":name,"arguments":arguments});
            assert_eq!(
                mcp.execute(receipts, op, CALL, &args, &lease, deadline())
                    .unwrap()["status"],
                "running"
            );
            wait(mcp, receipts, op, "completed");
            let result = mcp.result(receipts, &json!({"operation_id":op})).unwrap();
            assert_eq!(result["status"], "available");
            assert_ne!(result["result"]["isError"], true, "{result}");
            result["result"].clone()
        };
        let page_id = |result: Value| -> u64 {
            result["structuredContent"]["pages"]
                .as_array()
                .and_then(|pages| {
                    pages.iter().find(|p| {
                        p["url"]
                            .as_str()
                            .is_some_and(|u| u.contains(&address.to_string()))
                    })
                })
                .and_then(|p| p["id"].as_u64())
                .or_else(|| {
                    result["content"]
                        .as_array()?
                        .iter()
                        .filter_map(|x| x["text"].as_str())
                        .flat_map(str::lines)
                        .find_map(|line| {
                            let (id, desc) = line.split_once(": ")?;
                            (desc.contains(&address.to_string()) && desc.contains("[selected]"))
                                .then(|| id.parse::<u64>().ok())
                                .flatten()
                        })
                })
                .expect("fixture page id")
        };
        let quiesce = |mcp: &mut NativeMcp, receipts: &mut ReceiptStore| {
            let end = deadline();
            while !mcp.is_quiescent() {
                mcp.reconcile(receipts).unwrap();
                assert!(Instant::now() < end, "browser cleanup");
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        assert_eq!(
            mcp.execute(&mut receipts, "start", START, &start, &lease, deadline())
                .unwrap()["status"],
            "running"
        );
        wait(&mut mcp, &mut receipts, "start", "completed");
        let active = mcp.instances[0].active.as_ref().unwrap();
        let old = active.instance.clone();
        let call_deadline = active.deadline.clone();
        let page = page_id(invoke(
            &mut mcp,
            &mut receipts,
            "page",
            &old,
            "new_page",
            json!({"url":format!("http://{address}/")}),
        ));
        invoke(
            &mut mcp,
            &mut receipts,
            "seed",
            &old,
            "evaluate_script",
            json!({"pageId":page,"function":"() => {document.cookie='rca_fixture=persist; Max-Age=3600; Path=/';localStorage.setItem('rca_fixture','persist');localStorage.setItem('rca_calls','0');return 'seeded'}"}),
        );
        let args = json!({"mcp_id":CHROME_DEVTOOLS.id,"instance_id":old,"name":"evaluate_script","arguments":{"pageId":page,"function":"async () => {localStorage.setItem('rca_calls',String(Number(localStorage.getItem('rca_calls'))+1));await fetch('/started');await new Promise(r=>setTimeout(r,30000));return 'late'}"}});
        assert_eq!(
            mcp.execute(&mut receipts, "timeout", CALL, &args, &lease, deadline())
                .unwrap()["status"],
            "running"
        );
        let end = deadline();
        while dispatched.load(Ordering::Acquire) == 0 {
            assert!(Instant::now() < end, "real tool dispatch");
            std::thread::sleep(Duration::from_millis(10));
        }
        // Shorten this already-dispatched exchange only; production CALL_LIMIT is unchanged.
        call_deadline
            .set(Instant::now() + Duration::from_millis(100))
            .unwrap();
        wait(&mut mcp, &mut receipts, "timeout", "unknown");
        assert_eq!(
            mcp.result(&receipts, &json!({"operation_id":"timeout"}))
                .unwrap()["status"],
            "result_unavailable"
        );
        quiesce(&mut mcp, &mut receipts);
        let snapshot = sessions.get(&old).unwrap();
        assert_eq!(snapshot.cleanup, Some(CleanupState::Confirmed));
        let profile = root.join("browser-data/browser-profile");
        assert!(
            crate::session_browser::marker(&profile).is_file(),
            "timeout must retain verified normal close evidence"
        );
        assert!(std::fs::symlink_metadata(profile.join("SingletonLock"))
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound));
        let replay = mcp
            .execute(&mut receipts, "timeout", CALL, &args, &lease, deadline())
            .unwrap();
        assert_eq!(replay["status"], "unavailable");
        assert_eq!(replay["receipt"]["state"], "unknown");
        assert_eq!(
            mcp.execute(&mut receipts, "resume", START, &start, &lease, deadline())
                .unwrap()["status"],
            "running"
        );
        wait(&mut mcp, &mut receipts, "resume", "completed");
        let new = mcp.instances[0].active.as_ref().unwrap().instance.clone();
        assert_ne!(old, new);
        let page = page_id(invoke(
            &mut mcp,
            &mut receipts,
            "resumed-page",
            &new,
            "new_page",
            json!({"url":format!("http://{address}/")}),
        ));
        let mut rebound = args.clone();
        rebound["instance_id"] = json!(new);
        rebound["arguments"]["pageId"] = json!(page);
        let replay = mcp
            .execute(&mut receipts, "timeout", CALL, &rebound, &lease, deadline())
            .unwrap();
        assert_eq!(replay["status"], "conflict");
        assert_eq!(receipts.get("timeout").unwrap().unwrap().state, "unknown");
        let result = invoke(
            &mut mcp,
            &mut receipts,
            "readback",
            &new,
            "evaluate_script",
            json!({"pageId":page,"function":"() => [document.cookie,localStorage.getItem('rca_fixture'),localStorage.getItem('rca_calls')].join('|')"}),
        );
        assert!(
            result.to_string().contains("rca_fixture=persist|persist|1"),
            "{result}"
        );
        assert_eq!(dispatched.load(Ordering::Acquire), 1);
        mcp.instances[0].idle_since = Instant::now() - IDLE_LIMIT;
        quiesce(&mut mcp, &mut receipts);
        assert!(crate::session_browser::marker(&profile).is_file());
        assert!(sessions.list().iter().all(
            |s| s.state != SessionState::Running && s.cleanup == Some(CleanupState::Confirmed)
        ));
        done.store(true, Ordering::Release);
        server.join().unwrap();
        println!("Real MCP timeout: Unknown without replay, verified close, new instance, persistent Cookie/LocalStorage and confirmed cleanup");
    }

    #[test]
    #[ignore = "requires disposable Linux runner and native supervisor"]
    fn idle_instance_releases_upgrade_gate_and_restarts_without_replay() {
        idle_instance_upgrade_gate(false);
    }

    #[test]
    #[ignore = "requires disposable Linux runner and native supervisor"]
    fn manual_upgrade_drains_idle_instance_without_waiting_for_ttl() {
        idle_instance_upgrade_gate(true);
    }

    fn idle_instance_upgrade_gate(manual: bool) {
        let root = tempfile::tempdir().unwrap();
        let script = root.path().join("peer.py");
        std::fs::write(&script, r#"
import json, sys, time
for line in sys.stdin:
    req = json.loads(line)
    if 'id' not in req: continue
    if req['method'] == 'initialize':
        result = {'protocolVersion':req['params']['protocolVersion'],'capabilities':{'tools':{}},'serverInfo':{'name':'chrome_devtools','version':'1'}}
    elif req['method'] == 'tools/list':
        result = {'tools':[{'name':'slow','inputSchema':{'type':'object'}}]}
    elif req['method'] == 'tools/call':
        time.sleep(0.4)
        result = {'content':[{'type':'text','text':'done'}]}
    else: raise RuntimeError(req)
    print(json.dumps({'jsonrpc':'2.0','id':req['id'],'result':result}),flush=True)
"#).unwrap();
        let helper = std::env::var("RCA_NATIVE_SUPERVISOR_BIN").unwrap();
        let sessions = Arc::new(
            ManagedSessions::new(
                Path::new(&helper),
                Path::new("/bin/sh"),
                Duration::from_secs(10),
            )
            .unwrap(),
        );
        let process = NativeProcessEngine::new(Arc::clone(&sessions));
        let mut launches = vec![BuiltinMcpLaunch::Fixture {
            builtin: CHROME_DEVTOOLS,
            command: format!("exec python3 -u '{}'", script.display()),
        }];
        const OTHER: crate::builtin_mcp::BuiltinMcp = crate::builtin_mcp::BuiltinMcp {
            id: "fixture_second",
            server_name: CHROME_DEVTOOLS.server_name,
            npm_package: "fixture-only",
        };
        if manual {
            launches.push(BuiltinMcpLaunch::Fixture {
                builtin: OTHER,
                command: format!("exec python3 -u '{}'", script.display()),
            });
        }
        let mut mcp = NativeMcp::new(Arc::clone(&sessions), launches, false).unwrap();
        let mut receipts = ReceiptStore::open(&root.path().join("receipts")).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let lease = ExecutionLease::test_live(&stop);
        let start = json!({"mcp_id":CHROME_DEVTOOLS.id});
        let deadline = || Instant::now() + Duration::from_secs(5);
        let wait = |mcp: &mut NativeMcp, receipts: &mut ReceiptStore, id: &str| {
            let end = deadline();
            loop {
                mcp.reconcile(receipts).unwrap();
                let r = receipts.get(id).unwrap().unwrap();
                if !matches!(r.state.as_str(), "running" | "admitted") {
                    assert_eq!(r.state, "completed", "{r:?}");
                    return;
                }
                assert!(Instant::now() < end, "{id}");
                std::thread::sleep(Duration::from_millis(10));
            }
        };
        assert_eq!(
            mcp.execute(&mut receipts, "start", START, &start, &lease, deadline())
                .unwrap()["status"],
            "running"
        );
        wait(&mut mcp, &mut receipts, "start");
        let id = mcp.instances[0].active.as_ref().unwrap().instance.clone();
        let other_id = if manual {
            assert_eq!(
                mcp.execute(
                    &mut receipts,
                    "second",
                    START,
                    &json!({"mcp_id":OTHER.id}),
                    &lease,
                    deadline()
                )
                .unwrap()["status"],
                "running"
            );
            wait(&mut mcp, &mut receipts, "second");
            Some(mcp.instances[1].active.as_ref().unwrap().instance.clone())
        } else {
            None
        };
        assert!(!process.is_quiescent_for_upgrade());
        let args =
            json!({"mcp_id":CHROME_DEVTOOLS.id,"instance_id":id,"name":"slow","arguments":{}});
        assert_eq!(
            mcp.execute(&mut receipts, "call", CALL, &args, &lease, deadline())
                .unwrap()["status"],
            "running"
        );
        mcp.instances[0].idle_since = Instant::now() - IDLE_LIMIT;
        mcp.reconcile(&mut receipts).unwrap();
        assert!(mcp.instances[0].pending.is_some());
        assert!(mcp.instances[0].running(&id));
        if manual {
            assert!(mcp.idle_owned_processes().is_none());
            mcp.drain_idle_owned();
            assert!(mcp.instances[0].running(&id));
            assert!(mcp.instances[1].running(other_id.as_deref().unwrap()));
        }
        wait(&mut mcp, &mut receipts, "call");
        mcp.reconcile(&mut receipts).unwrap();
        assert!(mcp.instances[0].active.is_some());
        if manual {
            assert!(mcp.instances[0].idle_since.elapsed() < IDLE_LIMIT);
            let ids = mcp.idle_owned_processes().unwrap();
            assert_eq!(ids, vec![id.as_str(), other_id.as_deref().unwrap()]);
            assert!(process.is_quiescent_excluding(&ids));
            mcp.drain_idle_owned();
            assert!(
                !mcp.is_quiescent(),
                "owned cleanup must settle before readiness"
            );
            assert!(mcp.idle_owned_processes().is_none());
        } else {
            mcp.instances[0].idle_since = Instant::now() - IDLE_LIMIT;
        }
        let end = deadline();
        while !mcp.is_quiescent() || !process.is_quiescent_for_upgrade() {
            mcp.reconcile(&mut receipts).unwrap();
            assert!(Instant::now() < end);
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(receipts.get("call").unwrap().unwrap().state, "completed");
        assert_eq!(
            mcp.result(&receipts, &json!({"operation_id":"call","offset":0}))
                .unwrap()["status"],
            "available"
        );
        assert_eq!(
            mcp.execute(&mut receipts, "start", START, &start, &lease, deadline())
                .unwrap()["status"],
            "completed"
        );
        assert!(mcp.is_quiescent());
        assert_eq!(
            mcp.execute(&mut receipts, "restart", START, &start, &lease, deadline())
                .unwrap()["status"],
            "running"
        );
        wait(&mut mcp, &mut receipts, "restart");
        assert_ne!(mcp.instances[0].active.as_ref().unwrap().instance, id);
        mcp.cancel();
        let end = deadline();
        while !mcp.is_quiescent() || !process.is_quiescent_for_upgrade() {
            mcp.reconcile(&mut receipts).unwrap();
            assert!(Instant::now() < end);
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

// The only interactive acceptance path uses an explicitly disposable user
// data directory; never run against an installed Agent's identity or browser.
#[cfg(all(test, windows))]
mod shared_browser_acceptance {
    use super::*;
    use crate::builtin_mcp::{CHROME_DEVTOOLS_SHARED_CHROME, CHROME_DEVTOOLS_SHARED_EDGE};
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command};

    struct SyntheticBrowser(Child);
    impl Drop for SyntheticBrowser {
        fn drop(&mut self) {
            // Only the synthetic process launched by this test belongs here.
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[test]
    #[ignore = "interactive isolated Windows synthetic fixture; requires Owner native approval"]
    fn real_shared_browser_handoff_and_disconnect() {
        real_shared_browser_handoff(false);
    }

    #[test]
    #[ignore = "interactive isolated Windows synthetic fixture; requires native approval and withdrawal"]
    fn real_shared_browser_handoff_and_revoke() {
        real_shared_browser_handoff(true);
    }

    fn real_shared_browser_handoff(revoke: bool) {
        // Explicit test-only paths are provided by the isolated test launcher,
        // not a remote tool. Require a new dedicated root and standard layout
        // underneath it; no test reads the ordinary browser's directory.
        let root = PathBuf::from(
            std::env::var_os("RCA_SHARED_BROWSER_TEST_ROOT").expect("dedicated root"),
        );
        let root = std::fs::canonicalize(root).expect("existing disposable test root");
        assert!(root
            .file_name()
            .and_then(|v| v.to_str())
            .is_some_and(|n| n.starts_with("slimo-rca1492-candidate-")));
        assert_eq!(
            std::fs::read_dir(&root).unwrap().count(),
            0,
            "fresh fixture only"
        );
        crate::seal_new_windows_private_directory(&root).unwrap();
        let local = root.join("local");
        let (builtin, other_builtin, data_subdir, exe_name, inspect_page) =
            match std::env::var("RCA_SHARED_BROWSER_TEST_KIND").as_deref() {
                Ok("chrome") => (
                    CHROME_DEVTOOLS_SHARED_CHROME,
                    CHROME_DEVTOOLS_SHARED_EDGE,
                    "Google/Chrome/User Data",
                    "chrome.exe",
                    "chrome://inspect/#remote-debugging",
                ),
                Ok("edge") => (
                    CHROME_DEVTOOLS_SHARED_EDGE,
                    CHROME_DEVTOOLS_SHARED_CHROME,
                    "Microsoft/Edge/User Data",
                    "msedge.exe",
                    "edge://inspect/#remote-debugging",
                ),
                _ => panic!("select one synthetic standard browser: chrome or edge"),
            };
        let udd = local.join(data_subdir);
        std::fs::create_dir_all(&udd).unwrap();
        let executable = PathBuf::from(
            std::env::var_os("RCA_SHARED_BROWSER_TEST_EXECUTABLE")
                .expect("known installed selected browser executable"),
        );
        assert!(executable.is_absolute() && executable.is_file());
        assert_eq!(
            executable.file_name().and_then(|v| v.to_str()),
            Some(exe_name)
        );
        // Retain real Windows browser environment when starting the synthetic
        // browser; only this test's later resolver sees the fixture local dir.
        let page = root.join("handoff.html");
        std::fs::write(
            &page,
            r#"<!doctype html><meta charset="utf-8"><title>RCA 1492 candidate synthetic</title>
<body style="font:24px sans-serif;background:#dfedcf;padding:40px">
<h1>RCA #1492 隔离验收</h1><p>请点击下方按钮，然后新开一页 FIXTURE_INSPECT_PAGE，开启远程调试。</p>
<p>稍后原生连接弹窗出现时，仅允许本测试。不要关闭窗口。</p>
<button onclick="document.querySelector('#state').textContent='human-ready'">人工准备完成</button>
<p id="state">waiting-human</p></body>"#
                .replace("FIXTURE_INSPECT_PAGE", inspect_page),
        )
        .unwrap();
        let url = url::Url::from_file_path(&page).unwrap().to_string();
        let actual_local = std::env::var_os("LOCALAPPDATA").expect("current browser environment");
        std::env::set_var("LOCALAPPDATA", &local);
        let identity = root.join("identity");
        std::fs::create_dir(&identity).unwrap();
        crate::seal_new_windows_private_directory(&identity).unwrap();
        let device = "123e4567-e89b-42d3-a456-426614174000";
        let sessions = Arc::new(ManagedSessions::new(Duration::from_secs(480)).unwrap());
        let mut mcp = NativeMcp::new(
            Arc::clone(&sessions),
            builtin_install::installed_launches(&identity, device),
            false,
        )
        .unwrap();
        let mut receipts = ReceiptStore::open(&identity.join("receipts")).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let lease = ExecutionLease::test_live(&stop);
        let deadline = || Instant::now() + Duration::from_secs(15);
        let wait = |mcp: &mut NativeMcp, receipts: &mut ReceiptStore, op: &str, expected: &str| {
            let end = Instant::now() + Duration::from_secs(275);
            loop {
                mcp.reconcile(receipts).unwrap();
                let r = receipts.get(op).unwrap().expect("operation receipt");
                if !matches!(r.state.as_str(), "running" | "admitted") {
                    assert_eq!(r.state, expected, "{r:?}");
                    return;
                }
                assert!(Instant::now() < end, "bounded candidate wait: {op}");
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        let result = |mcp: &mut NativeMcp, receipts: &ReceiptStore, op: &str| -> Value {
            let read = mcp.result(receipts, &json!({"operation_id":op})).unwrap();
            assert_eq!(read["status"], "available");
            assert_ne!(read["result"]["isError"], true, "{read}");
            read["result"].clone()
        };
        let start = json!({"mcp_id":builtin.id});
        assert_eq!(
            mcp.execute(
                &mut receipts,
                "not-enabled",
                START,
                &start,
                &lease,
                deadline()
            )
            .unwrap()["status"],
            "running"
        );
        wait(&mut mcp, &mut receipts, "not-enabled", "failed");
        let preflight = receipts.get("not-enabled").unwrap().unwrap();
        assert!(
            preflight
                .safe_result_summary
                .as_deref()
                .is_some_and(|summary| summary.contains(inspect_page)),
            "actual bounded receipt must include complete official setting address"
        );
        assert!(
            !receipts.is_guarded_for_test("not-enabled"),
            "native preflight failure must be known not dispatched"
        );
        assert!(mcp.is_quiescent());
        let mut browser = SyntheticBrowser(
            Command::new(&executable)
                .env("LOCALAPPDATA", &actual_local)
                .arg(format!("--user-data-dir={}", udd.display()))
                .args(["--no-first-run", "--no-default-browser-check"])
                .arg(&url)
                .spawn()
                .unwrap(),
        );
        println!("RCA1492_READY_ENABLE: synthetic selected synthetic browser only, human button then native debugging");
        let end = Instant::now() + Duration::from_secs(180);
        while !udd.join("DevToolsActivePort").is_file() {
            assert!(
                Instant::now() < end,
                "native switch not enabled in synthetic instance"
            );
            assert!(
                browser.0.try_wait().unwrap().is_none(),
                "synthetic browser closed"
            );
            std::thread::sleep(Duration::from_millis(100));
        }
        // The other source is absent; a new request must never fall back to
        // the Chrome instance the user is about to approve.
        let other = json!({"mcp_id":other_builtin.id});
        assert_eq!(
            mcp.execute(&mut receipts, "other", START, &other, &lease, deadline())
                .unwrap()["status"],
            "running"
        );
        wait(&mut mcp, &mut receipts, "other", "failed");
        println!(
            "RCA1492_APPROVAL_PENDING: approve only the synthetic browser prompt when it appears"
        );
        assert_eq!(
            mcp.execute(&mut receipts, "start", START, &start, &lease, deadline())
                .unwrap()["status"],
            "running"
        );
        wait(&mut mcp, &mut receipts, "start", "completed");
        let catalog = result(&mut mcp, &receipts, "start");
        let instance = catalog["instance_id"].as_str().unwrap().to_owned();
        assert_eq!(catalog["mcp_id"], builtin.id);
        assert!(catalog["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["name"] == "evaluate_script"));
        // Refresh the exact live source, without a new native prompt.
        assert_eq!(
            mcp.execute(&mut receipts, "refresh", START, &start, &lease, deadline())
                .unwrap()["status"],
            "running"
        );
        wait(&mut mcp, &mut receipts, "refresh", "completed");
        assert_eq!(
            result(&mut mcp, &receipts, "refresh")["instance_id"],
            instance
        );
        let invoke = |mcp: &mut NativeMcp,
                      receipts: &mut ReceiptStore,
                      op: &str,
                      name: &str,
                      args: Value| {
            let args =
                json!({"mcp_id":builtin.id,"instance_id":instance,"name":name,"arguments":args});
            assert_eq!(
                mcp.execute(receipts, op, CALL, &args, &lease, deadline())
                    .unwrap()["status"],
                "running"
            );
            wait(mcp, receipts, op, "completed");
            result(mcp, receipts, op)
        };
        let pages = invoke(&mut mcp, &mut receipts, "pages", "list_pages", json!({}));
        let page_id = pages["structuredContent"]["pages"]
            .as_array()
            .and_then(|p| {
                p.iter()
                    .find(|p| p["url"] == url)
                    .and_then(|p| p["id"].as_u64())
            })
            .or_else(|| {
                pages["content"]
                    .as_array()?
                    .iter()
                    .filter_map(|x| x["text"].as_str())
                    .flat_map(str::lines)
                    .find_map(|line| {
                        let (id, desc) = line.split_once(": ")?;
                        desc.contains(&url)
                            .then(|| id.parse::<u64>().ok())
                            .flatten()
                    })
            })
            .expect("exact synthetic page");
        let response = invoke(
            &mut mcp,
            &mut receipts,
            "handoff",
            "evaluate_script",
            json!({"pageId":page_id,"function":"() => { const el=document.querySelector('#state'); const before=el.textContent; if (before==='human-ready') el.textContent='agent-done'; return [before,el.textContent].join('|'); }"}),
        );
        assert!(
            response.to_string().contains("human-ready|agent-done"),
            "human and Agent must share same exact synthetic page"
        );
        let old_call =
            json!({"mcp_id":builtin.id,"instance_id":instance,"name":"list_pages","arguments":{}});
        let mut wrong = old_call.clone();
        wrong["mcp_id"] = json!(other_builtin.id);
        assert_eq!(
            mcp.execute(&mut receipts, "wrong", CALL, &wrong, &lease, deadline())
                .unwrap()["status"],
            "unavailable"
        );
        if revoke {
            // Observe the *live*, approved native endpoint disappearing after
            // the human explicitly disables remote debugging in this same
            // disposable browser. A startup-before-enable failure does not
            // provide this evidence.
            let port: u16 = std::fs::read_to_string(udd.join("DevToolsActivePort"))
                .unwrap()
                .lines()
                .next()
                .unwrap()
                .parse()
                .unwrap();
            let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
            let listening = || {
                std::net::TcpStream::connect_timeout(&address, Duration::from_millis(100)).is_ok()
            };
            assert!(listening(), "previously approved native listener");
            println!(
                "RCA1492_REVOKE_PENDING: turn off remote debugging in this same synthetic browser"
            );
            let end = Instant::now() + Duration::from_secs(120);
            while listening() {
                assert!(
                    Instant::now() < end,
                    "native listener still open after withdrawal"
                );
                assert!(
                    browser.0.try_wait().unwrap().is_none(),
                    "synthetic browser closed"
                );
                std::thread::sleep(Duration::from_millis(100));
            }
            let revoked = mcp
                .execute(
                    &mut receipts,
                    "revoked-call",
                    CALL,
                    &old_call,
                    &lease,
                    deadline(),
                )
                .unwrap();
            match revoked["status"].as_str() {
                Some("running") => {
                    wait(&mut mcp, &mut receipts, "revoked-call", "failed");
                    assert!(!receipts.is_guarded_for_test("revoked-call"));
                    assert_eq!(
                        mcp.result(&receipts, &json!({"operation_id":"revoked-call"}))
                            .unwrap()["status"],
                        "result_unavailable"
                    );
                }
                Some("unavailable" | "failed") => {
                    if receipts.get("revoked-call").unwrap().is_some() {
                        assert!(!receipts.is_guarded_for_test("revoked-call"));
                    }
                }
                _ => panic!("revoked old instance can still dispatch: {revoked:?}"),
            }
            let end = deadline();
            while !mcp.is_quiescent() {
                mcp.reconcile(&mut receipts).unwrap();
                assert!(Instant::now() < end, "revoked native MCP still owned");
                std::thread::sleep(Duration::from_millis(20));
            }
            assert!(
                browser.0.try_wait().unwrap().is_none(),
                "withdrawal closed user browser"
            );
            assert_eq!(receipts.get("handoff").unwrap().unwrap().state, "completed");
            println!("RCA1492_NATIVE_REVOKE_PASS: live native listener closed, old call rejected, original browser retained");
            // Restart only the harness-created browser and the local
            // NativeMcp/receipt owner. No production Agent lifecycle is
            // simulated or claimed by this component fixture.
            let first_pid = browser.0.id();
            drop(browser);
            drop(mcp);
            drop(receipts);
            let mut browser = SyntheticBrowser(
                Command::new(&executable)
                    .env("LOCALAPPDATA", &actual_local)
                    .arg(format!("--user-data-dir={}", udd.display()))
                    .args(["--no-first-run", "--no-default-browser-check"])
                    .arg(&url)
                    .spawn()
                    .unwrap(),
            );
            assert_ne!(browser.0.id(), first_pid, "fixture browser must restart");
            let sessions = Arc::new(ManagedSessions::new(Duration::from_secs(480)).unwrap());
            let mut mcp = NativeMcp::new(
                Arc::clone(&sessions),
                builtin_install::installed_launches(&identity, device),
                false,
            )
            .unwrap();
            let mut receipts = ReceiptStore::open(&identity.join("receipts")).unwrap();
            assert_eq!(receipts.get("handoff").unwrap().unwrap().state, "completed");
            assert_eq!(
                mcp.execute(
                    &mut receipts,
                    "restart-stale",
                    CALL,
                    &old_call,
                    &lease,
                    deadline()
                )
                .unwrap()["status"],
                "unavailable"
            );
            // Do not attempt a new connection if a browser actually restored
            // remote debugging. In the withdrawn state a new native discovery
            // must remain unavailable without requesting another approval.
            std::thread::sleep(Duration::from_secs(2));
            assert!(
                browser.0.try_wait().unwrap().is_none(),
                "restarted synthetic browser closed"
            );
            let active_port = std::fs::read_to_string(udd.join("DevToolsActivePort"))
                .ok()
                .and_then(|marker| marker.lines().next()?.parse::<u16>().ok());
            assert!(
                active_port.is_none_or(|port| std::net::TcpStream::connect_timeout(
                    &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
                    Duration::from_millis(100)
                )
                .is_err()),
                "native debugging restored: stop instead of requesting another approval"
            );
            assert_eq!(
                mcp.execute(
                    &mut receipts,
                    "restart-discover",
                    START,
                    &start,
                    &lease,
                    deadline()
                )
                .unwrap()["status"],
                "running"
            );
            wait(&mut mcp, &mut receipts, "restart-discover", "failed");
            assert!(!receipts.is_guarded_for_test("restart-discover"));
            assert!(mcp.is_quiescent());
            assert!(browser.0.try_wait().unwrap().is_none());
            println!("RCA1492_RESTART_PASS: restarted synthetic browser and component receipt owner, old ID rejected, withdrawn native endpoint unavailable, historical receipt retained");
            return;
        }
        // Same exact owned session stop as the public stop_session adapter.
        assert!(sessions.request_stop(&instance));
        let end = deadline();
        while !mcp.is_quiescent() {
            mcp.reconcile(&mut receipts).unwrap();
            assert!(Instant::now() < end, "owned connection termination");
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            sessions.get(&instance).unwrap().cleanup,
            Some(CleanupState::Confirmed)
        );
        assert!(
            browser.0.try_wait().unwrap().is_none(),
            "daily browser ownership must remain with user"
        );
        assert_eq!(
            mcp.execute(&mut receipts, "stale", CALL, &old_call, &lease, deadline())
                .unwrap()["status"],
            "unavailable"
        );
        assert_eq!(receipts.get("handoff").unwrap().unwrap().state, "completed");
        // A local opt-out prevents subsequent discoveries, without touching
        // the other curated source or deleting historical evidence.
        builtin_install::disable(&identity, device, builtin.id).unwrap();
        let disabled = mcp
            .execute(&mut receipts, "disabled", START, &start, &lease, deadline())
            .unwrap();
        assert_eq!(disabled["status"], "failed");
        assert!(mcp.is_quiescent());
        println!("RCA1492_PASS: native approval, exact instance readiness, human-ready -> agent-done, refreshed same instance, other source rejected, owned stop confirmed while synthetic browser stayed running, old ID rejected and local opt-out preserved");
        // The harness owns this synthetic browser; only after verifying it
        // stayed open following RCA disconnect do we clean it up.
        drop(browser);
        assert!(Path::new(&page).exists());
    }
}
