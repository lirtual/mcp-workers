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
}
impl Active {
    fn catalog(&mut self, builtin: BuiltinMcp) -> Result<Value, Error> {
        let tools = self.client.list_tools()?;
        let mut result = json!({"mcp_id":builtin.id,"instance_id":self.instance,"serverInfo":self.client.server_info(),"tools":tools});
        if let Some((version, fallback)) = &self.installation {
            result["installation"] = json!({"version":version,"fallback":fallback});
        }
        Ok(result)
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
    rx: Receiver<Result<PreparedLaunch, InstallError>>,
}
impl Drop for Preparation {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Release);
    }
}

// Manual access is owned by the fixed Session and its managed registry,
// not the host MCP instance that has to exit before the container starts.
#[cfg(target_os = "linux")]
struct BrowserAccess {
    directory: Option<std::path::PathBuf>,
    consent: Option<String>,
    lease: Option<ExecutionLease>,
    starting: Option<
        Receiver<Result<crate::linux_managed::SessionSnapshot, crate::protocol_io::LaunchError>>,
    >,
    service: Option<String>,
    closing_task: Option<Receiver<Result<(), InstallError>>>,
    close_attempted: bool,
    deadline: Instant,
    closing: bool,
    uncertain: bool,
    failed: bool,
}

#[cfg(target_os = "linux")]
impl BrowserAccess {
    fn url(&self) -> Option<String> {
        builtin_install::session_access_url(self.directory.as_deref()?)
    }

    fn recovering() -> Self {
        Self {
            directory: None,
            consent: None,
            lease: None,
            starting: None,
            service: None,
            closing_task: None,
            close_attempted: false,
            deadline: Instant::now(),
            closing: true,
            uncertain: false,
            failed: false,
        }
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
    closed_browser: Option<(String, crate::session_browser::Browser)>,
    #[cfg(target_os = "linux")]
    browser_access: Option<BrowserAccess>,
    #[cfg(target_os = "linux")]
    access_failed: bool,
    #[cfg(target_os = "linux")]
    session_connection: Option<Arc<AtomicBool>>,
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
            closed_browser: None,
            #[cfg(target_os = "linux")]
            browser_access: None,
            #[cfg(target_os = "linux")]
            access_failed: false,
            #[cfg(target_os = "linux")]
            session_connection: None,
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
    fn identity_parent(&self) -> Option<&std::path::Path> {
        match &self.launch {
            BuiltinMcpLaunch::Installed {
                identity_parent, ..
            } if self.session_browser => Some(identity_parent),
            _ => None,
        }
    }

    fn access_blocks_browser(&self) -> bool {
        #[cfg(target_os = "linux")]
        {
            self.browser_access.is_some()
                || self
                    .identity_parent()
                    .is_some_and(builtin_install::session_access_pending)
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    #[cfg(target_os = "linux")]
    fn open_access(&mut self) -> String {
        if self.access_blocks_browser() {
            return self.access_status();
        }
        if self.identity_parent().is_none() {
            return "unavailable\n".into();
        }
        if self
            .session_connection
            .as_ref()
            .is_some_and(|c| !c.load(Ordering::Acquire))
        {
            return "unavailable\n".into();
        }
        // Explicit Chrome Open on this already-authenticated ephemeral Session
        // also admits its local browser policy. Permanent devices retain their
        // own opt-in, and an explicit disable or legacy ambiguous policy still denies.
        let Some(consent) = self.current_consent().or_else(|| {
            if !self
                .session_connection
                .as_ref()
                .is_some_and(|connected| connected.load(Ordering::Acquire))
                || self.active.is_some()
                || self.pending.is_some()
                || self.preparing.is_some()
            {
                return None;
            }
            let BuiltinMcpLaunch::Installed {
                identity_parent,
                device_id,
                ..
            } = &self.launch
            else {
                return None;
            };
            builtin_install::admit_generation(identity_parent, device_id, self.builtin).ok()
        }) else {
            return "unavailable\n".into();
        };
        if (self.active.is_some() || self.pending.is_some() || self.preparing.is_some())
            && self.consent_generation.as_ref() != Some(&consent)
        {
            return "busy\n".into();
        }
        let lease = self
            .active
            .as_ref()
            .map(|a| a.lease.clone())
            .or_else(|| self.pending.as_ref().map(|p| p.lease.clone()))
            .or_else(|| self.preparing.as_ref().map(|p| p.lease.clone()));
        if lease.as_ref().is_some_and(|l| !l.is_active()) {
            return "busy\n".into();
        }
        self.access_failed = false;
        self.browser_access = Some(BrowserAccess {
            directory: None,
            consent: Some(consent),
            lease,
            starting: None,
            service: None,
            closing_task: None,
            close_attempted: false,
            deadline: Instant::now() + Duration::from_secs(300),
            closing: false,
            uncertain: false,
            failed: false,
        });
        "starting\n".into()
    }

    #[cfg(target_os = "linux")]
    fn close_access(&mut self) -> String {
        if let Some(access) = self.browser_access.as_mut() {
            access.closing = true;
            if let Some(id) = &access.service {
                self.sessions.request_stop(id);
            }
            // Explicit close can re-observe a previous unknown close result.
            if access.closing_task.is_none() && access.close_attempted {
                access.close_attempted = false;
                access.uncertain = false;
            }
        } else if self.access_blocks_browser() {
            self.browser_access = Some(BrowserAccess::recovering());
        } else {
            self.access_failed = false;
        }
        self.access_status()
    }

    #[cfg(target_os = "linux")]
    fn access_status(&self) -> String {
        let Some(access) = &self.browser_access else {
            return if self.access_blocks_browser() {
                "unknown\n"
            } else if self.access_failed {
                "failed\n"
            } else {
                "closed\n"
            }
            .into();
        };
        if access.uncertain {
            return "unknown\n".into();
        }
        if access.closing {
            return "closing\n".into();
        }
        if let Some(id) = &access.service {
            if self.running(id) {
                if let Some(url) = access.url() {
                    return format!("ready {url}\n");
                }
            }
        }
        "starting\n".into()
    }

    #[cfg(target_os = "linux")]
    fn reconcile_access(&mut self, enabled: bool) {
        if self.browser_access.is_none() {
            return;
        }
        let consent = self.current_consent();
        let identity = self.identity_parent().map(|p| p.to_owned());
        let access = self.browser_access.as_mut().unwrap();
        if !enabled
            || access
                .consent
                .as_ref()
                .is_some_and(|c| Some(c) != consent.as_ref())
            || access.lease.as_ref().is_some_and(|l| !l.is_active())
            || self
                .session_connection
                .as_ref()
                .is_some_and(|c| !c.load(Ordering::Acquire))
        {
            access.closing = true;
        }
        if !access.closing && Instant::now() >= access.deadline && access.url().is_none() {
            access.closing = true;
            access.failed = true;
        }
        if access.consent.is_some() && access.directory.is_none() {
            // In-memory admission is closed, but the durable resource fence
            // must not interfere with an already admitted installation.
            // Cancellation before manual resource creation has no effect.
            if access.closing {
                self.access_failed = access.failed;
                self.browser_access = None;
                return;
            }
            if self.preparing.is_some() || self.pending.is_some() {
                return;
            }
            if self.active.is_some() {
                self.stop_idle_instance();
                return;
            }
            if self.closed_browser.is_some() || self.owned_instance.is_some() {
                return;
            }
            let Some(identity) = identity.as_deref() else {
                self.access_failed = true;
                self.browser_access = None;
                return;
            };
            match builtin_install::session_access_command(identity) {
                Ok((directory, command)) => {
                    access.directory = Some(directory);
                    let sessions = Arc::clone(&self.sessions);
                    let (tx, rx) = mpsc::sync_channel(1);
                    if std::thread::Builder::new()
                        .name("rca-browser-access".into())
                        .spawn(move || {
                            let _ = tx.send(sessions.start_session_service(&command));
                        })
                        .is_ok()
                    {
                        access.starting = Some(rx);
                        return;
                    }
                    access.closing = true;
                    access.failed = true;
                }
                Err(_) => {
                    // A failed directory creation may have left a resource;
                    // only release admission if there is no persistent fence.
                    self.access_failed = true;
                    self.browser_access = None;
                    return;
                }
            }
        }
        if let Some(rx) = &access.starting {
            match rx.try_recv() {
                Ok(Ok(snapshot)) => {
                    access.service = Some(snapshot.session_id);
                    access.starting = None;
                }
                Ok(Err(error)) => {
                    access.service = error.session_id;
                    access.starting = None;
                    access.closing = true;
                    access.failed = true;
                }
                Err(TryRecvError::Empty) => return,
                Err(TryRecvError::Disconnected) => {
                    access.starting = None;
                    access.uncertain = true;
                    access.closing = true;
                    access.close_attempted = true;
                    return;
                }
            }
        }
        if let Some(id) = &access.service {
            if access.closing {
                self.sessions.request_stop(id);
            }
            match self.sessions.get(id) {
                Some(snapshot) if snapshot.state == SessionState::Running => return,
                Some(snapshot)
                    if snapshot.state != SessionState::Running
                        && snapshot.cleanup == Some(CleanupState::Confirmed) =>
                {
                    if !access.closing {
                        access.failed = true;
                    }
                    access.closing = true;
                }
                _ => {
                    access.uncertain = true;
                    return;
                }
            }
        }
        if !access.closing {
            return;
        }
        // Group cleanup only revokes ingress. The actual Chrome writer
        // must still close normally and the container must physically exit.
        if let Some(rx) = &access.closing_task {
            match rx.try_recv() {
                Ok(Ok(())) => {
                    let access = self.browser_access.take().unwrap();
                    self.access_failed = access.failed;
                    if let Some(directory) = access.directory {
                        if std::fs::remove_dir_all(&directory)
                            .is_err_and(|error| error.kind() != std::io::ErrorKind::NotFound)
                        {
                            crate::session::report_diagnostic(
                                "session_browser_access_directory_cleanup_unconfirmed",
                            );
                        }
                    }
                    self.idle_since = Instant::now();
                }
                Ok(Err(_)) | Err(TryRecvError::Disconnected) => {
                    access.closing_task = None;
                    access.uncertain = true;
                    crate::session::report_diagnostic("session_browser_manual_close_unconfirmed");
                }
                Err(TryRecvError::Empty) => {}
            }
            return;
        }
        if access.close_attempted {
            return;
        }
        access.close_attempted = true;
        let recovery = access.directory.is_none() || access.service.is_none();
        let Some(identity) = self.identity_parent().map(|p| p.to_owned()) else {
            return;
        };
        let sessions = Arc::clone(&self.sessions);
        let (tx, rx) = mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("rca-browser-close".into())
            .spawn(move || {
                let _ = tx.send(builtin_install::session_close_access(
                    &identity, &sessions, recovery,
                ));
            });
        let access = self.browser_access.as_mut().unwrap();
        if spawned.is_ok() {
            access.closing_task = Some(rx);
        } else {
            access.uncertain = true;
        }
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
            let browser = self
                .selection
                .as_ref()
                .and_then(LaunchSelection::session_profile)
                .and_then(|profile| {
                    let owner = self.sessions.protocol_supervisor(instance)?;
                    crate::session_browser::Browser::connect_target(&profile, owner)
                });
            match browser {
                Some(browser) if browser.close() => {
                    self.closed_browser = Some((instance.to_owned(), browser));
                }
                _ => crate::session::report_diagnostic("session_browser_clean_close_unconfirmed"),
            }
        }
        self.stop_instance(instance);
    }

    #[cfg(target_os = "linux")]
    fn drainable_browser(&self) -> Option<&str> {
        if !self.session_browser
            || self.preparing.is_some()
            || self.pending.is_some()
            || self.closed_browser.is_some()
            || self.access_blocks_browser()
        {
            return None;
        }
        let active = self.active.as_ref()?;
        if !active.lease.is_active() || !self.running(&active.instance) {
            return None;
        }
        Some(&active.instance)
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
            && !self.access_blocks_browser()
    }

    pub(crate) fn cancel(&mut self) {
        #[cfg(target_os = "linux")]
        if let Some(access) = self.browser_access.as_mut() {
            access.closing = true;
            if let Some(id) = &access.service {
                self.sessions.request_stop(id);
            }
        }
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
        #[cfg(target_os = "linux")]
        self.reconcile_access(enabled);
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
        } else if self.active.is_some()
            && !self.access_blocks_browser()
            && self.idle_since.elapsed() >= IDLE_LIMIT
        {
            self.stop_idle_instance();
        }
        #[cfg(target_os = "linux")]
        if let Some((id, browser)) = &self.closed_browser {
            let state = self.sessions.get(id);
            if state
                .as_ref()
                .is_none_or(|s| s.state != SessionState::Running)
            {
                if !(state.is_some_and(|s| s.cleanup == Some(CleanupState::Confirmed))
                    && browser.closed()
                    && crate::session_browser::mark_closed(&browser.profile).is_ok())
                {
                    crate::session::report_diagnostic("session_browser_snapshot_unconfirmed");
                }
                self.closed_browser = None;
            }
        }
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
                Ok(ready)
                    if enabled && p.lease.is_active() && !p.cancel.load(Ordering::Acquire) =>
                {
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
                    &pending.diagnostics.excerpt(),
                );
            }
        }
        if enabled
            && !pending.cancelled
            && pending.lease.is_active()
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
        let selection = self
            .selection
            .clone()
            .expect("admitted installed launch selection");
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
                let result = builtin_install::prepare_selected(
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
                                == builtin_install::consent_generation(&parent, &device_id, builtin)
                    },
                );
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
                    };
                    let result = active.catalog(builtin)?;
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
        if old.is_none() && self.access_blocks_browser() {
            return Ok(operation_result(id, "unavailable", None));
        }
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
                let result = if !owned_lease.is_active()
                    || active.deadline.set(Instant::now() + CALL_LIMIT).is_err()
                {
                    Err(Error::Unusable)
                } else {
                    active.client.call_tool(&name, args)
                };
                let keep = matches!(
                    &result,
                    Ok(_)
                        | Err(Error::Rpc(_)
                            | Error::UnknownTool
                            | Error::InvalidArguments
                            | Error::CatalogChanged)
                );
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
    #[cfg(target_os = "linux")]
    pub(crate) fn bind_session_connection(&mut self, connection: Arc<AtomicBool>) {
        for instance in &mut self.instances {
            instance.session_connection = Some(Arc::clone(&connection));
        }
    }

    /// Only established, otherwise idle browser processes may be excluded
    /// from the Session activity check. Preparation, closure and unknown
    /// ownership are never idle; Hold separately observes the GUI connection.
    #[cfg(target_os = "linux")]
    pub(crate) fn idle_browser_processes(&self) -> Option<Vec<&str>> {
        let mut live = self.instances.iter().filter(|i| !i.is_quiescent());
        let browser = live.next()?;
        if live.next().is_some()
            || !browser.session_browser
            || browser.preparing.is_some()
            || browser.pending.is_some()
            || browser.closed_browser.is_some()
        {
            return None;
        }
        if let Some(access) = &browser.browser_access {
            if access.directory.is_none()
                || access.starting.is_some()
                || access.closing
                || access.uncertain
                || access.url().is_none()
                || browser.active.is_some()
                || browser.owned_instance.is_some()
            {
                return None;
            }
            let service = access.service.as_deref()?;
            return browser.running(service).then_some(vec![service]);
        }
        let active = browser.active.as_ref()?;
        (active.lease.is_active() && browser.running(&active.instance))
            .then_some(vec![active.instance.as_str()])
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

    /// Internal read on the authenticated Session connection. The executor
    /// owns the GUI state; never infer a live GUI from a leftover URL file.
    #[cfg(target_os = "linux")]
    pub(crate) fn web_session_gui(&self) -> Option<serde_json::Value> {
        let browser = self.instances.iter().find(|i| i.session_browser)?;
        let access = browser.browser_access.as_ref()?;
        if access.closing
            || access.uncertain
            || access.starting.is_some()
            || !browser.running(access.service.as_deref()?)
            || browser
                .session_connection
                .as_ref()
                .is_none_or(|c| !c.load(Ordering::Acquire))
        {
            return None;
        }
        let directory = access.directory.as_deref()?;
        let generation = directory
            .file_name()?
            .to_str()?
            .strip_prefix("browser-access-")?;
        if generation.len() != 32
            || !generation
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return None;
        }
        let url = builtin_install::session_access_clerk_url(directory)?;
        Some(serde_json::json!({"session_url":url,"gui_generation":generation}))
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn browser_access(
        &mut self,
        command: crate::upgrade_control::UpgradeCommand,
    ) -> (String, bool) {
        use crate::upgrade_control::UpgradeCommand;
        let Some(browser) = self.instances.iter_mut().find(|i| i.session_browser) else {
            return ("unavailable\n".into(), false);
        };
        let before = browser.access_blocks_browser();
        let answer = match command {
            UpgradeCommand::BrowserOpen => browser.open_access(),
            UpgradeCommand::BrowserClose => browser.close_access(),
            UpgradeCommand::BrowserStatus => browser.access_status(),
            _ => "unavailable\n".into(),
        };
        let opened = !before && browser.access_blocks_browser();
        (answer, opened)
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
    fn fixed_ubuntu_open_admits_only_connected_ephemeral_browser() {
        use crate::upgrade_control::UpgradeCommand::*;
        let sessions = Arc::new(
            ManagedSessions::new(
                Path::new("/bin/sh"),
                Path::new("/bin/sh"),
                Duration::from_secs(120),
            )
            .unwrap(),
        );
        use std::os::unix::fs::PermissionsExt;
        let device = "123e4567-e89b-42d3-a456-426614174000";
        let private_root = |path: &Path| {
            let path = std::fs::canonicalize(path).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
            path
        };
        let root_temp = tempfile::tempdir().unwrap();
        let root = private_root(root_temp.path());
        let make = |path: &Path, session_browser: bool| {
            NativeMcp::new(
                Arc::clone(&sessions),
                vec![BuiltinMcpLaunch::Installed {
                    builtin: CHROME_DEVTOOLS,
                    identity_parent: path.to_owned(),
                    device_id: device.into(),
                }],
                session_browser,
            )
            .unwrap()
        };
        let mut mcp = make(&root, true);
        let connected = Arc::new(AtomicBool::new(false));
        mcp.bind_session_connection(Arc::clone(&connected));
        assert_eq!(mcp.browser_access(BrowserStatus).0, "closed\n");
        assert_eq!(mcp.browser_access(BrowserOpen).0, "unavailable\n");
        assert!(builtin_install::consent_generation(&root, device, CHROME_DEVTOOLS).is_none());
        connected.store(true, Ordering::Release);
        assert_eq!(mcp.browser_access(BrowserOpen).0, "starting\n");
        assert!(builtin_install::consent_generation(&root, device, CHROME_DEVTOOLS).is_some());

        let disabled_temp = tempfile::tempdir().unwrap();
        let disabled = private_root(disabled_temp.path());
        builtin_install::disable(&disabled, device, CHROME_DEVTOOLS.id).unwrap();
        let mut denied = make(&disabled, true);
        assert_eq!(denied.browser_access(BrowserOpen).0, "unavailable\n");
        assert!(builtin_install::consent_generation(&disabled, device, CHROME_DEVTOOLS).is_none());

        let permanent_temp = tempfile::tempdir().unwrap();
        let permanent = private_root(permanent_temp.path());
        let mut ordinary = make(&permanent, false);
        assert_eq!(ordinary.browser_access(BrowserOpen).0, "unavailable\n");
        assert!(!permanent.join("builtin-mcp").exists());
    }

    #[test]
    #[ignore = "requires disposable Linux Runner, Docker, official MCP and protected Quick Tunnel"]
    fn real_browser_access_gate() {
        browser_access_gate(false);
    }

    #[test]
    #[ignore = "requires disposable Linux Runner, Docker and official MCP"]
    fn local_browser_access_gate() {
        browser_access_gate(true);
    }

    fn browser_access_gate(local: bool) {
        use crate::upgrade_control::UpgradeCommand::*;
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let runtime = std::fs::canonicalize(tmp.path()).unwrap();
        let root = runtime.join("session-rca");
        std::fs::create_dir(&root).unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        let tools = root.join("browser-gui-tools");
        std::fs::create_dir(&tools).unwrap();
        std::fs::set_permissions(&tools, std::fs::Permissions::from_mode(0o700)).unwrap();
        let source = std::path::PathBuf::from(std::env::var("RCA_GUI_HELPER_DIR").unwrap());
        for name in [
            "ubuntu_browser_gui.py",
            "start-chrome.sh",
            "start-tunnel.sh",
            "tunnel-diagnostics.py",
        ] {
            let file = tools.join(name);
            std::fs::copy(source.join(name), &file).unwrap();
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        if local {
            // Same owned process/ready-file lifecycle without provider traffic.
            std::fs::write(
                tools.join("start-tunnel.sh"),
                r#"#!/bin/bash
set -eu
[[ -n "$OWNER_EMAIL" ]] || exit 1
umask 077
printf 'https://%s.trycloudflare.com\n' "${RUNNER_TEMP##*/}" > "$RUNNER_TEMP/session-tunnel-url"
exec sleep 600
"#,
            )
            .unwrap();
        }
        let owner = tools.join("owner-email");
        std::fs::write(&owner, "ci@example.com").unwrap();
        std::fs::set_permissions(&owner, std::fs::Permissions::from_mode(0o600)).unwrap();
        struct Cleanup(std::path::PathBuf, std::path::PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let status = std::process::Command::new("/usr/bin/python3")
                    .arg(&self.0)
                    .arg("stop")
                    .env_clear()
                    .env("PATH", "/usr/bin:/bin")
                    .env("RUNNER_TEMP", &self.1)
                    .status();
                assert!(status.is_ok_and(|s| s.success()));
            }
        }
        let _cleanup = Cleanup(tools.join("ubuntu_browser_gui.py"), runtime);
        let helper = std::env::var("RCA_NATIVE_SUPERVISOR_BIN").unwrap();
        let sessions = Arc::new(
            ManagedSessions::new(
                Path::new(&helper),
                Path::new("/bin/sh"),
                Duration::from_secs(180),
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
        let wait = |mcp: &mut NativeMcp, receipts: &mut ReceiptStore, id: &str| {
            let end = Instant::now() + Duration::from_secs(120);
            loop {
                mcp.reconcile(receipts).unwrap();
                let r = receipts.get(id).unwrap().unwrap();
                if !matches!(r.state.as_str(), "running" | "admitted") {
                    assert_eq!(r.state, "completed", "{r:?}");
                    break;
                }
                assert!(Instant::now() < end, "{id}");
                std::thread::sleep(Duration::from_millis(25));
            }
        };
        let start = json!({"mcp_id":CHROME_DEVTOOLS.id});
        assert_eq!(
            mcp.execute(&mut receipts, "start", START, &start, &lease, deadline())
                .unwrap()["status"],
            "running"
        );
        // The installation is already admitted. Opening manual access
        // must not publish a persistent writer fence against that request.
        assert_eq!(mcp.browser_access(BrowserOpen), ("starting\n".into(), true));
        assert!(mcp.instances[0].preparing.is_some());
        assert!(
            !builtin_install::session_access_pending(&root),
            "manual resource preparation must wait for the admitted launch"
        );
        assert_eq!(
            mcp.execute(
                &mut receipts,
                "blocked-start",
                START,
                &start,
                &lease,
                deadline()
            )
            .unwrap()["status"],
            "unavailable"
        );
        // Owner can withdraw the request before any manual resource exists.
        assert_eq!(mcp.browser_access(BrowserClose).0, "closing\n");
        wait(&mut mcp, &mut receipts, "start");
        mcp.reconcile(&mut receipts).unwrap();
        assert_eq!(mcp.browser_access(BrowserStatus).0, "closed\n");
        let id = mcp.instances[0].active.as_ref().unwrap().instance.clone();
        let call = |name: &str, arguments: Value| json!({"mcp_id":CHROME_DEVTOOLS.id,"instance_id":id,"name":name,"arguments":arguments});
        let page = call(
            "new_page",
            json!({"url":"data:text/html,<title>RCA1119-access-gate</title>"}),
        );
        mcp.execute(&mut receipts, "page", CALL, &page, &lease, deadline())
            .unwrap();
        assert_eq!(mcp.browser_access(BrowserOpen), ("starting\n".into(), true));
        wait(&mut mcp, &mut receipts, "page");
        assert!(!mcp.browser_access(BrowserOpen).1);
        let list = call("list_pages", json!({}));
        assert_eq!(
            mcp.execute(&mut receipts, "blocked", CALL, &list, &lease, deadline())
                .unwrap()["status"],
            "unavailable"
        );
        assert!(receipts.get("blocked").unwrap().is_none());
        assert_eq!(
            mcp.result(&receipts, &json!({"operation_id":"page","offset":0}))
                .unwrap()["status"],
            "available"
        );
        mcp.instances[0].idle_since = Instant::now() - IDLE_LIMIT;
        let end = Instant::now() + Duration::from_secs(180);
        let url = loop {
            mcp.reconcile(&mut receipts).unwrap();
            let status = mcp.browser_access(BrowserStatus).0;
            if let Some(url) = status.strip_prefix("ready ") {
                break url.trim().to_owned();
            }
            if status != "starting\n" {
                for session in sessions.list() {
                    if let Ok(Some(output)) = sessions.read_output(&session.session_id, 0, 8192) {
                        // The production script emits only sanitized diagnostics.
                        eprintln!("service diagnostic: {}", output.page.output);
                    }
                }
                panic!("ingress readiness: {status}");
            }
            assert!(Instant::now() < end, "ingress timeout");
            std::thread::sleep(Duration::from_millis(100));
        };
        assert!(mcp.instances[0].active.is_none());
        let idle = mcp
            .idle_browser_processes()
            .expect("waiting ingress is not busy");
        assert_eq!(idle.len(), 1);
        assert!(NativeProcessEngine::new(Arc::clone(&sessions)).is_quiescent_excluding(&idle));
        if !local {
            let response = std::process::Command::new("curl")
                .args([
                    "-sS",
                    "--max-time",
                    "10",
                    "-o",
                    "/dev/null",
                    "-w",
                    "%{http_code}",
                    "-D",
                    "-",
                    &url,
                ])
                .output()
                .unwrap();
            let output = String::from_utf8(response.stdout).unwrap();
            assert!(
                response.status.success()
                    && output.ends_with("302")
                    && output
                        .to_lowercase()
                        .contains("location: https://login.trycloudflare.com/authorize?")
            );
        }
        assert_eq!(mcp.browser_access(BrowserClose).0, "closing\n");
        let end = Instant::now() + Duration::from_secs(60);
        while mcp.browser_access(BrowserStatus).0 != "closed\n" {
            mcp.reconcile(&mut receipts).unwrap();
            assert!(
                Instant::now() < end,
                "access cleanup: {:?}",
                mcp.browser_access(BrowserStatus)
            );
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(mcp.instances[0].active.is_none());
        assert!(!mcp.instances[0].access_blocks_browser());
        assert!(root
            .join("browser-data/browser-profile.clean-close")
            .exists());
        mcp.execute(&mut receipts, "resume", START, &start, &lease, deadline())
            .unwrap();
        wait(&mut mcp, &mut receipts, "resume");
        let resumed_id = mcp.instances[0].active.as_ref().unwrap().instance.clone();
        assert_ne!(id, resumed_id);
        let resumed_page = json!({"mcp_id":CHROME_DEVTOOLS.id,"instance_id":resumed_id,
            "name":"new_page","arguments":{"url":"data:text/html,<title>RCA1119-resumed</title>"}});
        mcp.execute(
            &mut receipts,
            "resumed-page",
            CALL,
            &resumed_page,
            &lease,
            deadline(),
        )
        .unwrap();
        wait(&mut mcp, &mut receipts, "resumed-page");
        println!("Ingress gate (local fixture={local}), old receipts, controlled idle and fresh MCP resume: PASS");
        std::fs::write(&owner, "").unwrap();
        assert_eq!(mcp.browser_access(BrowserOpen).0, "starting\n");
        let end = Instant::now() + Duration::from_secs(180);
        while mcp.browser_access(BrowserStatus).0 != "failed\n" {
            mcp.reconcile(&mut receipts).unwrap();
            assert!(Instant::now() < end, "failed ingress cleanup");
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(!mcp.instances[0].access_blocks_browser());
        mcp.instances[0].idle_since = Instant::now() - IDLE_LIMIT;
        let end = deadline();
        while !mcp.is_quiescent() {
            mcp.reconcile(&mut receipts).unwrap();
            assert!(Instant::now() < end);
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(NativeProcessEngine::new(Arc::clone(&sessions)).is_quiescent_for_upgrade());
        println!("Invalid recipient cleanup and restored normal idle close: PASS");
        if local {
            std::fs::write(&owner, "ci@example.com").unwrap();
            mcp.execute(&mut receipts, "restart", START, &start, &lease, deadline())
                .unwrap();
            assert_eq!(mcp.browser_access(BrowserOpen).0, "starting\n");
            wait(&mut mcp, &mut receipts, "restart");
            let next_id = mcp.instances[0].active.as_ref().unwrap().instance.clone();
            assert_ne!(id, next_id);
            println!("Previously admitted START completed before manual handoff: PASS");
            let end = Instant::now() + Duration::from_secs(180);
            let next_url = loop {
                mcp.reconcile(&mut receipts).unwrap();
                let status = mcp.browser_access(BrowserStatus).0;
                if let Some(value) = status.strip_prefix("ready ") {
                    break value.trim().to_owned();
                }
                assert!(Instant::now() < end, "second ingress readiness");
                std::thread::sleep(Duration::from_millis(25));
            };
            assert_ne!(url, next_url);
            let access = mcp.instances[0].browser_access.as_mut().unwrap();
            let old_dir = access.directory.clone().unwrap();
            let old_service = access.service.clone().unwrap();
            access.uncertain = true; // inject a lost/unknown cleanup observation.
            assert_eq!(mcp.browser_access(BrowserStatus).0, "unknown\n");
            assert_eq!(
                mcp.execute(
                    &mut receipts,
                    "unknown-blocked",
                    START,
                    &start,
                    &lease,
                    deadline()
                )
                .unwrap()["status"],
                "unavailable"
            );
            builtin_install::disable(&root, device, CHROME_DEVTOOLS.id).unwrap();
            let end = Instant::now() + Duration::from_secs(60);
            while !mcp.is_quiescent() {
                mcp.reconcile(&mut receipts).unwrap();
                assert!(Instant::now() < end, "revoke cleanup");
                std::thread::sleep(Duration::from_millis(25));
            }
            assert!(!old_dir.exists());
            assert!(sessions.get(&old_service).is_some_and(
                |s| s.cleanup == Some(crate::linux_supervisor::CleanupState::Confirmed)
            ));
            assert_eq!(mcp.browser_access(BrowserStatus).0, "closed\n");
            println!(
                "New locator, Unknown admission fence, consent revoke and confirmed cleanup: PASS"
            );
            // Kill only an isolated RCA admission-owner child process, not
            // the running Session Agent. The real supervisor must observe
            // control-pipe HUP; Docker remains a separate owned resource.
            builtin_install::enable(&root, device, CHROME_DEVTOOLS.id).unwrap();
            let mut child = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "native_mcp::tests::abrupt_manual_access_child",
                    "--ignored",
                    "--nocapture",
                ])
                .env("RCA_MANUAL_CRASH_ROOT", &root)
                .stdin(std::process::Stdio::null())
                .spawn()
                .unwrap();
            let end = Instant::now() + Duration::from_secs(180);
            let ready = loop {
                if root.join("manual-crash-ready").exists() {
                    break true;
                }
                if child.try_wait().unwrap().is_some() || Instant::now() >= end {
                    break false;
                }
                std::thread::sleep(Duration::from_millis(50));
            };
            let _ = child.kill();
            assert!(!child.wait().unwrap().success());
            assert!(ready, "isolated manual owner never became ready");
            drop(mcp);
            let restarted = Arc::new(
                ManagedSessions::new(
                    Path::new(&helper),
                    Path::new("/bin/sh"),
                    Duration::from_secs(180),
                )
                .unwrap(),
            );
            let mut recovered = NativeMcp::new(
                Arc::clone(&restarted),
                vec![BuiltinMcpLaunch::Installed {
                    builtin: CHROME_DEVTOOLS,
                    identity_parent: root.clone(),
                    device_id: device.into(),
                }],
                true,
            )
            .unwrap();
            assert_eq!(recovered.browser_access(BrowserStatus).0, "unknown\n");
            assert_eq!(
                recovered
                    .execute(
                        &mut receipts,
                        "recovery-blocked",
                        START,
                        &start,
                        &lease,
                        deadline()
                    )
                    .unwrap()["status"],
                "unavailable"
            );
            assert_eq!(recovered.browser_access(BrowserClose).0, "closing\n");
            let end = Instant::now() + Duration::from_secs(60);
            while recovered.browser_access(BrowserStatus).0 != "closed\n" {
                recovered.reconcile(&mut receipts).unwrap();
                if recovered.browser_access(BrowserStatus).0 == "unknown\n" {
                    // Retry observation only after the earlier process was
                    // reaped; the recovery helper still fences live ingress.
                    std::thread::sleep(Duration::from_millis(250));
                    recovered.browser_access(BrowserClose);
                }
                assert!(
                    Instant::now() < end,
                    "recovery: {:?}",
                    recovered.browser_access(BrowserStatus)
                );
                std::thread::sleep(Duration::from_millis(50));
            }
            assert!(!recovered.instances[0].access_blocks_browser());
            assert!(root
                .join("browser-data/browser-profile.clean-close")
                .exists());
            println!("Abrupt isolated RCA owner process death, real supervisor HUP, persisted manual fence and verified recovery: PASS");
        }
    }

    #[test]
    #[ignore = "child harness for local_browser_access_gate only"]
    fn abrupt_manual_access_child() {
        use crate::upgrade_control::UpgradeCommand::*;
        let Some(root) = std::env::var_os("RCA_MANUAL_CRASH_ROOT") else {
            return;
        };
        let root = std::path::PathBuf::from(root);
        let helper = std::env::var("RCA_NATIVE_SUPERVISOR_BIN").unwrap();
        let sessions = Arc::new(
            ManagedSessions::new(
                Path::new(&helper),
                Path::new("/bin/sh"),
                Duration::from_secs(180),
            )
            .unwrap(),
        );
        let mut mcp = NativeMcp::new(
            sessions,
            vec![BuiltinMcpLaunch::Installed {
                builtin: CHROME_DEVTOOLS,
                identity_parent: root.clone(),
                device_id: "123e4567-e89b-42d3-a456-426614174000".into(),
            }],
            true,
        )
        .unwrap();
        let mut receipts = ReceiptStore::open(&root.join("manual-crash-receipts")).unwrap();
        assert_eq!(mcp.browser_access(BrowserOpen).0, "starting\n");
        let end = Instant::now() + Duration::from_secs(150);
        loop {
            mcp.reconcile(&mut receipts).unwrap();
            if mcp.browser_access(BrowserStatus).0.starts_with("ready ") {
                std::fs::write(root.join("manual-crash-ready"), b"ready").unwrap();
                loop {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
            assert!(Instant::now() < end);
            std::thread::sleep(Duration::from_millis(50));
        }
    }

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
        let mut mcp = NativeMcp::new(
            Arc::clone(&sessions),
            vec![BuiltinMcpLaunch::Fixture {
                builtin: CHROME_DEVTOOLS,
                command: format!("exec python3 -u '{}'", script.display()),
            }],
            false,
        )
        .unwrap();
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
        wait(&mut mcp, &mut receipts, "call");
        mcp.reconcile(&mut receipts).unwrap();
        assert!(mcp.instances[0].active.is_some());
        mcp.instances[0].idle_since = Instant::now() - IDLE_LIMIT;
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
