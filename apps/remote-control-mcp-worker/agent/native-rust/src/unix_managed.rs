//! Unix managed-session registry shared by Linux and Darwin.
//! Durable receipt admission and Owner authorization precede all dispatch.
#![cfg(any(target_os = "linux", target_os = "macos"))]

#[cfg(target_os = "macos")]
use crate::darwin_output::{BoundedProcessOutput, OutputPage};
#[cfg(target_os = "macos")]
use crate::darwin_supervisor::{
    DarwinSupervisorExit as SupervisorExit, DarwinSupervisorSession as SupervisorSession,
    GroupCleanup,
};
#[cfg(target_os = "linux")]
use crate::linux_command::valid_command_text;
#[cfg(target_os = "linux")]
use crate::linux_output::{BoundedProcessOutput, OutputPage};
#[cfg(target_os = "linux")]
use crate::linux_supervisor::{CleanupState, SupervisorExit, SupervisorSession};
use crate::protocol_io::{self, LaunchError, ProtocolIo, ProtocolWorkers};
use std::collections::HashMap;
use std::io::{self, ErrorKind, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::ChildStdin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CleanupState {
    Confirmed,
    Unknown,
}

#[cfg(target_os = "macos")]
pub(crate) fn valid_command_text(command: &str) -> bool {
    !command.is_empty()
        && !command.contains(char::from(0))
        && command.encode_utf16().take(8193).count() <= 8192
}

#[cfg(target_os = "macos")]
fn exit_cleanup(exit: &SupervisorExit) -> CleanupState {
    match exit.group_cleanup {
        GroupCleanup::OwnedGroupStopped => CleanupState::Confirmed,
        GroupCleanup::Unknown => CleanupState::Unknown,
    }
}

#[cfg(target_os = "linux")]
fn exit_cleanup(exit: &SupervisorExit) -> CleanupState {
    exit.cleanup
}

/// A supervisor failure before exec has no managed process. After exec,
/// only the existing platform wait-status contract can establish cleanup.
pub(crate) struct SupervisorLaunchFailure {
    pub(crate) source: io::Error,
    pub(crate) cleanup: Option<CleanupState>,
}

impl From<io::Error> for SupervisorLaunchFailure {
    fn from(source: io::Error) -> Self {
        Self {
            source,
            cleanup: None,
        }
    }
}

impl SupervisorLaunchFailure {
    pub(crate) fn after_launch(source: io::Error, exit: io::Result<SupervisorExit>) -> Self {
        let cleanup = exit
            .as_ref()
            .map(exit_cleanup)
            .unwrap_or(CleanupState::Unknown);
        Self {
            source,
            cleanup: Some(cleanup),
        }
    }
}

const MAX_SESSIONS: usize = 10;
const MAX_HISTORY: usize = 10;
const HISTORY_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_LIFETIME: Duration = Duration::from_secs(60 * 60);
#[cfg(target_os = "linux")]
const SESSION_SERVICE_LIFETIME: Duration = Duration::from_secs(300 * 60);
const POLL: Duration = Duration::from_millis(50);
const STOP_GRACE: Duration = Duration::from_millis(500);
// Fixed Ubuntu manual ingress uses cloudflared with a two-second request
// drain. Allow normal reaping after that drain; never confirm a killed helper.
#[cfg(target_os = "linux")]
const SESSION_SERVICE_STOP_GRACE: Duration = Duration::from_secs(5);
const DEADLINE_GRACE: Duration = Duration::from_secs(5);
const INPUT_WRITE_LIMIT: Duration = Duration::from_secs(1);

/// Only this typed error proves capacity was rejected before any OS launch.
/// Raw WouldBlock can also come from a thread spawn after the process started.
#[derive(Debug)]
pub(crate) struct SessionCapacityReached;

impl std::fmt::Display for SessionCapacityReached {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("session capacity reached")
    }
}

impl std::error::Error for SessionCapacityReached {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionState {
    Running,
    Completed,
    Failed,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InputOutcome {
    Completed,
    Failed,
    Unknown,
    NotFound,
}

#[derive(Clone, Debug)]
pub struct SessionSnapshot {
    pub session_id: String,
    pub started_at: String,
    pub last_observed_at: String,
    pub state: SessionState,
    pub exit_code: Option<i32>,
    pub cleanup: Option<CleanupState>,
    pub deadline_exceeded: bool,
}

pub struct SessionOutput {
    pub session: SessionSnapshot,
    pub page: OutputPage,
}

struct Record {
    state: SessionState,
    exit_code: Option<i32>,
    cleanup: Option<CleanupState>,
    deadline_exceeded: bool,
    finished_at: Option<Instant>,
}

struct Entry {
    started_at: String,
    record: Mutex<Record>,
    output: Mutex<Option<BoundedProcessOutput>>,
    stdin: Mutex<Option<ChildStdin>>,
    stop: Arc<AtomicBool>,
    protocol: bool,
    #[cfg(target_os = "linux")]
    supervisor_process: Mutex<Option<crate::session_browser::Process>>,
    protocol_workers: Mutex<Option<ProtocolWorkers>>,
}

struct Registry {
    closed: bool,
    entries: HashMap<String, Arc<Entry>>,
}

/// At most ten owned live/uncertain Unix commands. Completed history is
/// bounded independently, and an unknown cleanup never frees active capacity.
pub struct UnixManagedSessions {
    helper: PathBuf,
    shell: PathBuf,
    lifetime: Duration,
    inner: Mutex<Registry>,
}

#[cfg(target_os = "linux")]
pub type LinuxManagedSessions = UnixManagedSessions;
#[cfg(target_os = "macos")]
pub type DarwinManagedSessions = UnixManagedSessions;

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poison| poison.into_inner())
}

fn new_session_id() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(io::Error::other)?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11],
        bytes[12], bytes[13], bytes[14], bytes[15]
    ))
}

/// Format the same ISO-8601 UTC startup timestamp as Node, using the
/// platform libc instead of introducing a second date library.
fn startup_clock() -> io::Result<(String, u64)> {
    let elapsed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?;
    let seconds = elapsed.as_secs() as libc::time_t;
    let mut utc = std::mem::MaybeUninit::<libc::tm>::uninit();
    if unsafe { libc::gmtime_r(&seconds, utc.as_mut_ptr()) }.is_null() {
        return Err(io::Error::last_os_error());
    }
    let utc = unsafe { utc.assume_init() };
    Ok((
        format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
            utc.tm_year + 1900,
            utc.tm_mon + 1,
            utc.tm_mday,
            utc.tm_hour,
            utc.tm_min,
            utc.tm_sec,
            elapsed.subsec_millis()
        ),
        elapsed.as_millis() as u64,
    ))
}

fn snapshot(id: &str, entry: &Entry) -> SessionSnapshot {
    let state = lock(&entry.record);
    // Node refreshes the observation clock on every snapshot (get/list/read).
    // This timestamp is presentation-only; registry TTL uses finished_at.
    let last_observed_at = startup_clock()
        .map(|(iso, _)| iso)
        .unwrap_or_else(|_| entry.started_at.clone());
    SessionSnapshot {
        session_id: id.to_owned(),
        started_at: entry.started_at.clone(),
        last_observed_at,
        state: state.state,
        exit_code: state.exit_code,
        cleanup: state.cleanup,
        deadline_exceeded: state.deadline_exceeded,
    }
}

fn supervise(
    mut supervisor: SupervisorSession,
    entry: Arc<Entry>,
    deadline: Instant,
    stop_grace: Duration,
) {
    let (stopped, expired, outcome): (bool, bool, io::Result<SupervisorExit>) = loop {
        // Reconcile an already-reaped command before applying a later stop or
        // deadline; output-pipe EOF alone is never this evidence.
        match supervisor.wait_for_exit(Duration::ZERO) {
            Ok(Some(exited)) => break (false, false, Ok(exited)),
            Err(error) => break (false, false, Err(error)),
            Ok(None) => (),
        }
        if entry.stop.load(Ordering::Acquire) {
            break (true, false, supervisor.terminate_and_wait(stop_grace));
        }
        if Instant::now() >= deadline {
            break (false, true, supervisor.terminate_and_wait(DEADLINE_GRACE));
        }
        let interval = POLL.min(deadline.saturating_duration_since(Instant::now()));
        match supervisor.wait_for_exit(interval) {
            Ok(Some(exited)) => break (false, false, Ok(exited)),
            Ok(None) => (),
            Err(error) => break (false, false, Err(error)),
        }
    };

    // The reader threads must be stopped before a finished snapshot is visible.
    // Inherited pipe FDs may outlive the supervised process; output EOF alone
    // never marks a process completed.
    if let Some(output) = lock(&entry.output).as_mut() {
        output.stop();
    }
    lock(&entry.stdin).take();
    let protocol_clean = lock(&entry.protocol_workers)
        .as_mut()
        .is_none_or(ProtocolWorkers::finish);
    let mut state = lock(&entry.record);
    state.deadline_exceeded = expired;
    state.finished_at = Some(Instant::now());
    match outcome {
        Ok(exit) => {
            state.exit_code = exit.status.code();
            let cleanup = if protocol_clean {
                exit_cleanup(&exit)
            } else {
                CleanupState::Unknown
            };
            state.cleanup = Some(cleanup);
            state.state = if cleanup == CleanupState::Unknown {
                SessionState::Unknown
            } else if expired {
                SessionState::Failed
            } else if stopped || exit.status.success() {
                SessionState::Completed
            } else {
                SessionState::Failed
            };
        }
        Err(_) => {
            state.state = SessionState::Unknown;
            state.cleanup = Some(CleanupState::Unknown);
        }
    }
}

/// Launch outcome stays uncertain even when the owned processes and
/// protocol workers are independently confirmed stopped.
fn mark_uncertain(entry: &Entry, cleanup: CleanupState) {
    entry.stop.store(true, Ordering::Release);
    lock(&entry.stdin).take();
    if let Some(output) = lock(&entry.output).as_mut() {
        output.stop();
    }
    let protocol_clean = lock(&entry.protocol_workers)
        .as_mut()
        .is_none_or(ProtocolWorkers::finish);
    let mut record = lock(&entry.record);
    record.state = SessionState::Unknown;
    record.cleanup = Some(if protocol_clean {
        cleanup
    } else {
        CleanupState::Unknown
    });
    record.finished_at = Some(Instant::now());
}

fn cleanup_failed_launch(entry: &Entry, supervisor: &mut SupervisorSession) {
    entry.stop.store(true, Ordering::Release);
    let cleanup = supervisor
        .close_control_and_wait(Duration::from_secs(5))
        .as_ref()
        .map(exit_cleanup)
        .unwrap_or(CleanupState::Unknown);
    mark_uncertain(entry, cleanup);
}

impl UnixManagedSessions {
    pub fn new(helper: &Path, shell: &Path, lifetime: Duration) -> io::Result<Self> {
        if !helper.is_absolute()
            || !shell.is_absolute()
            || lifetime.is_zero()
            || lifetime > MAX_LIFETIME
        {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "invalid native session configuration",
            ));
        }
        Ok(Self {
            helper: helper.to_owned(),
            shell: shell.to_owned(),
            lifetime,
            inner: Mutex::new(Registry {
                closed: false,
                entries: HashMap::new(),
            }),
        })
    }

    fn prune(registry: &mut Registry) {
        let now = Instant::now();
        registry.entries.retain(|_, entry| {
            let state = lock(&entry.record);
            state.state == SessionState::Running
                || state.cleanup != Some(CleanupState::Confirmed)
                || state
                    .finished_at
                    .is_none_or(|ended| now.duration_since(ended) < HISTORY_TTL)
        });
        let mut history: Vec<_> = registry
            .entries
            .iter()
            .filter_map(|(id, entry)| {
                let state = lock(&entry.record);
                if state.state != SessionState::Running
                    && state.cleanup == Some(CleanupState::Confirmed)
                {
                    state.finished_at.map(|at| (id.clone(), at))
                } else {
                    None
                }
            })
            .collect();
        history.sort_by_key(|(_, at)| *at);
        let excess = history.len().saturating_sub(MAX_HISTORY);
        for (id, _) in history.into_iter().take(excess) {
            registry.entries.remove(&id);
        }
    }

    /// Reserve an owned session before touching the OS. Startup does not
    /// hold the registry lock: concurrent revocation can close admission and
    /// see the pending session even during a slow supervisor handshake.
    pub fn start(&self, command: &str) -> io::Result<SessionSnapshot> {
        self.start_owned(command).map_err(|error| error.source)
    }

    pub(crate) fn start_owned(&self, command: &str) -> Result<SessionSnapshot, LaunchError> {
        self.start_inner(command, None, self.lifetime, STOP_GRACE, false)
            .map(|(snapshot, _)| snapshot)
    }

    /// Internal trusted launch only; the public Shell tools cannot write or read
    /// this process's protocol streams. Both modes share registry ownership.
    pub fn start_protocol(
        &self,
        command: &str,
        deadline: Instant,
    ) -> Result<(SessionSnapshot, ProtocolIo), LaunchError> {
        let (snapshot, protocol) =
            self.start_inner(command, Some(deadline), self.lifetime, STOP_GRACE, false)?;
        Ok((
            snapshot,
            protocol.expect("protocol start returns its exclusive pipes"),
        ))
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn start_session_browser(
        &self,
        command: &str,
        deadline: Instant,
    ) -> Result<(SessionSnapshot, ProtocolIo), LaunchError> {
        let (snapshot, protocol) = self.start_inner(
            command,
            Some(deadline),
            SESSION_SERVICE_LIFETIME,
            STOP_GRACE,
            true,
        )?;
        Ok((snapshot, protocol.expect("exclusive browser protocol")))
    }

    /// Fixed hosted Ubuntu GUI ingress shares the existing owned process
    /// registry but is bounded by the physical Session rather than Shell TTL.
    #[cfg(target_os = "linux")]
    pub(crate) fn start_session_service(
        &self,
        command: &str,
    ) -> Result<SessionSnapshot, LaunchError> {
        self.start_inner(
            command,
            None,
            SESSION_SERVICE_LIFETIME,
            SESSION_SERVICE_STOP_GRACE,
            false,
        )
        .map(|(snapshot, _)| snapshot)
    }

    fn start_inner(
        &self,
        command: &str,
        protocol_deadline: Option<Instant>,
        lifetime: Duration,
        stop_grace: Duration,
        browser_close_first: bool,
    ) -> Result<(SessionSnapshot, Option<ProtocolIo>), LaunchError> {
        if !valid_command_text(command) {
            return Err(io::Error::new(ErrorKind::InvalidInput, "invalid command text").into());
        }
        let id = new_session_id()?;
        let (started_at, _) = startup_clock()?;
        let entry = Arc::new(Entry {
            started_at,
            record: Mutex::new(Record {
                state: SessionState::Running,
                exit_code: None,
                cleanup: None,
                deadline_exceeded: false,
                finished_at: None,
            }),
            output: Mutex::new(None),
            stdin: Mutex::new(None),
            stop: Arc::new(AtomicBool::new(false)),
            protocol: protocol_deadline.is_some(),
            #[cfg(target_os = "linux")]
            supervisor_process: Mutex::new(None),
            protocol_workers: Mutex::new(None),
        });
        {
            let mut registry = lock(&self.inner);
            Self::prune(&mut registry);
            if registry.closed {
                return Err(io::Error::new(ErrorKind::PermissionDenied, "sessions closed").into());
            }
            let active = registry
                .entries
                .values()
                .filter(|entry| {
                    let state = lock(&entry.record);
                    state.state == SessionState::Running
                        || state.cleanup != Some(CleanupState::Confirmed)
                })
                .count();
            if active >= MAX_SESSIONS {
                return Err(io::Error::new(ErrorKind::WouldBlock, SessionCapacityReached).into());
            }
            registry.entries.insert(id.clone(), Arc::clone(&entry));
        }

        if entry.stop.load(Ordering::Acquire) {
            let mut record = lock(&entry.record);
            record.state = SessionState::Failed;
            record.cleanup = Some(CleanupState::Confirmed); // No native launch.
            record.finished_at = Some(Instant::now());
            return Err(
                io::Error::new(ErrorKind::Interrupted, "session revoked before launch").into(),
            );
        }

        let spawned_at = Instant::now();
        let mut supervisor =
            match SupervisorSession::start_with_cleanup(&self.helper, &self.shell, command) {
                Ok(supervisor) => supervisor,
                Err(error) => {
                    if let Some(cleanup) = error.cleanup {
                        mark_uncertain(&entry, cleanup);
                        return Err(LaunchError::owned(error.source, &id));
                    }
                    // Publish confirmed non-launch to any concurrent stop_all
                    // snapshot before removing the reservation.
                    {
                        let mut record = lock(&entry.record);
                        record.state = SessionState::Failed;
                        record.cleanup = Some(CleanupState::Confirmed);
                        record.finished_at = Some(Instant::now());
                    }
                    lock(&self.inner).entries.remove(&id);
                    return Err(error.source.into());
                }
            };
        #[cfg(target_os = "linux")]
        if entry.protocol {
            *lock(&entry.supervisor_process) =
                crate::session_browser::Process::capture(supervisor.process_id());
        }
        let stdin = match supervisor.take_stdin() {
            Some(stdin) => stdin,
            None => {
                cleanup_failed_launch(&entry, &mut supervisor);
                return Err(LaunchError::owned(
                    io::Error::other("native stdin missing after launch"),
                    &id,
                ));
            }
        };
        let protocol = if let Some(deadline) = protocol_deadline {
            let mut workers = ProtocolWorkers::new(Arc::clone(&entry.stop), browser_close_first);
            let pipes = (|| {
                let stdout = supervisor
                    .take_stdout()
                    .ok_or_else(|| io::Error::other("native protocol stdout missing"))?;
                let stderr = supervisor
                    .take_stderr()
                    .ok_or_else(|| io::Error::other("native protocol stderr missing"))?;
                protocol_io::nonblocking(&stdin)?;
                protocol_io::nonblocking(&stdout)?;
                protocol_io::nonblocking(&stderr)?;
                workers.attach(stdin, stdout, stderr, deadline)
            })();
            *lock(&entry.protocol_workers) = Some(workers);
            match pipes {
                Ok(io) => Some(io),
                Err(error) => {
                    cleanup_failed_launch(&entry, &mut supervisor);
                    return Err(LaunchError::owned(error, &id));
                }
            }
        } else {
            let output = match BoundedProcessOutput::attach(&mut supervisor) {
                Ok(output) => output,
                Err(error) => {
                    cleanup_failed_launch(&entry, &mut supervisor);
                    return Err(LaunchError::owned(error, &id));
                }
            };
            *lock(&entry.output) = Some(output);
            *lock(&entry.stdin) = Some(stdin);
            None
        };
        let worker = Arc::clone(&entry);
        let deadline = spawned_at + lifetime;
        // Retain ownership until the monitoring thread actually exists.
        // Builder::spawn drops its closure on failure, so moving the only
        // supervisor into that closure would discard the wait evidence.
        let owned = Arc::new(Mutex::new(Some(supervisor)));
        let thread_owned = Arc::clone(&owned);
        if let Err(error) = thread::Builder::new()
            .name("rca-owned-unix-session".to_owned())
            .spawn(move || {
                let supervisor = lock(&thread_owned).take().expect("owned supervisor");
                supervise(supervisor, worker, deadline, stop_grace);
            })
        {
            let mut supervisor = lock(&owned)
                .take()
                .expect("unstarted monitor retains supervisor");
            cleanup_failed_launch(&entry, &mut supervisor);
            return Err(LaunchError::owned(error, &id));
        }
        if entry.stop.load(Ordering::Acquire) {
            return Err(LaunchError::owned(
                io::Error::new(ErrorKind::Interrupted, "session revoked during launch"),
                &id,
            ));
        }
        Ok((snapshot(&id, &entry), protocol))
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn protocol_supervisor(&self, id: &str) -> Option<crate::session_browser::Process> {
        let registry = lock(&self.inner);
        let entry = registry.entries.get(id)?;
        if !entry.protocol
            || entry.stop.load(Ordering::Acquire)
            || lock(&entry.record).state != SessionState::Running
        {
            return None;
        }
        let process = *lock(&entry.supervisor_process);
        process
    }

    pub fn get(&self, id: &str) -> Option<SessionSnapshot> {
        let mut registry = lock(&self.inner);
        Self::prune(&mut registry);
        registry.entries.get(id).map(|entry| snapshot(id, entry))
    }

    pub fn list(&self) -> Vec<SessionSnapshot> {
        let mut registry = lock(&self.inner);
        Self::prune(&mut registry);
        registry
            .entries
            .iter()
            .map(|(id, entry)| snapshot(id, entry))
            .collect()
    }

    pub fn read_output(
        &self,
        id: &str,
        offset: usize,
        length: usize,
    ) -> io::Result<Option<SessionOutput>> {
        let entry = {
            let mut registry = lock(&self.inner);
            Self::prune(&mut registry);
            registry.entries.get(id).cloned()
        };
        match entry {
            None => Ok(None),
            Some(entry) => {
                if entry.protocol {
                    return Err(io::Error::new(
                        ErrorKind::PermissionDenied,
                        "private protocol session",
                    ));
                }
                let page = lock(&entry.output)
                    .as_ref()
                    .ok_or_else(|| io::Error::new(ErrorKind::WouldBlock, "session still starting"))?
                    .page(offset, length)?;
                Ok(Some(SessionOutput {
                    session: snapshot(id, &entry),
                    page,
                }))
            }
        }
    }

    /// A single bounded nonblocking stdin write. The caller must persist a
    /// distinct receipt before invoking this potentially effectful action:
    /// Unknown (including a timeout or partial write) must never be replayed.
    pub fn write_input(&self, id: &str, input: &str) -> InputOutcome {
        self.write_input_inner(id, input, false)
    }

    pub fn write_secure_input(&self, id: &str, input: &str) -> InputOutcome {
        self.write_input_inner(id, input, true)
    }

    pub(crate) fn secure_input_ready(&self, id: &str) -> bool {
        let registry = lock(&self.inner);
        registry.entries.get(id).is_some_and(|entry| {
            !entry.protocol
                && !entry.stop.load(Ordering::Acquire)
                && lock(&entry.record).state == SessionState::Running
        })
    }

    fn write_input_inner(&self, id: &str, input: &str, sensitive: bool) -> InputOutcome {
        // Secure input includes a newline delimiter after the 8192-byte value.
        let max = if sensitive { 8193 } else { 8192 };
        if input.is_empty() || input.len() > max || input.contains(char::from(0)) {
            return InputOutcome::Failed;
        }
        let entry = {
            let mut registry = lock(&self.inner);
            Self::prune(&mut registry);
            registry.entries.get(id).cloned()
        };
        let Some(entry) = entry else {
            return InputOutcome::NotFound;
        };
        if entry.protocol
            || entry.stop.load(Ordering::Acquire)
            || lock(&entry.record).state != SessionState::Running
        {
            return InputOutcome::Failed;
        }
        // Contended callers must not wait behind another potentially
        // one-second pipe write and exceed the remote reply budget.
        let deadline = Instant::now() + INPUT_WRITE_LIMIT;
        let mut pipe = match entry.stdin.try_lock() {
            Ok(pipe) => pipe,
            Err(std::sync::TryLockError::Poisoned(poison)) => poison.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return InputOutcome::Unknown,
        };
        let Some(stdin) = pipe.as_mut() else {
            return InputOutcome::Unknown;
        };
        if sensitive {
            let output = lock(&entry.output);
            let Some(output) = output.as_ref() else {
                return InputOutcome::Failed;
            };
            output.suppress_sensitive();
        }
        let fd = stdin.as_raw_fd();
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return InputOutcome::Unknown;
        }
        let bytes = input.as_bytes();
        let mut sent = 0;
        while sent < bytes.len() {
            if Instant::now() >= deadline {
                return InputOutcome::Unknown;
            }
            if entry.stop.load(Ordering::Acquire)
                || lock(&entry.record).state != SessionState::Running
            {
                return if sent == 0 {
                    InputOutcome::Failed
                } else {
                    InputOutcome::Unknown
                };
            }
            match stdin.write(&bytes[sent..]) {
                Ok(0) => return InputOutcome::Unknown,
                Ok(n) => sent += n,
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        return InputOutcome::Unknown;
                    }
                    let mut poll = libc::pollfd {
                        fd,
                        events: libc::POLLOUT,
                        revents: 0,
                    };
                    let millis = left.min(POLL).as_millis().max(1) as i32;
                    let result = unsafe { libc::poll(&mut poll, 1, millis) };
                    if result < 0 && io::Error::last_os_error().kind() != ErrorKind::Interrupted {
                        return InputOutcome::Unknown;
                    }
                }
                Err(_) => return InputOutcome::Unknown,
            }
        }
        // Natural exit after all bytes reach the pipe does not undo the
        // write. Concurrent revocation, however, leaves its effect uncertain.
        if entry.stop.load(Ordering::Acquire) {
            InputOutcome::Unknown
        } else {
            InputOutcome::Completed
        }
    }

    /// Request termination of only this Agent-owned command. A stop request
    /// is not evidence that cleanup was confirmed: call get to reconcile.
    pub fn request_stop(&self, id: &str) -> bool {
        let registry = lock(&self.inner);
        match registry.entries.get(id) {
            Some(entry) => {
                entry.stop.store(true, Ordering::Release);
                true
            }
            None => false,
        }
    }

    /// Owner revocation closes admission first, then stops every owned
    /// command. Unknown cleanup or a bounded wait timeout fails closed.
    pub fn stop_all(&self, wait: Duration) -> CleanupState {
        let entries: Vec<Arc<Entry>> = {
            let mut registry = lock(&self.inner);
            registry.closed = true;
            let entries: Vec<_> = registry.entries.values().cloned().collect();
            for entry in &entries {
                entry.stop.store(true, Ordering::Release);
            }
            entries
        };
        let deadline = Instant::now() + wait;
        loop {
            let mut all_finished = true;
            let mut confirmed = true;
            for entry in &entries {
                let record = lock(&entry.record);
                if record.state == SessionState::Running {
                    all_finished = false;
                } else if record.cleanup != Some(CleanupState::Confirmed) {
                    confirmed = false;
                }
            }
            if all_finished {
                return if confirmed {
                    CleanupState::Confirmed
                } else {
                    CleanupState::Unknown
                };
            }
            if Instant::now() >= deadline {
                return CleanupState::Unknown;
            }
            thread::sleep(Duration::from_millis(25));
        }
    }
}

impl Drop for UnixManagedSessions {
    fn drop(&mut self) {
        let registry = lock(&self.inner);
        for entry in registry.entries.values() {
            entry.stop.store(true, Ordering::Release);
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod session_service_tests {
    use super::*;

    #[test]
    #[ignore = "requires disposable Linux Runner and native C helper"]
    fn protocol_timeout_defers_only_fixed_browser_process_stop() {
        use std::io::Read;
        let helper = std::env::var("RCA_NATIVE_SUPERVISOR_BIN").unwrap();
        let sessions = UnixManagedSessions::new(
            Path::new(&helper),
            Path::new("/bin/sh"),
            Duration::from_secs(30),
        )
        .unwrap();
        let wait = |id: &str| {
            let end = Instant::now() + Duration::from_secs(10);
            loop {
                let state = sessions.get(id).unwrap();
                if state.state != SessionState::Running {
                    assert_eq!(state.cleanup, Some(CleanupState::Confirmed));
                    break;
                }
                assert!(Instant::now() < end, "owned cleanup");
                thread::sleep(Duration::from_millis(10));
            }
        };
        for fixed in [false, true] {
            let deadline = Instant::now() + Duration::from_secs(1);
            let (started, mut io) = if fixed {
                sessions.start_session_browser("exec sleep 20", deadline)
            } else {
                sessions.start_protocol("exec sleep 20", deadline)
            }
            .unwrap();
            let id = &started.session_id;
            assert!(sessions.protocol_supervisor(id).is_some());
            let mut byte = [0u8; 1];
            assert_eq!(
                io.reader.read(&mut byte).unwrap_err().kind(),
                std::io::ErrorKind::TimedOut
            );
            assert!(
                io.deadline
                    .set(Instant::now() + Duration::from_secs(1))
                    .is_err(),
                "failed exchange is not reusable"
            );
            assert_eq!(sessions.protocol_supervisor(id).is_some(), fixed);
            drop(io);
            if fixed {
                assert!(
                    sessions.protocol_supervisor(id).is_some(),
                    "owner retained through client drop"
                );
                assert!(sessions.request_stop(id));
            }
            wait(id);
        }
        let (live, mut io) = sessions
            .start_session_browser("exec sleep 20", Instant::now() + Duration::from_secs(10))
            .unwrap();
        assert_eq!(
            sessions.stop_all(Duration::from_secs(10)),
            CleanupState::Confirmed
        );
        assert!(sessions.protocol_supervisor(&live.session_id).is_none());
        assert_eq!(
            io.reader.read(&mut [0u8; 1]).unwrap_err().kind(),
            std::io::ErrorKind::BrokenPipe
        );
        wait(&live.session_id);
    }

    #[test]
    #[ignore = "requires disposable Linux Runner and native C helper"]
    fn manual_ingress_stop_waits_for_normal_drain() {
        let helper = std::env::var("RCA_NATIVE_SUPERVISOR_BIN")
            .expect("independently built native supervisor required");
        let sessions = UnixManagedSessions::new(
            Path::new(&helper),
            Path::new("/bin/sh"),
            Duration::from_secs(30),
        )
        .unwrap();
        // Simulate an ingress with an accepted request that settles after TERM.
        // Signal handler is installed before the readiness line is observable.
        let command = r#"exec /usr/bin/python3 -u -c 'import signal,sys,time; signal.signal(signal.SIGTERM,lambda *_:(time.sleep(1.5),sys.exit(0))); print("ready",flush=True); time.sleep(60)'"#;
        let service = sessions.start_session_service(command).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            let output = sessions
                .read_output(&service.session_id, 0, 256)
                .unwrap()
                .unwrap();
            if output.page.output.contains("ready") {
                break;
            }
            assert!(Instant::now() < deadline, "service never became ready");
            thread::sleep(Duration::from_millis(20));
        }
        assert!(sessions.request_stop(&service.session_id));
        let deadline = Instant::now() + Duration::from_secs(10);
        let ended = loop {
            let state = sessions.get(&service.session_id).unwrap();
            if state.state != SessionState::Running {
                break state;
            }
            assert!(Instant::now() < deadline, "service stop did not settle");
            thread::sleep(Duration::from_millis(20));
        };
        assert_eq!(ended.cleanup, Some(CleanupState::Confirmed));
        assert_eq!(ended.state, SessionState::Completed);
    }
}
