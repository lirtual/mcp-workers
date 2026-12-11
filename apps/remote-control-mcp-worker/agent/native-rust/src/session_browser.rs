//! Session-only local browser ownership and graceful close. Never exposes CDP
//! addresses or accepts a caller-selected port, process, profile or URL.
use crate::builtin_install::{self, InstallError};
use crate::linux_managed::{LinuxManagedSessions as ManagedSessions, SessionState};
use crate::linux_supervisor::CleanupState;
use crate::session::ExecutionLease;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{self, Receiver, TryRecvError},
    Arc,
};

use std::fs;
use std::io::{self, Read};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tungstenite::{client, Message};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Process {
    pid: u32,
    start: u64,
}

fn process_stat(pid: u32) -> Option<(Process, u32)> {
    let raw = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let fields: Vec<_> = raw.rsplit_once(") ")?.1.split_whitespace().collect();
    Some((
        Process {
            pid,
            start: fields.get(19)?.parse().ok()?,
        },
        fields.get(1)?.parse().ok()?,
    ))
}

impl Process {
    pub(crate) fn capture(pid: u32) -> Option<Self> {
        Some(process_stat(pid)?.0)
    }
    fn alive(self) -> bool {
        Self::capture(self.pid) == Some(self)
    }
    fn descendant_of(self, owner: Process) -> bool {
        let mut current = self;
        for _ in 0..64 {
            if current == owner {
                return owner.alive();
            }
            let Some((verified, parent)) = process_stat(current.pid) else {
                return false;
            };
            if verified != current || parent <= 1 || parent == current.pid {
                return false;
            }
            let Some(next) = Self::capture(parent) else {
                return false;
            };
            current = next;
        }
        false
    }
}

fn listener(port: u16) -> Option<String> {
    let mut inode = None;
    let uid = unsafe { libc::geteuid() };
    for (file, ipv4) in [("/proc/net/tcp", true), ("/proc/net/tcp6", false)] {
        for line in fs::read_to_string(file).ok()?.lines().skip(1) {
            let f: Vec<_> = line.split_whitespace().collect();
            if f.len() < 10 {
                return None;
            }
            let (addr, p) = f[1].split_once(':')?;
            if f[3] != "0A" || u16::from_str_radix(p, 16).ok()? != port {
                continue;
            }
            if !ipv4 || addr != "0100007F" || f[7].parse::<u32>().ok()? != uid || inode.is_some() {
                return None;
            }
            inode = Some(f[9].to_owned());
        }
    }
    inode
}

fn owns_listener(process: Process, owner: Process, profile: &Path, inode: &str) -> bool {
    if !process.descendant_of(owner) {
        return false;
    }
    let base = PathBuf::from(format!("/proc/{}", process.pid));
    if fs::metadata(&base)
        .ok()
        .is_none_or(|m| m.uid() != unsafe { libc::geteuid() })
    {
        return false;
    }
    let expected = format!("--user-data-dir={}", profile.display());
    if !fs::read(base.join("cmdline"))
        .ok()
        .is_some_and(|raw| raw.split(|b| *b == 0).any(|arg| arg == expected.as_bytes()))
    {
        return false;
    }
    let socket = PathBuf::from(format!("socket:[{inode}]"));
    fs::read_dir(base.join("fd")).ok().is_some_and(|entries| {
        entries
            .filter_map(Result::ok)
            .any(|entry| fs::read_link(entry.path()).ok().as_ref() == Some(&socket))
    }) && process.alive()
        && owner.alive()
}

fn owned_browser(owner: Process, profile: &Path, port: u16) -> Option<Process> {
    let inode = listener(port)?;
    for entry in fs::read_dir("/proc").ok()?.filter_map(Result::ok) {
        let Some(pid) = entry.file_name().to_str().and_then(|s| s.parse().ok()) else {
            continue;
        };
        let Some(process) = Process::capture(pid) else {
            continue;
        };
        if owns_listener(process, owner, profile, &inode) {
            return Some(process);
        }
    }
    None
}

#[derive(Debug)]
pub(crate) struct Browser {
    pub profile: PathBuf,
    port: u16,
    path: String,
    process: Process,
    owner: Process,
}

impl Browser {
    pub(crate) fn connect_target(profile: &Path, owner: Process) -> Option<Self> {
        let file = profile.join("DevToolsActivePort");
        let meta = fs::symlink_metadata(&file).ok()?;
        if !meta.is_file()
            || meta.uid() != unsafe { libc::geteuid() }
            || meta.nlink() != 1
            || meta.mode() & 0o022 != 0
            || meta.len() > 256
        {
            return None;
        }
        let mut data = String::new();
        fs::File::open(file)
            .ok()?
            .take(257)
            .read_to_string(&mut data)
            .ok()?;
        let mut lines = data.lines();
        let port: u16 = lines.next()?.parse().ok()?;
        let path = lines.next()?.to_owned();
        let id = path.strip_prefix("/devtools/browser/")?;
        if port == 0 || lines.next().is_some() || !crate::identity::valid_device_id(id) {
            return None;
        }
        let process = owned_browser(owner, profile, port)?;
        Some(Self {
            profile: profile.to_owned(),
            port,
            path,
            process,
            owner,
        })
    }

    pub(crate) fn verified(&self) -> bool {
        listener(self.port)
            .is_some_and(|inode| owns_listener(self.process, self.owner, &self.profile, &inode))
    }

    #[cfg(test)]
    pub(crate) fn crash_test_browser(&self) {
        assert!(self.verified(), "isolated test browser ownership");
        assert_eq!(
            unsafe { libc::kill(self.process.pid as libc::pid_t, libc::SIGKILL) },
            0
        );
    }

    pub(crate) fn closed(&self) -> bool {
        !self.process.alive()
            && matches!(fs::symlink_metadata(self.profile.join("SingletonLock")),
                Err(e) if e.kind() == io::ErrorKind::NotFound)
            && TcpStream::connect_timeout(&self.address(), Duration::from_millis(150))
                .err()
                .is_some_and(|e| e.kind() == io::ErrorKind::ConnectionRefused)
    }

    fn address(&self) -> SocketAddr {
        SocketAddr::from((Ipv4Addr::LOCALHOST, self.port))
    }

    pub(crate) fn close(&self) -> bool {
        if !self.verified() {
            return false;
        }
        let Ok(stream) = TcpStream::connect_timeout(&self.address(), Duration::from_millis(500))
        else {
            return false;
        };
        if stream
            .set_read_timeout(Some(Duration::from_millis(750)))
            .is_err()
            || stream
                .set_write_timeout(Some(Duration::from_millis(750)))
                .is_err()
        {
            return false;
        }
        let url = format!("ws://127.0.0.1:{}{}", self.port, self.path);
        let Ok((mut ws, _)) = client(url, stream) else {
            return false;
        };
        if !self.verified() {
            return false;
        }
        if ws
            .send(Message::Text(r#"{"id":1,"method":"Browser.close"}"#.into()))
            .is_err()
        {
            return false;
        }
        // Chromium may disconnect before replying. Observe the owned process,
        // endpoint and Profile lock instead of treating transport as receipt.
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if self.closed() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }
}

/// Chrome can recover its own stale local singleton lock on launch. Never
/// unlink it here, and never treat this as a clean close or a manual-handoff
/// receipt. The caller must already have settled its managed writer and any
/// manual service.
fn host_lock_available(profile: &Path) -> bool {
    let lock = profile.join("SingletonLock");
    match fs::symlink_metadata(&lock) {
        Err(error) => return error.kind() == io::ErrorKind::NotFound,
        Ok(meta) if meta.file_type().is_symlink() && meta.uid() == unsafe { libc::geteuid() } => {}
        _ => return false,
    }
    let Ok(hostname) = fs::read_to_string("/proc/sys/kernel/hostname") else {
        return false;
    };
    let Ok(target) = fs::read_link(&lock) else {
        return false;
    };
    let Some((host, pid)) = target.to_str().and_then(|s| s.rsplit_once('-')) else {
        return false;
    };
    let Ok(pid) = pid.parse::<libc::pid_t>() else {
        return false;
    };
    host == hostname.trim_end_matches('\n')
        && !host.is_empty()
        && pid > 0
        && unsafe { libc::kill(pid, 0) } == -1
        && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

pub(crate) fn marker(profile: &Path) -> PathBuf {
    profile.with_extension("clean-close")
}

pub(crate) fn mark_closed(profile: &Path) -> io::Result<()> {
    // A process disappearing after Browser.close is not sufficient: Chrome
    // must also have committed its normal exit state before this writer's
    // evidence may authorize the next writer or a snapshot.
    let preferences: serde_json::Value =
        serde_json::from_slice(&fs::read(profile.join("Default/Preferences"))?)
            .map_err(io::Error::other)?;
    if preferences
        .pointer("/profile/exit_type")
        .and_then(|value| value.as_str())
        != Some("Normal")
    {
        return Err(io::Error::other("Chrome normal exit not confirmed"));
    }
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(marker(profile))?;
    file.write_all(b"closed\n")?;
    file.sync_all()
}

fn chrome_version(text: &str) -> Option<[u32; 4]> {
    let parts: Vec<_> = text
        .trim()
        .split('.')
        .map(str::parse::<u32>)
        .collect::<Result<_, _>>()
        .ok()?;
    parts.try_into().ok()
}

/// Refuse to start an older executable against restored browser data.
/// A newly created empty profile has no version marker yet.
fn compatible_profile(profile: &Path, executable: &Path) -> bool {
    let Ok(mut entries) = fs::read_dir(profile) else {
        return false;
    };
    if entries.next().is_none() {
        return true;
    }
    let marker = profile.join("Last Version");
    let Ok(meta) = fs::symlink_metadata(&marker) else {
        return false;
    };
    if !meta.is_file()
        || meta.uid() != unsafe { libc::geteuid() }
        || meta.nlink() != 1
        || meta.len() > 128
    {
        return false;
    }
    let Some(saved) = fs::read_to_string(marker)
        .ok()
        .and_then(|v| chrome_version(&v))
    else {
        return false;
    };
    let Ok(output) = std::process::Command::new("/usr/bin/timeout")
        .arg("5s")
        .arg(executable)
        .arg("--version")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .output()
    else {
        return false;
    };
    if !output.status.success() || output.stdout.len() > 128 {
        return false;
    }
    std::str::from_utf8(&output.stdout)
        .ok()
        .and_then(|v| v.strip_prefix("Google Chrome "))
        .and_then(chrome_version)
        .is_some_and(|installed| installed >= saved)
}

// Manual access is owned by the fixed Session and its managed registry,
// not the host MCP instance that has to exit before the container starts.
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

impl BrowserAccess {
    fn url(&self) -> Option<String> {
        builtin_install::session_access_url(self.directory.as_deref()?)
    }

    fn request_close(&mut self, sessions: &ManagedSessions) {
        self.closing = true;
        if let Some(id) = &self.service {
            sessions.request_stop(id);
        }
    }

    fn ready_service<'a>(&'a self, sessions: &ManagedSessions) -> Option<&'a str> {
        if self.closing || self.uncertain || self.starting.is_some() {
            return None;
        }
        let service = self.service.as_deref()?;
        running(sessions, service).then_some(service)
    }

    fn ready_url(&self, sessions: &ManagedSessions) -> Option<String> {
        self.ready_service(sessions)?;
        self.url()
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

/// The executor supplies host activity, not browser lifecycle decisions.
pub(crate) enum HostActivity<'a> {
    Absent,
    Busy,
    Active { id: &'a str, lease_active: bool },
    Settling,
}
impl<'a> HostActivity<'a> {
    fn idle_id(self, sessions: &ManagedSessions) -> Option<&'a str> {
        match self {
            Self::Active {
                id,
                lease_active: true,
            } if running(sessions, id) => Some(id),
            _ => None,
        }
    }
}

pub(crate) enum AccessProgress {
    Unchanged,
    DrainHost,
    Closed,
}
fn running(sessions: &ManagedSessions, id: &str) -> bool {
    sessions
        .get(id)
        .is_some_and(|s| s.state == SessionState::Running)
}
#[derive(Default)]
pub(crate) struct SessionBrowser {
    closed_browser: Option<(String, Browser)>,
    browser_access: Option<BrowserAccess>,
    access_failed: bool,
    session_connection: Option<Arc<AtomicBool>>,
}
impl SessionBrowser {
    pub(crate) fn bind_connection(&mut self, connection: Arc<AtomicBool>) {
        self.session_connection = Some(connection);
    }
    pub(crate) fn disconnected(&self) -> bool {
        self.session_connection
            .as_ref()
            .is_some_and(|c| !c.load(Ordering::Acquire))
    }
    pub(crate) fn connected(&self) -> bool {
        self.session_connection
            .as_ref()
            .is_some_and(|c| c.load(Ordering::Acquire))
    }
    pub(crate) fn has_access(&self) -> bool {
        self.browser_access.is_some()
    }
    pub(crate) fn blocks_host(&self, identity: Option<&Path>) -> bool {
        self.browser_access.is_some() || identity.is_some_and(manual_access_pending)
    }
    pub(crate) fn begin_access(
        &mut self,
        consent: String,
        lease: Option<ExecutionLease>,
    ) -> String {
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

    pub(crate) fn cancel_access(&mut self, sessions: &ManagedSessions) {
        if let Some(access) = self.browser_access.as_mut() {
            access.request_close(sessions);
        }
    }
    pub(crate) fn close_host(
        &mut self,
        sessions: &ManagedSessions,
        instance: &str,
        profile: Option<&Path>,
    ) {
        let browser = profile.and_then(|profile| {
            let owner = sessions.protocol_supervisor(instance)?;
            Browser::connect_target(profile, owner)
        });
        match browser {
            Some(browser) if browser.close() => {
                self.closed_browser = Some((instance.to_owned(), browser));
            }
            _ => crate::session::report_diagnostic("session_browser_clean_close_unconfirmed"),
        }
    }
    pub(crate) fn reconcile_close(&mut self, sessions: &ManagedSessions) {
        if let Some((id, browser)) = &self.closed_browser {
            let state = sessions.get(id);
            if state
                .as_ref()
                .is_none_or(|s| s.state != SessionState::Running)
            {
                if !(state.is_some_and(|s| s.cleanup == Some(CleanupState::Confirmed))
                    && browser.closed()
                    && mark_closed(&browser.profile).is_ok())
                {
                    crate::session::report_diagnostic("session_browser_snapshot_unconfirmed");
                }
                self.closed_browser = None;
            }
        }
    }
    pub(crate) fn drainable<'a>(
        &self,
        sessions: &ManagedSessions,
        identity: Option<&Path>,
        host: HostActivity<'a>,
    ) -> Option<&'a str> {
        if self.closed_browser.is_some() || self.blocks_host(identity) {
            return None;
        }
        host.idle_id(sessions)
    }
    pub(crate) fn idle_process<'a>(
        &'a self,
        sessions: &ManagedSessions,
        host: HostActivity<'a>,
    ) -> Option<&'a str> {
        if self.closed_browser.is_some() {
            return None;
        }
        if let Some(access) = &self.browser_access {
            if !matches!(host, HostActivity::Absent) {
                return None;
            }
            access.url()?;
            return access.ready_service(sessions);
        }
        host.idle_id(sessions)
    }
    pub(crate) fn gui(&self, sessions: &ManagedSessions) -> Option<serde_json::Value> {
        let access = self.browser_access.as_ref()?;
        if !self.connected() {
            return None;
        }
        access.ready_service(sessions)?;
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

    #[cfg(test)]
    pub(crate) fn inject_unknown_access(&mut self) -> (PathBuf, String) {
        let access = self.browser_access.as_mut().unwrap();
        access.uncertain = true;
        (
            access.directory.clone().unwrap(),
            access.service.clone().unwrap(),
        )
    }
    pub(crate) fn close_access(
        &mut self,
        sessions: &ManagedSessions,
        identity: Option<&Path>,
    ) -> String {
        if let Some(access) = self.browser_access.as_mut() {
            access.request_close(sessions);
            // Explicit close can re-observe a previous unknown close result.
            if access.closing_task.is_none() && access.close_attempted {
                access.close_attempted = false;
                access.uncertain = false;
            }
        } else if self.blocks_host(identity) {
            self.browser_access = Some(BrowserAccess::recovering());
        } else {
            self.access_failed = false;
        }
        self.access_status(sessions, identity)
    }

    pub(crate) fn access_status(
        &self,
        sessions: &ManagedSessions,
        identity: Option<&Path>,
    ) -> String {
        let Some(access) = &self.browser_access else {
            return if self.blocks_host(identity) {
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
        if let Some(url) = access.ready_url(sessions) {
            return format!("ready {url}\n");
        }
        "starting\n".into()
    }

    pub(crate) fn reconcile_access(
        &mut self,
        sessions: &Arc<ManagedSessions>,
        identity: Option<&Path>,
        consent: Option<String>,
        enabled: bool,
        host: HostActivity<'_>,
    ) -> AccessProgress {
        if self.browser_access.is_none() {
            return AccessProgress::Unchanged;
        }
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
                return AccessProgress::Unchanged;
            }
            if matches!(host, HostActivity::Busy) {
                return AccessProgress::Unchanged;
            }
            if matches!(host, HostActivity::Active { .. }) {
                return AccessProgress::DrainHost;
            }
            if self.closed_browser.is_some() || matches!(host, HostActivity::Settling) {
                return AccessProgress::Unchanged;
            }
            let Some(identity) = identity else {
                self.access_failed = true;
                self.browser_access = None;
                return AccessProgress::Unchanged;
            };
            match builtin_install::session_access_command(identity) {
                Ok((directory, command)) => {
                    access.directory = Some(directory);
                    let sessions = Arc::clone(sessions);
                    let (tx, rx) = mpsc::sync_channel(1);
                    if std::thread::Builder::new()
                        .name("rca-browser-access".into())
                        .spawn(move || {
                            let _ = tx.send(sessions.start_session_service(&command));
                        })
                        .is_ok()
                    {
                        access.starting = Some(rx);
                        return AccessProgress::Unchanged;
                    }
                    access.closing = true;
                    access.failed = true;
                }
                Err(_) => {
                    // A failed directory creation may have left a resource;
                    // only release admission if there is no persistent fence.
                    self.access_failed = true;
                    self.browser_access = None;
                    return AccessProgress::Unchanged;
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
                Err(TryRecvError::Empty) => return AccessProgress::Unchanged,
                Err(TryRecvError::Disconnected) => {
                    access.starting = None;
                    access.uncertain = true;
                    access.closing = true;
                    access.close_attempted = true;
                    return AccessProgress::Unchanged;
                }
            }
        }
        if let Some(id) = &access.service {
            if access.closing {
                sessions.request_stop(id);
            }
            match sessions.get(id) {
                Some(snapshot) if snapshot.state == SessionState::Running => {
                    return AccessProgress::Unchanged
                }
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
                    return AccessProgress::Unchanged;
                }
            }
        }
        if !access.closing {
            return AccessProgress::Unchanged;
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
                    return AccessProgress::Closed;
                }
                Ok(Err(_)) | Err(TryRecvError::Disconnected) => {
                    access.closing_task = None;
                    access.uncertain = true;
                    crate::session::report_diagnostic("session_browser_manual_close_unconfirmed");
                }
                Err(TryRecvError::Empty) => {}
            }
            return AccessProgress::Unchanged;
        }
        if access.close_attempted {
            return AccessProgress::Unchanged;
        }
        access.close_attempted = true;
        let recovery = access.directory.is_none() || access.service.is_none();
        let Some(identity) = identity.map(Path::to_owned) else {
            return AccessProgress::Unchanged;
        };
        let sessions = Arc::clone(sessions);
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
        AccessProgress::Unchanged
    }
}

/// A previous manual service may outlive the MCP instance or the RCA
/// process. Its private resource paths are a recovery fence, not a receipt.
pub(crate) fn manual_access_pending(identity_parent: &Path) -> bool {
    match fs::symlink_metadata(identity_parent.join("browser-gui")) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        _ => return true,
    }
    fs::read_dir(identity_parent).map_or(true, |entries| {
        entries.into_iter().any(|entry| {
            entry.map_or(true, |entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("browser-access-")
            })
        })
    })
}

/// Admission for the fixed host writer: the manual writer fence, native
/// singleton recovery and the installed Chrome version are one decision.
pub(crate) fn validate_host_profile(
    identity: &Path,
    profile: &Path,
    executable: Option<&Path>,
) -> Result<(), InstallError> {
    if manual_access_pending(identity) {
        return Err(InstallError::ManagedBrowser(
            "manual browser ownership unresolved",
        ));
    }
    if !host_lock_available(profile) {
        return Err(InstallError::ManagedBrowser(
            "host browser ownership unresolved",
        ));
    }
    if !executable.is_some_and(|executable| compatible_profile(profile, executable)) {
        return Err(InstallError::ManagedBrowser(
            "cached Chrome version newer or unknown",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod version_tests {
    use super::*;
    #[test]
    fn profile_version_comparison_is_numeric_and_strict() {
        assert!(chrome_version("158.0.10.0").unwrap() > chrome_version("158.0.9.999").unwrap());
        assert!(chrome_version("158.0.0").is_none());
        assert!(chrome_version("158.0.0.1 beta").is_none());
    }
    #[test]
    fn unknown_or_newer_profile_fails_before_launch() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let profile = dir.path().join("profile");
        fs::create_dir(&profile).unwrap();
        let executable = dir.path().join("chrome");
        fs::write(
            &executable,
            "#!/bin/sh\nprintf 'Google Chrome 158.0.10.0\\n'\n",
        )
        .unwrap();
        fs::set_permissions(&executable, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(compatible_profile(&profile, &executable));
        fs::write(profile.join("Local State"), "fixture").unwrap();
        assert!(!compatible_profile(&profile, &executable));
        fs::write(profile.join("Last Version"), "159.0.0.0").unwrap();
        assert!(!compatible_profile(&profile, &executable));
        fs::write(profile.join("Last Version"), "158.0.9.999").unwrap();
        assert!(compatible_profile(&profile, &executable));
        fs::write(profile.join("Last Version"), "158.0.10.0").unwrap();
        assert!(compatible_profile(&profile, &executable));
    }
}

#[cfg(test)]
mod close_evidence_tests {
    use super::*;

    #[test]
    fn host_lock_recovery_leaves_chrome_singleton_and_close_evidence_untouched() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let profile = root.path();
        let lock = profile.join("SingletonLock");
        assert!(host_lock_available(profile));
        let host = fs::read_to_string("/proc/sys/kernel/hostname").unwrap();
        let host = host.trim_end_matches('\n');
        let mut child = std::process::Command::new("/bin/true").spawn().unwrap();
        let dead = child.id();
        child.wait().unwrap();
        for (target, expected) in [
            (format!("{host}-{dead}"), true),
            (format!("{host}-{}", std::process::id()), false),
            (format!("{host}-0"), false),
            (format!("{host}-invalid"), false),
            (format!("{host}-other-{dead}"), false),
        ] {
            symlink(&target, &lock).unwrap();
            assert_eq!(host_lock_available(profile), expected, "{target}");
            assert_eq!(fs::read_link(&lock).unwrap(), PathBuf::from(target));
            assert!(!marker(profile).exists());
            fs::remove_file(&lock).unwrap();
        }
        fs::write(&lock, "unrecognized lock").unwrap();
        assert!(!host_lock_available(profile));
    }

    #[test]
    fn missing_or_crashed_preferences_cannot_authorize_handoff() {
        let root = tempfile::tempdir().unwrap();
        let profile = root.path().join("browser-profile");
        fs::create_dir_all(profile.join("Default")).unwrap();
        assert!(mark_closed(&profile).is_err());
        fs::write(
            profile.join("Default/Preferences"),
            br#"{"profile":{"exit_type":"Crashed"}}"#,
        )
        .unwrap();
        assert!(mark_closed(&profile).is_err());
        assert!(!marker(&profile).exists());
        fs::write(
            profile.join("Default/Preferences"),
            br#"{"profile":{"exit_type":"Normal"}}"#,
        )
        .unwrap();
        mark_closed(&profile).unwrap();
        assert_eq!(fs::read(marker(&profile)).unwrap(), b"closed\n");
    }
}
