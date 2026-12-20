//! Session-only local browser ownership and graceful close. Never exposes CDP
//! addresses or accepts a caller-selected port, process, profile or URL.
use crate::builtin_install::InstallError;
use crate::linux_managed::{LinuxManagedSessions as ManagedSessions, SessionState};
use crate::linux_supervisor::CleanupState;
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
/// unlink it here or treat stale-lock recovery as a clean-close receipt.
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
    // must also have committed its normal exit state before this writer's cleanup is confirmed.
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

fn running(sessions: &ManagedSessions, id: &str) -> bool {
    sessions
        .get(id)
        .is_some_and(|s| s.state == SessionState::Running)
}
#[derive(Default)]
pub(crate) struct SessionBrowser {
    closed_browser: Option<(String, Browser)>,
}
impl SessionBrowser {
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
        host: HostActivity<'a>,
    ) -> Option<&'a str> {
        if self.closed_browser.is_some() {
            return None;
        }
        host.idle_id(sessions)
    }
}

/// Admission for the fixed host browser: check local singleton recovery and Chrome compatibility.
pub(crate) fn validate_host_profile(
    profile: &Path,
    executable: Option<&Path>,
) -> Result<(), InstallError> {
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
    fn missing_or_crashed_preferences_cannot_mark_clean_close() {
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
