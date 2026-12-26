//! Native file and managed-session execution with shared durable receipts.
//! The disposable restricted file probe is a separate test-only entry point.
use crate::gate0_probe::{Gate0Probe, ProbeError};
use crate::session::{self, ExecutionRequest, ExecutionResponse, HeartbeatTiming, SessionError};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::Duration;
#[cfg(windows)]
use std::time::Instant;
use thiserror::Error;
use tokio::sync::mpsc::{error::TrySendError, Sender};

#[derive(Debug, Error)]
pub enum DisposableFileError {
    #[error(transparent)]
    Probe(#[from] ProbeError),
    #[error(transparent)]
    Session(#[from] SessionError),
    #[error("disposable file response queue full")]
    Queue,
    #[error("disposable file executor panicked")]
    Panicked,
}

fn execute(
    mut probe: Gate0Probe,
    stop: &Arc<AtomicBool>,
    requests: &Receiver<ExecutionRequest>,
    replies: &Sender<ExecutionResponse>,
) -> Result<(), DisposableFileError> {
    while !stop.load(Ordering::Acquire) {
        let request = match requests.recv_timeout(Duration::from_millis(100)) {
            Ok(request) => request,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        let Some(frame) = request.frame_if_active() else {
            continue;
        };
        // The lease is checked both before the effect and before replying.
        // Once admitted, a write may complete after revocation; its receipt
        // persists, and no reply from an old socket may escape.
        if !request.lease().is_active() {
            continue;
        }
        let result = match probe.handle(frame) {
            Ok(result) => result,
            Err(error) => {
                // This test-only general pump cannot emit a 1008 policy close.
                // Fail the complete disposable session closed; never redial.
                stop.store(true, Ordering::Release);
                return Err(error.into());
            }
        };
        if !request.lease().is_active() {
            continue;
        }
        match replies.try_send(request.response(result)) {
            Ok(()) => {}
            Err(TrySendError::Full(_)) => {
                stop.store(true, Ordering::Release);
                return Err(DisposableFileError::Queue);
            }
            Err(TrySendError::Closed(_)) => break,
        }
    }
    Ok(())
}

/// Only accepts the Gate 0 private `rca-rust-probe-*` root and its fresh
/// `probe.txt`. All general file paths, existing files and Shell are rejected.
/// The SQLite receipt is opened before any network connection is attempted.
pub fn run_disposable_file_session(
    endpoint: &str,
    private_pem: &str,
    device_id: &str,
    probe_root: &Path,
    stop: &Arc<AtomicBool>,
    timing: HeartbeatTiming,
) -> Result<(), DisposableFileError> {
    let probe = Gate0Probe::new(probe_root)?;
    let (request_sender, requests) = sync_channel(4);
    let (reply_sender, mut replies) = tokio::sync::mpsc::channel(4);
    let worker_stop = Arc::clone(stop);
    let worker = std::thread::spawn(move || execute(probe, &worker_stop, &requests, &reply_sender));
    let session = session::maintain_authenticated_transport(
        endpoint,
        private_pem,
        device_id,
        stop,
        &request_sender,
        &mut replies,
        timing,
    );
    stop.store(true, Ordering::Release);
    let executor = worker.join().map_err(|_| DisposableFileError::Panicked)?;
    executor?;
    session?;
    Ok(())
}

// Native file and managed execution used by installed Agents and Session entries.
// The restricted disposable probe above remains an isolated regression fixture.
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
use crate::builtin_mcp::BuiltinMcpLaunch;
#[cfg(target_os = "macos")]
use crate::darwin_managed::InputOutcome as ManagedInputOutcome;
#[cfg(target_os = "macos")]
use crate::darwin_managed::{CleanupState, DarwinManagedSessions as ManagedSessions};
#[cfg(target_os = "linux")]
use crate::linux_managed::InputOutcome as ManagedInputOutcome;
#[cfg(target_os = "linux")]
use crate::linux_managed::LinuxManagedSessions as ManagedSessions;
#[cfg(target_os = "linux")]
use crate::linux_supervisor::CleanupState;
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
use crate::native_mcp::{self, NativeMcp};
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
use crate::native_process::{self, NativeProcessEngine, ProcessRead};
use crate::native_read::{self, ReadCommand};
use crate::native_search::{self, SearchFrame, SearchSessions};
use crate::native_write::{NativeWriteError, NativeWriteExecutor, WriteOutcome};
use crate::receipts::ReceiptError;
#[cfg(unix)]
use crate::upgrade_control::{UpgradeCommand, UpgradeRequest, UpgradeServer};
#[cfg(windows)]
use crate::windows_job::JobCleanup as CleanupState;
#[cfg(windows)]
use crate::windows_managed::InputOutcome as ManagedInputOutcome;
#[cfg(windows)]
use crate::windows_managed::WindowsManagedSessions as ManagedSessions;
#[cfg(windows)]
use crate::windows_upgrade_control::{UpgradeCommand, UpgradeRequest, UpgradeServer};
use serde_json::{json, Value};
use zeroize::Zeroize;

pub(crate) enum NativeFileCommand {
    Read(ReadCommand),
    Search(SearchFrame),
    Mutation {
        request_id: String,
        operation_id: String,
        tool: String,
        arguments: Value,
    },
    Status {
        request_id: String,
        operation_id: String,
    },
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    ProcessRead {
        request_id: String,
        read: ProcessRead,
    },
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    ProcessMutation {
        request_id: String,
        operation_id: String,
        tool: String,
        arguments: Value,
    },
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    McpMutation {
        request_id: String,
        operation_id: String,
        tool: String,
        arguments: Value,
    },
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    McpRead {
        request_id: String,
        arguments: Value,
    },
}

/// Parse the entire authenticated file frame before enqueueing it. Unknown
/// tools are a 1008 policy violation, not an invitation to execute a command.
pub(crate) fn parse_native_file_frame(
    frame: &str,
    wire_bytes: usize,
) -> Result<NativeFileCommand, ()> {
    if frame.len() > wire_bytes {
        return Err(());
    }
    let message: Value = serde_json::from_str(frame).map_err(|_| ())?;
    let object = message.as_object().ok_or(())?;
    if object.get("kind").and_then(Value::as_str) == Some("read") {
        if let Some(search) = native_search::parse_frame(object) {
            return search.map(NativeFileCommand::Search);
        }
        return native_read::parse_read_frame_with_limit(frame, wire_bytes)
            .map(NativeFileCommand::Read)
            .map_err(|_| ());
    }
    if object.len() != 5 || object.get("kind").and_then(Value::as_str) != Some("operation") {
        return Err(());
    }
    let request_id = object.get("request_id").and_then(Value::as_str).ok_or(())?;
    if !crate::identity::valid_device_id(request_id) {
        return Err(());
    }
    let operation_id = object
        .get("operation_id")
        .and_then(Value::as_str)
        .ok_or(())?;
    if !crate::receipts::valid_id(operation_id) {
        return Err(());
    }
    let tool = object.get("tool").and_then(Value::as_str).ok_or(())?;
    let arguments = object.get("arguments").ok_or(())?;
    match tool {
        "write_file" if crate::native_write::valid_write_args(arguments) => {
            Ok(NativeFileCommand::Mutation {
                request_id: request_id.to_owned(),
                operation_id: operation_id.to_owned(),
                tool: tool.to_owned(),
                arguments: arguments.clone(),
            })
        }
        "create_directory" | "delete_file" if crate::native_write::valid_path_args(arguments) => {
            Ok(NativeFileCommand::Mutation {
                request_id: request_id.to_owned(),
                operation_id: operation_id.to_owned(),
                tool: tool.to_owned(),
                arguments: arguments.clone(),
            })
        }
        "edit_block" if crate::native_write::valid_edit_args(arguments) => {
            Ok(NativeFileCommand::Mutation {
                request_id: request_id.to_owned(),
                operation_id: operation_id.to_owned(),
                tool: tool.to_owned(),
                arguments: arguments.clone(),
            })
        }
        "move_file" if crate::native_write::valid_move_args(arguments) => {
            Ok(NativeFileCommand::Mutation {
                request_id: request_id.to_owned(),
                operation_id: operation_id.to_owned(),
                tool: tool.to_owned(),
                arguments: arguments.clone(),
            })
        }
        "get_operation_status"
            if arguments.as_object().is_some_and(|args| {
                args.len() == 1
                    && args.get("operation_id").and_then(Value::as_str) == Some(operation_id)
            }) =>
        {
            Ok(NativeFileCommand::Status {
                request_id: request_id.to_owned(),
                operation_id: operation_id.to_owned(),
            })
        }
        _ => Err(()),
    }
}

/// The extended policy admits process frames only in an explicit platform
/// managed runtime. The file-only policy does not admit these frames.
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub(crate) fn parse_native_managed_frame(
    frame: &str,
    wire_bytes: usize,
) -> Result<NativeFileCommand, ()> {
    if let Ok(file) = parse_native_file_frame(frame, wire_bytes) {
        return Ok(file);
    }
    if frame.len() > wire_bytes {
        return Err(());
    }
    let message: Value = serde_json::from_str(frame).map_err(|_| ())?;
    let object = message.as_object().ok_or(())?;
    let kind = object.get("kind").and_then(Value::as_str).ok_or(())?;
    let request_id = object.get("request_id").and_then(Value::as_str).ok_or(())?;
    if !crate::identity::valid_device_id(request_id) {
        return Err(());
    }
    let tool = object.get("tool").and_then(Value::as_str).ok_or(())?;
    let arguments = object.get("arguments").ok_or(())?;
    if kind == "read" && object.len() == 4 {
        if native_mcp::valid_result_read(tool, arguments, wire_bytes) {
            return Ok(NativeFileCommand::McpRead {
                request_id: request_id.into(),
                arguments: arguments.clone(),
            });
        }
        let read = native_process::parse_process_read(tool, arguments).ok_or(())?;
        return Ok(NativeFileCommand::ProcessRead {
            request_id: request_id.to_owned(),
            read,
        });
    }
    if kind == "operation" && object.len() == 5 {
        let operation_id = object
            .get("operation_id")
            .and_then(Value::as_str)
            .ok_or(())?;
        if !crate::receipts::valid_id(operation_id) {
            return Err(());
        }
        if native_mcp::valid_operation(tool, arguments) {
            return Ok(NativeFileCommand::McpMutation {
                request_id: request_id.into(),
                operation_id: operation_id.into(),
                tool: tool.into(),
                arguments: arguments.clone(),
            });
        }
        if native_process::parse_process_mutation(tool, arguments).is_none() {
            return Err(());
        }
        return Ok(NativeFileCommand::ProcessMutation {
            request_id: request_id.to_owned(),
            operation_id: operation_id.to_owned(),
            tool: tool.to_owned(),
            arguments: arguments.clone(),
        });
    }
    Err(())
}

#[derive(Debug, Error)]
pub enum NativeFileError {
    #[error(transparent)]
    Session(#[from] SessionError),
    #[error(transparent)]
    Write(#[from] NativeWriteError),
    #[error("unexpected authenticated file frame")]
    Policy,
    #[error("native file executor panicked")]
    Panicked,
    #[cfg(any(unix, windows))]
    #[error("owner-local upgrade control unavailable")]
    UpgradeUnavailable,
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    #[error("native managed-session cleanup remains uncertain")]
    CleanupUncertain,
}

impl NativeFileError {
    pub fn diagnostic_event(&self) -> &'static str {
        match self {
            Self::Session(error) => error.diagnostic_event(),
            Self::Write(NativeWriteError::Receipt(error)) => error.diagnostic(),
            Self::Write(_) | Self::Panicked => "execution_unavailable",
            Self::Policy => "connection_protocol_unavailable",
            #[cfg(any(unix, windows))]
            Self::UpgradeUnavailable => "upgrade_control_unavailable",
            #[cfg(any(target_os = "linux", target_os = "macos", windows))]
            Self::CleanupUncertain => "cleanup_uncertain",
        }
    }
}

struct LocalControl {
    requests: Receiver<UpgradeRequest>,
    idle_attempt: Option<crate::session_enrollment::SessionPhysicalAttempt>,
    previous_scope_empty: bool,
    #[cfg(any(unix, windows))]
    connected: Arc<AtomicBool>,
}

// Keep each platform-owned queue explicit; combining them would obscure their distinct lifetimes.
#[allow(clippy::too_many_arguments)]
fn execute_native_file(
    mut writes: NativeWriteExecutor,
    #[cfg(any(target_os = "linux", target_os = "macos", windows))] managed: Option<
        Arc<ManagedSessions>,
    >,
    #[cfg(any(target_os = "linux", target_os = "macos", windows))] cleanup_ready: Option<
        Receiver<()>,
    >,
    #[cfg(any(target_os = "linux", target_os = "macos", windows))] builtin_mcp: Option<
        Vec<BuiltinMcpLaunch>,
    >,
    #[cfg(any(unix, windows))] local_control: Option<LocalControl>,
    stop: &Arc<AtomicBool>,
    requests: &Receiver<ExecutionRequest>,
    #[cfg(any(target_os = "linux", target_os = "macos", windows))] secure_requests: Option<
        &Receiver<session::SecureInputRequest>,
    >,
    replies: &Sender<ExecutionResponse>,
) -> Result<(), NativeFileError> {
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    let mut processes = managed.map(NativeProcessEngine::new);
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    let mut mcp = match (builtin_mcp, processes.as_ref()) {
        (Some(launches), Some(process)) => Some(
            NativeMcp::new(
                Arc::clone(&process.sessions),
                launches,
                local_control
                    .as_ref()
                    .is_some_and(|c| c.idle_attempt.is_some()),
            )
            .ok_or(NativeFileError::Policy)?,
        ),
        _ => None,
    };
    #[cfg(any(unix, windows))]
    let mut upgrade_frozen = false;
    #[cfg(target_os = "linux")]
    let mut drain_requested = false;
    // Explicit Windows manual-upgrade drain has bounded unverified admission.
    #[cfg(windows)]
    let mut manual_upgrade_frozen = false;
    #[cfg(windows)]
    let mut manual_drain_deadline: Option<Instant> = None;
    #[cfg(windows)]
    let mut manual_drain_requested = false;
    #[cfg(windows)]
    let mut pending_secure = None;
    if let Some(control) = local_control.as_ref().filter(|c| c.idle_attempt.is_some()) {
        if let Err(error) = writes
            .receipt_store_mut()
            .enable_session_activity(control.previous_scope_empty)
        {
            writes.isolate(&error)?;
            writes.receipt_store_mut().session_activity =
                Some(crate::session_idle::Activity::default());
        }
    }
    let mut searches = SearchSessions::with_boundary(writes.boundary().clone());
    let result = (|| -> Result<(), NativeFileError> {
        while !stop.load(Ordering::Acquire) {
            #[cfg(windows)]
            {
                if manual_drain_deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                    manual_upgrade_frozen = false;
                    upgrade_frozen = false;
                    manual_drain_deadline = None;
                    manual_drain_requested = false;
                }
                if manual_drain_requested {
                    manual_drain_requested = false;
                    if manual_upgrade_frozen && upgrade_frozen {
                        if let Some(mcp) = mcp.as_mut() {
                            mcp.drain_idle_owned();
                        }
                    }
                }
            }
            // Secure Input has its own bounded queue and bypasses generic operations and receipts.
            #[cfg(any(target_os = "linux", target_os = "macos", windows))]
            if let Some(queue) = secure_requests {
                #[cfg(windows)]
                let secure = pending_secure.take().or_else(|| queue.try_recv().ok());
                #[cfg(not(windows))]
                let secure = queue.try_recv().ok();
                if let Some(mut secure) = secure {
                    if !secure.lease().is_active() {
                        continue;
                    }
                    let secure_lease = secure.lease().clone();
                    let session_frozen = upgrade_frozen
                        && local_control
                            .as_ref()
                            .is_some_and(|c| c.idle_attempt.is_some());
                    #[cfg(windows)]
                    let session_frozen = session_frozen || manual_upgrade_frozen;
                    let response = if session_frozen {
                        match secure.command_mut() {
                            crate::secure_input::SecureInputCommand::Prepare { id, .. } => {
                                json!({"kind":"secure_input_prepare_result","preflight_id":id,"status":"failed","error_code":"process_unavailable"})
                            }
                            crate::secure_input::SecureInputCommand::Submit { id, .. } => {
                                json!({"kind":"secure_input_result","request_id":id,"status":"failed","error_code":"target_not_accessible"})
                            }
                        }
                    } else {
                        match secure.command_mut() {
                            crate::secure_input::SecureInputCommand::Prepare { id, target } => {
                                match target {
                                    crate::secure_input::SecureInputTarget::TaskProcess {
                                        session_id,
                                        ..
                                    }
                                    | crate::secure_input::SecureInputTarget::TaskForm {
                                        session_id,
                                        ..
                                    } => {
                                        if processes.as_ref().is_some_and(|engine| {
                                            engine.sessions.secure_input_ready(session_id)
                                        }) {
                                            json!({"kind":"secure_input_prepare_result","preflight_id":id,"status":"ready"})
                                        } else {
                                            json!({"kind":"secure_input_prepare_result","preflight_id":id,"status":"failed","error_code":"process_unavailable"})
                                        }
                                    }
                                    _ => match crate::secure_input::prepare(target, || {
                                        !secure_lease.is_active()
                                    }) {
                                        Ok(provider_principal) => {
                                            json!({"kind":"secure_input_prepare_result","preflight_id":id,"status":"ready","provider_principal":provider_principal})
                                        }
                                        Err(error_code) => {
                                            json!({"kind":"secure_input_prepare_result","preflight_id":id,"status":"failed","error_code":error_code})
                                        }
                                    },
                                }
                            }
                            crate::secure_input::SecureInputCommand::Submit {
                                id,
                                target,
                                principal,
                                secret,
                            } => {
                                let request_id = id.clone();
                                if !secure_lease.queue_response(replies, json!({"kind":"secure_input_ack","request_id":request_id,"status":"accepted"}).to_string())?
                                    || !secure_lease.queue_response(replies, json!({"kind":"secure_input_progress","request_id":request_id,"status":"running"}).to_string())?
                                    || !secure_lease.is_active()
                                {
                                    continue;
                                }
                                let mut secret = std::mem::take(secret);
                                let (status, error_code) = match target {
                                    crate::secure_input::SecureInputTarget::TaskProcess {
                                        session_id,
                                        ..
                                    }
                                    | crate::secure_input::SecureInputTarget::TaskForm {
                                        session_id,
                                        ..
                                    } => {
                                        let mut input = zeroize::Zeroizing::new(
                                            String::with_capacity(secret.len() + 1),
                                        );
                                        input.push_str(&secret);
                                        secret.zeroize();
                                        input.push('\n');
                                        let outcome = processes
                                            .as_ref()
                                            .map(|engine| {
                                                engine
                                                    .sessions
                                                    .write_secure_input(session_id.as_str(), &input)
                                            })
                                            .unwrap_or(ManagedInputOutcome::NotFound);
                                        match outcome {
                                            ManagedInputOutcome::Completed => ("succeeded", None),
                                            ManagedInputOutcome::Failed => {
                                                ("failed", Some("target_not_accessible"))
                                            }
                                            ManagedInputOutcome::Unknown => {
                                                ("unknown", Some("execution_interrupted"))
                                            }
                                            ManagedInputOutcome::NotFound => {
                                                ("failed", Some("target_not_accessible"))
                                            }
                                        }
                                    }
                                    provider_target => {
                                        let outcome = crate::secure_input::execute(
                                            provider_target,
                                            principal,
                                            secret,
                                            || !secure_lease.is_active(),
                                        );
                                        (outcome.status, outcome.error_code)
                                    }
                                };
                                let mut result = json!({"kind":"secure_input_result","request_id":request_id,"status":status});
                                if let Some(code) = error_code {
                                    result["error_code"] = json!(code);
                                }
                                result
                            }
                        }
                    };
                    secure_lease.queue_response(replies, response.to_string())?;
                    continue;
                }
            }
            #[cfg(target_os = "linux")]
            if drain_requested {
                drain_requested = false;
                if upgrade_frozen {
                    if let Some(mcp) = mcp.as_mut() {
                        mcp.drain_browser();
                    }
                }
            }
            // Expire idle cursors even if the Owner never sends another request.
            searches.expire();
            #[cfg(any(target_os = "linux", target_os = "macos", windows))]
            if let Some(process) = processes.as_mut() {
                if writes.available() {
                    if let Err(error) = process.reconcile(writes.receipt_store_mut()) {
                        writes.isolate(&error)?;
                    }
                }
            }
            #[cfg(any(target_os = "linux", target_os = "macos", windows))]
            if let Some(mcp) = mcp.as_mut() {
                if writes.available() {
                    if let Err(error) = mcp.reconcile(writes.receipt_store_mut()) {
                        mcp.cancel();
                        writes.isolate(&error)?;
                    }
                } else {
                    mcp.cancel();
                }
            }
            // For Session idle admission, inspect work already queued before
            // deciding to freeze. The same executor owns the subsequent gate;
            // newly arriving requests can never execute while it is frozen.
            let pending = if local_control
                .as_ref()
                .is_some_and(|c| c.idle_attempt.is_some())
            {
                requests.try_recv().ok()
            } else {
                None
            };
            #[cfg(windows)]
            let mut pending = pending;
            #[cfg(any(unix, windows))]
            if let Some(control) = local_control.as_ref() {
                while let Ok(request) = control.requests.try_recv() {
                    let healthy = writes.available() && !stop.load(Ordering::Acquire);
                    let quiescent = processes
                        .as_ref()
                        .is_some_and(NativeProcessEngine::is_quiescent_for_upgrade)
                        && mcp.as_ref().is_none_or(NativeMcp::is_quiescent);
                    #[cfg(target_os = "linux")]
                    let session_idle = quiescent
                        || mcp
                            .as_ref()
                            .and_then(NativeMcp::idle_browser_processes)
                            .is_some_and(|ids| {
                                processes
                                    .as_ref()
                                    .is_some_and(|p| p.is_quiescent_excluding(&ids))
                            });
                    #[cfg(all(unix, not(target_os = "linux")))]
                    let session_idle = quiescent;
                    let previously_frozen = upgrade_frozen;
                    let answer: String = match request.command {
                        UpgradeCommand::Freeze
                            if !upgrade_frozen && healthy && quiescent && pending.is_none() =>
                        {
                            upgrade_frozen = true;
                            "ready\n".into()
                        }
                        UpgradeCommand::Freeze => "busy\n".into(),
                        #[cfg(windows)]
                        UpgradeCommand::DrainCapability => "ready\n".into(),
                        #[cfg(windows)]
                        UpgradeCommand::Drain => {
                            // Inspect already-admitted ordinary/Secure Input
                            // work without dropping either request.
                            pending = pending.or_else(|| requests.try_recv().ok());
                            pending_secure = pending_secure.or_else(|| {
                                secure_requests.and_then(|queue| queue.try_recv().ok())
                            });
                            if upgrade_frozen
                                || control.idle_attempt.is_some()
                                || !healthy
                                || pending.is_some()
                                || pending_secure.is_some()
                            {
                                "busy\n".into()
                            } else if quiescent
                                || mcp
                                    .as_ref()
                                    .and_then(NativeMcp::idle_owned_processes)
                                    .is_some_and(|ids| {
                                        processes.as_ref().is_some_and(|engine| {
                                            engine.is_quiescent_excluding(&ids)
                                        })
                                    })
                            {
                                upgrade_frozen = true;
                                manual_upgrade_frozen = true;
                                manual_drain_deadline =
                                    Some(Instant::now() + Duration::from_secs(45));
                                manual_drain_requested = !quiescent;
                                if quiescent {
                                    "ready\n".into()
                                } else {
                                    "draining\n".into()
                                }
                            } else {
                                "busy\n".into()
                            }
                        }
                        #[cfg(windows)]
                        UpgradeCommand::DrainStatus => {
                            // Progress is read-only. Even a ready response must
                            // not commit a freeze until the caller sends the
                            // existing VerifyFrozen cutover confirmation.
                            if !manual_upgrade_frozen || !healthy {
                                "busy\n".into()
                            } else if quiescent {
                                "ready\n".into()
                            } else {
                                "draining\n".into()
                            }
                        }
                        UpgradeCommand::VerifyFrozen if upgrade_frozen && healthy && quiescent => {
                            "ready\n".into()
                        }
                        UpgradeCommand::VerifyFrozen => "busy\n".into(),
                        #[cfg(any(unix, windows))]
                        UpgradeCommand::VerifyOnline => {
                            if healthy
                                && control.idle_attempt.is_none()
                                && control.connected.load(Ordering::Acquire)
                            {
                                "ready\n".into()
                            } else {
                                "busy\n".into()
                            }
                        }
                        #[cfg(target_os = "linux")]
                        UpgradeCommand::SnapshotFreeze => {
                            if control.idle_attempt.is_none()
                                || mcp.is_none()
                                || !healthy
                                || pending.is_some()
                            {
                                "busy\n".into()
                            } else if quiescent {
                                upgrade_frozen = true;
                                "ready\n".into()
                            } else if mcp
                                .as_ref()
                                .and_then(NativeMcp::drainable_browser)
                                .is_some_and(|id| {
                                    processes
                                        .as_ref()
                                        .is_some_and(|engine| engine.is_quiescent_except(Some(id)))
                                })
                            {
                                upgrade_frozen = true;
                                drain_requested = true;
                                "draining\n".into()
                            } else if upgrade_frozen {
                                // The previously admitted drain may still be
                                // settling its process/close marker.
                                "draining\n".into()
                            } else {
                                "busy\n".into()
                            }
                        }
                        UpgradeCommand::Release => {
                            upgrade_frozen = false;
                            #[cfg(target_os = "linux")]
                            {
                                drain_requested = false;
                            }
                            #[cfg(windows)]
                            {
                                manual_upgrade_frozen = false;
                                manual_drain_deadline = None;
                                manual_drain_requested = false;
                            }
                            "released\n".into()
                        }
                        #[cfg(unix)]
                        UpgradeCommand::IdleStatus | UpgradeCommand::IdleFreeze => {
                            let snapshot = control.idle_attempt.as_ref().and_then(|attempt| {
                                writes.receipt_store_mut().session_activity.as_mut().map(
                                    |activity| {
                                        activity.snapshot(
                                            attempt,
                                            healthy,
                                            !session_idle || pending.is_some(),
                                        )
                                    },
                                )
                            });
                            if request.command == UpgradeCommand::IdleStatus {
                                snapshot.map(|(_, frame)| frame).unwrap_or_default()
                            } else if !upgrade_frozen
                                && quiescent
                                && snapshot.is_some_and(|(idle, _)| idle)
                            {
                                upgrade_frozen = true;
                                "ready\n".into()
                            } else {
                                "busy\n".into()
                            }
                        }
                    };
                    // A timed-out caller must not leave an unacknowledged new freeze.
                    #[cfg(windows)]
                    let verified_drain = manual_upgrade_frozen
                        && request.command == UpgradeCommand::VerifyFrozen
                        && answer == "ready\n";
                    if request.reply.send(answer).is_err() {
                        if !previously_frozen {
                            upgrade_frozen = previously_frozen;
                            #[cfg(windows)]
                            {
                                manual_upgrade_frozen = false;
                                manual_drain_deadline = None;
                                manual_drain_requested = false;
                            }
                        }
                    } else {
                        #[cfg(windows)]
                        if verified_drain {
                            // Existing verified freeze now owns the cutover;
                            // the drain-progress deadline no longer applies.
                            manual_drain_deadline = None;
                        }
                    }
                }
            }
            let request = match pending
                .map(Ok)
                .unwrap_or_else(|| requests.recv_timeout(Duration::from_millis(100)))
            {
                Ok(request) => request,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => break,
            };
            let Some(frame) = request.frame_if_active() else {
                continue;
            };
            #[cfg(any(target_os = "linux", target_os = "macos", windows))]
            let command = if processes.is_some() {
                parse_native_managed_frame(frame, request.wire_bytes())
            } else {
                parse_native_file_frame(frame, request.wire_bytes())
            }
            .map_err(|_| NativeFileError::Policy)?;
            #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
            let command = parse_native_file_frame(frame, request.wire_bytes())
                .map_err(|_| NativeFileError::Policy)?;
            if !request.lease().is_active() {
                continue;
            }
            #[cfg(any(unix, windows))]
            if upgrade_frozen {
                // Match the existing Node WSS envelopes without effect or receipt
                // admission. A frozen read is a failed read_result; a frozen
                // mutation/status query is an unavailable operation_result.
                let frame: Value =
                    serde_json::from_str(frame).map_err(|_| NativeFileError::Policy)?;
                let id = frame["request_id"]
                    .as_str()
                    .ok_or(NativeFileError::Policy)?;
                let response = if frame["kind"] == "read" {
                    json!({"kind":"read_result","request_id":id,"status":"failed"})
                } else {
                    let operation_id = frame["operation_id"]
                        .as_str()
                        .ok_or(NativeFileError::Policy)?;
                    json!({"kind":"operation_result","request_id":id,
                    "result":{"operation_id":operation_id,"status":"unavailable"}})
                };
                request
                    .lease()
                    .queue_response(replies, response.to_string())?;
                continue;
            }
            let response = match command {
                NativeFileCommand::Read(read) => native_read::execute_read_frame_guarded(
                    &read,
                    Some(writes.boundary()),
                    request.wire_bytes(),
                ),
                NativeFileCommand::Search(search) => searches.execute_scoped_with_limit(
                    &search,
                    request.lease(),
                    request.reply_deadline(),
                    request.wire_bytes(),
                ),
                NativeFileCommand::Mutation {
                    request_id,
                    operation_id,
                    tool,
                    arguments,
                } => {
                    let result = match tool.as_str() {
                        "write_file" => {
                            writes.write_file_with_lease(&operation_id, &arguments, || {
                                request.lease().is_active()
                            })
                        }
                        "create_directory" => {
                            writes.create_directory_with_lease(&operation_id, &arguments, || {
                                request.lease().is_active()
                            })
                        }
                        "delete_file" => {
                            writes.delete_file_with_lease(&operation_id, &arguments, || {
                                request.lease().is_active()
                            })
                        }
                        "edit_block" => {
                            writes.edit_block_with_lease(&operation_id, &arguments, || {
                                request.lease().is_active()
                            })
                        }
                        "move_file" => {
                            writes.move_file_with_lease(&operation_id, &arguments, || {
                                request.lease().is_active()
                            })
                        }
                        _ => return Err(NativeFileError::Policy),
                    };
                    let outcome = match result {
                        Ok(outcome) => outcome,
                        Err(NativeWriteError::LeaseRevoked) => continue,
                        Err(NativeWriteError::Receipt(error)) => {
                            writes.isolate(&error)?;
                            WriteOutcome {
                                state: if matches!(error, ReceiptError::AfterEffect(_)) {
                                    "unknown"
                                } else {
                                    "unavailable"
                                },
                                receipt: None,
                            }
                        }
                        Err(error) => return Err(error.into()),
                    };
                    json!({"kind":"operation_result","request_id":request_id,
                    "result":{"operation_id":operation_id,"status":outcome.state,"receipt":outcome.receipt}}).to_string()
                }
                #[cfg(any(target_os = "linux", target_os = "macos", windows))]
                NativeFileCommand::ProcessRead { request_id, read } => {
                    native_process::execute_process_read_with_limit(
                        &processes.as_ref().ok_or(NativeFileError::Policy)?.sessions,
                        &request_id,
                        &read,
                        request.wire_bytes(),
                    )
                }
                #[cfg(any(target_os = "linux", target_os = "macos", windows))]
                NativeFileCommand::ProcessMutation {
                    request_id,
                    operation_id,
                    tool,
                    arguments,
                } => {
                    let result = processes
                        .as_mut()
                        .ok_or(NativeFileError::Policy)?
                        .execute_before(
                            writes.receipt_store_mut(),
                            &operation_id,
                            &tool,
                            &arguments,
                            || request.lease().is_active(),
                            request.reply_deadline(),
                        );
                    let outcome = match result {
                        Ok(outcome) => outcome,
                        Err(error) => {
                            writes.isolate(&error)?;
                            let uncertain = matches!(error, ReceiptError::AfterEffect(_))
                                || processes
                                    .as_ref()
                                    .ok_or(NativeFileError::Policy)?
                                    .emergency_stop(&tool, &arguments, request.lease().is_active());
                            native_process::ProcessOutcome {
                                state: if uncertain { "unknown" } else { "unavailable" },
                                receipt: None,
                                session_id: None,
                            }
                        }
                    };
                    json!({"kind":"operation_result", "request_id":request_id,
                    "result":{"operation_id":operation_id, "status":outcome.state,
                        "session_id":outcome.session_id, "receipt":outcome.receipt}})
                    .to_string()
                }
                #[cfg(any(target_os = "linux", target_os = "macos", windows))]
                NativeFileCommand::McpMutation {
                    request_id,
                    operation_id,
                    tool,
                    arguments,
                } => {
                    let outcome = if let Some(mcp) = mcp.as_mut().filter(|_| writes.available()) {
                        match mcp.execute(
                            writes.receipt_store_mut(),
                            &operation_id,
                            &tool,
                            &arguments,
                            request.lease(),
                            request.reply_deadline(),
                        ) {
                            Ok(result) => result,
                            Err(error) => {
                                mcp.cancel();
                                writes.isolate(&error)?;
                                native_mcp::operation_result(
                                    &operation_id,
                                    if matches!(error, ReceiptError::AfterEffect(_)) {
                                        "unknown"
                                    } else {
                                        "unavailable"
                                    },
                                    None,
                                )
                            }
                        }
                    } else {
                        native_mcp::operation_result(&operation_id, "unavailable", None)
                    };
                    json!({"kind":"operation_result","request_id":request_id,"result":outcome})
                        .to_string()
                }
                #[cfg(any(target_os = "linux", target_os = "macos", windows))]
                NativeFileCommand::McpRead {
                    request_id,
                    arguments,
                } => {
                    let result = if let Some(mcp) = mcp.as_mut().filter(|_| writes.available()) {
                        match mcp.result(writes.receipt_store_mut(), &arguments) {
                            Ok(value) => Some(value),
                            Err(error) => {
                                mcp.cancel();
                                writes.isolate(&error)?;
                                None
                            }
                        }
                    } else {
                        None
                    };
                    match result {
                        Some(value) if arguments.get("offset").is_none() => json!({"kind":"read_result","request_id":request_id,"status":"completed","result":value}).to_string(),
                        Some(value)=>json!({"kind":"read_result","request_id":request_id,"status":"completed","text":value.to_string()}).to_string(),
                        None=>json!({"kind":"read_result","request_id":request_id,"status":"failed"}).to_string(),
                    }
                }
                NativeFileCommand::Status {
                    request_id,
                    operation_id,
                } => {
                    let (receipt, unavailable) = match writes.get_receipt(&operation_id) {
                        Ok(receipt) => (receipt, false),
                        Err(NativeWriteError::Receipt(error)) => {
                            writes.isolate(&error)?;
                            (None, true)
                        }
                        Err(error) => return Err(error.into()),
                    };
                    let status = if unavailable {
                        "unavailable"
                    } else {
                        receipt.as_ref().map_or("not_found", |r| r.state.as_str())
                    };
                    json!({"kind":"operation_result","request_id":request_id,
                    "result":{"operation_id":operation_id,"status":status,"receipt":receipt}})
                    .to_string()
                }
            };
            if let Some(activity) = writes.receipt_store_mut().session_activity.as_mut() {
                // Read and search completion are activity; observation-only
                // list_sessions, output and receipt queries are not.
                let input: Value =
                    serde_json::from_str(frame).map_err(|_| NativeFileError::Policy)?;
                let result: Value =
                    serde_json::from_str(&response).map_err(|_| NativeFileError::Policy)?;
                if (result["status"] == "completed" || result["error"] == "result_too_large")
                    && matches!(
                        input["tool"].as_str(),
                        Some(
                            "read_file"
                                | "read_multiple_files"
                                | "list_directory"
                                | "get_file_info"
                                | "start_search"
                                | "get_more_search_results"
                        )
                    )
                {
                    activity.touch();
                }
                if input["tool"] != "get_operation_status"
                    && result["result"]["status"] == "unknown"
                {
                    activity.mark_unknown();
                }
            }
            if !request.lease().is_active() {
                continue;
            }
            request.lease().queue_response(replies, response)?;
        }
        Ok(())
    })();
    // All error exits stop transport before waiting for managed cleanup.
    // Keep the SQLite owner alive through that barrier, including faults.
    stop.store(true, Ordering::Release);
    drop(searches);
    // Do not close the one SQLite receipt owner until native group cleanup has
    // finished. A stop flag alone does not prove the OS-owned job has exited.
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    if let Some(ready) = cleanup_ready {
        let _ = ready.recv();
    }
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    if let Some(process) = processes.as_mut() {
        if writes.available() {
            if let Err(error) = process.reconcile(writes.receipt_store_mut()) {
                writes.isolate(&error)?;
            }
        }
    }
    #[cfg(any(target_os = "linux", target_os = "macos", windows))]
    if let Some(mcp) = mcp.as_mut() {
        if writes.available() {
            if let Err(error) = mcp.settle_shutdown(writes.receipt_store_mut()) {
                writes.isolate(&error)?;
            }
        }
    }
    result
}

/// A non-installable file runtime: receipt exclusivity is obtained before
/// signed WSS admission. Native file reads, bounded in-memory search,
/// write_file, create_directory, delete_file, move_file, edit_block and receipt
/// lookup are admitted; Shell/sessions/install/upgrade are rejected with 1008.
pub fn run_native_file_session(
    endpoint: &str,
    private_pem: &str,
    device_id: &str,
    receipt_directory: &Path,
    stop: &Arc<AtomicBool>,
    timing: HeartbeatTiming,
) -> Result<(), NativeFileError> {
    let writes = NativeWriteExecutor::open_runtime(receipt_directory, None)?;
    let (request_sender, requests) = sync_channel(4);
    let (reply_sender, mut replies) = tokio::sync::mpsc::channel(4);
    let worker_stop = Arc::clone(stop);
    let worker = std::thread::spawn(move || {
        let result = execute_native_file(
            writes,
            #[cfg(any(target_os = "linux", target_os = "macos", windows))]
            None,
            #[cfg(any(target_os = "linux", target_os = "macos", windows))]
            None,
            #[cfg(any(target_os = "linux", target_os = "macos", windows))]
            None,
            #[cfg(any(unix, windows))]
            None,
            &worker_stop,
            &requests,
            #[cfg(any(target_os = "linux", target_os = "macos", windows))]
            None,
            &reply_sender,
        );
        if result.is_err() {
            worker_stop.store(true, Ordering::Release);
        }
        result
    });
    let session = session::maintain_native_file_transport(
        endpoint,
        private_pem,
        device_id,
        stop,
        &request_sender,
        &mut replies,
        timing,
    );
    stop.store(true, Ordering::Release);
    let executor = worker.join().map_err(|_| NativeFileError::Panicked)?;
    executor?;
    session?;
    Ok(())
}

/// Managed session on Linux/macOS/Windows: one SQLite receipt owner serves
/// both file and process mutations, using platform-owned process isolation.
/// The caller supplies the authorized identity and endpoint.
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub fn run_native_managed_session(
    endpoint: &str,
    private_pem: &str,
    device_id: &str,
    receipt_directory: &Path,
    managed: Arc<ManagedSessions>,
    stop: &Arc<AtomicBool>,
    timing: HeartbeatTiming,
) -> Result<(), NativeFileError> {
    run_native_managed_session_inner(
        endpoint,
        private_pem,
        device_id,
        receipt_directory,
        managed,
        stop,
        ManagedRunOptions {
            builtin_mcp: None,
            timing,
            upgrade_key: None,
            idle_attempt: None,
            on_connected: None,
            on_disconnected: None,
            on_diagnostic: None,
        },
    )
}

/// Internal opt-in seam. The local caller supplies the trusted launch
/// command after its owner/installation checks; never accept it from WSS.
/// The installed Standard entrypoints prepare their curated entries through the upgrade-aware path.
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub struct BuiltinMcpRuntimeOptions {
    pub timing: HeartbeatTiming,
    pub launches: Vec<BuiltinMcpLaunch>,
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub fn run_native_managed_session_with_builtin_mcp(
    endpoint: &str,
    private_pem: &str,
    device_id: &str,
    receipt_directory: &Path,
    managed: Arc<ManagedSessions>,
    stop: &Arc<AtomicBool>,
    options: BuiltinMcpRuntimeOptions,
) -> Result<(), NativeFileError> {
    run_native_managed_session_inner(
        endpoint,
        private_pem,
        device_id,
        receipt_directory,
        managed,
        stop,
        ManagedRunOptions {
            builtin_mcp: Some(options.launches),
            timing: options.timing,
            upgrade_key: None,
            idle_attempt: None,
            on_connected: None,
            on_disconnected: None,
            on_diagnostic: None,
        },
    )
}

/// Candidate path with the Node installer's exact owner-local upgrade IPC.
#[cfg(any(unix, windows))]
pub fn run_native_managed_session_with_upgrade(
    endpoint: &str,
    private_pem: &str,
    device_id: &str,
    receipt_directory: &Path,
    managed: Arc<ManagedSessions>,
    stop: &Arc<AtomicBool>,
    upgrade: UpgradeRuntimeOptions<'_>,
) -> Result<(), NativeFileError> {
    run_native_managed_session_inner(
        endpoint,
        private_pem,
        device_id,
        receipt_directory,
        managed,
        stop,
        ManagedRunOptions {
            builtin_mcp: upgrade
                .key_path
                .parent()
                .map(|parent| crate::builtin_install::installed_launches(parent, device_id)),
            timing: HeartbeatTiming::default(),
            upgrade_key: Some(upgrade.key_path),
            idle_attempt: None,
            on_connected: upgrade.on_connected,
            on_disconnected: upgrade.on_disconnected,
            on_diagnostic: upgrade.on_diagnostic,
        },
    )
}

/// Verified GitHub Ubuntu Session: same owner-local IPC and execution owner.
#[cfg(target_os = "linux")]
pub fn run_native_session_with_idle(
    endpoint: &str,
    private_pem: &str,
    device_id: &str,
    receipt_directory: &Path,
    managed: Arc<ManagedSessions>,
    stop: &Arc<AtomicBool>,
    identity: (
        &Path,
        crate::session_enrollment::SessionPhysicalAttempt,
        bool,
    ),
) -> Result<(), NativeFileError> {
    let attempt = identity.1.clone();
    let on_diagnostic: session::DiagnosticSink = Arc::new(move |event| {
        crate::session_runner::record_session_diagnostic(&attempt, event);
    });
    let connected = Arc::clone(&on_diagnostic);
    let disconnected = Arc::clone(&on_diagnostic);
    run_native_managed_session_inner(
        endpoint,
        private_pem,
        device_id,
        receipt_directory,
        managed,
        stop,
        ManagedRunOptions {
            // The verified Session uses the same release-curated, on-demand
            // launch policy as a permanent device without losing its idle IPC.
            builtin_mcp: if identity.2 {
                identity
                    .0
                    .parent()
                    .map(|parent| crate::builtin_install::installed_launches(parent, device_id))
            } else {
                None
            },
            timing: HeartbeatTiming::default(),
            upgrade_key: Some(identity.0),
            idle_attempt: Some(identity.1),
            on_connected: Some(Arc::new(move || connected("connected"))),
            on_disconnected: Some(Arc::new(move || disconnected("disconnected"))),
            on_diagnostic: Some(on_diagnostic),
        },
    )
}

#[cfg(any(unix, windows))]
pub struct UpgradeRuntimeOptions<'a> {
    pub key_path: &'a Path,
    pub on_connected: Option<Arc<dyn Fn() + Send + Sync>>,
    pub on_disconnected: Option<Arc<dyn Fn() + Send + Sync>>,
    pub on_diagnostic: Option<session::DiagnosticSink>,
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
struct ManagedRunOptions<'a> {
    builtin_mcp: Option<Vec<BuiltinMcpLaunch>>,
    timing: HeartbeatTiming,
    upgrade_key: Option<&'a Path>,
    idle_attempt: Option<crate::session_enrollment::SessionPhysicalAttempt>,
    on_connected: Option<Arc<dyn Fn() + Send + Sync>>,
    on_disconnected: Option<Arc<dyn Fn() + Send + Sync>>,
    on_diagnostic: Option<session::DiagnosticSink>,
}

#[cfg(any(target_os = "linux", target_os = "macos", windows))]
fn run_native_managed_session_inner(
    endpoint: &str,
    private_pem: &str,
    device_id: &str,
    receipt_directory: &Path,
    managed: Arc<ManagedSessions>,
    stop: &Arc<AtomicBool>,
    options: ManagedRunOptions<'_>,
) -> Result<(), NativeFileError> {
    let writes =
        NativeWriteExecutor::open_runtime(receipt_directory, options.on_diagnostic.clone())?;
    // The SQLite owner has been acquired; a second transport cannot rotate
    // ownership concurrently. Reject unresolved previous Scopes before WSS.
    #[cfg(target_os = "linux")]
    let (writes, previous_scope_empty) = {
        let mut writes = writes;
        let recovered = match options.idle_attempt.as_ref() {
            Some(attempt) => writes
                .receipt_store_mut()
                .reconcile_session_scope(attempt)
                .map_err(|_| {
                    crate::session::emit_diagnostic(
                        options.on_diagnostic.as_ref(),
                        "session_scope_recovery_unconfirmed",
                    );
                    NativeFileError::CleanupUncertain
                })?,
            None => false,
        };
        (writes, recovered)
    };
    #[cfg(not(target_os = "linux"))]
    let previous_scope_empty = false;
    let health = writes.health();
    #[cfg(any(unix, windows))]
    let connected = Arc::new(AtomicBool::new(false));
    let on_connected = {
        let health = Arc::clone(&health);
        #[cfg(any(unix, windows))]
        let connected = Arc::clone(&connected);
        let callback = options.on_connected;
        Some(Arc::new(move || {
            if health.load(Ordering::Acquire) {
                #[cfg(any(unix, windows))]
                connected.store(true, Ordering::Release);
                if let Some(callback) = &callback {
                    callback();
                }
            }
        }) as Arc<dyn Fn() + Send + Sync>)
    };
    let on_disconnected = {
        #[cfg(any(unix, windows))]
        let connected = Arc::clone(&connected);
        let callback = options.on_disconnected;
        Some(Arc::new(move || {
            #[cfg(any(unix, windows))]
            connected.store(false, Ordering::Release);
            if let Some(callback) = &callback {
                callback();
            }
        }) as Arc<dyn Fn() + Send + Sync>)
    };

    #[cfg(any(unix, windows))]
    let (_upgrade_server, local_control) = if let Some(key) = options.upgrade_key {
        let (sender, requests) = sync_channel(4);
        let server =
            UpgradeServer::bind(key, sender).map_err(|_| NativeFileError::UpgradeUnavailable)?;
        (
            Some(server),
            Some(LocalControl {
                requests,
                idle_attempt: options.idle_attempt,
                previous_scope_empty,
                #[cfg(any(unix, windows))]
                connected: Arc::clone(&connected),
            }),
        )
    } else {
        (None, None)
    };
    let (request_sender, requests) = sync_channel(4);
    let (secure_sender, secure_requests) = sync_channel(4);
    let (reply_sender, mut replies) = tokio::sync::mpsc::channel(4);
    let worker_stop = Arc::clone(stop);
    let worker_managed = Arc::clone(&managed);
    let builtin_mcp = options.builtin_mcp;
    let builtin_mcp_supported = builtin_mcp
        .as_ref()
        .is_some_and(|entries| !entries.is_empty());
    let shared_browser_mcp_supported = builtin_mcp.as_ref().is_some_and(|entries| {
        [
            "chrome_devtools_shared_chrome",
            "chrome_devtools_shared_edge",
        ]
        .iter()
        .all(|id| entries.iter().any(|entry| entry.builtin().id == *id))
    });
    // A one-shot barrier orders final receipt reconciliation strictly after
    // OS-owned process cleanup (including the Owner revoke acknowledgement).
    let (cleanup_notifier, cleanup_ready) = sync_channel(1);
    let worker = std::thread::spawn(move || {
        let result = execute_native_file(
            writes,
            Some(worker_managed),
            Some(cleanup_ready),
            builtin_mcp,
            #[cfg(any(unix, windows))]
            local_control,
            &worker_stop,
            &requests,
            Some(&secure_requests),
            &reply_sender,
        );
        if result.is_err() {
            worker_stop.store(true, Ordering::Release);
        }
        result
    });
    let session = session::maintain_native_managed_transport(
        endpoint,
        private_pem,
        device_id,
        stop,
        &request_sender,
        &mut replies,
        session::ManagedTransportConfig {
            builtin_mcp: builtin_mcp_supported,
            shared_browser_mcp: shared_browser_mcp_supported,
            receipt_health: health,
            timing: options.timing,
            managed: Arc::clone(&managed),
            secure_input: secure_sender,
            on_connected,
            on_disconnected,
            on_diagnostic: options.on_diagnostic,
        },
    );
    stop.store(true, Ordering::Release);
    let cleanup = managed.stop_all(Duration::from_secs(8));
    let _ = cleanup_notifier.send(());
    let executor = worker.join().map_err(|_| NativeFileError::Panicked)?;
    executor?;
    if cleanup != CleanupState::Confirmed {
        return Err(NativeFileError::CleanupUncertain);
    }
    session?;
    Ok(())
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos", windows)))]
#[test]
fn retired_browser_handoff_control_is_rejected() {
    let frame = serde_json::json!({
        "kind": "browser_handoff_control",
        "request_id": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        "action": "start",
        "seq": 0,
        "payload": {},
    });
    assert!(parse_native_managed_frame(&frame.to_string(), 5 * 1024 * 1024).is_err());
}
