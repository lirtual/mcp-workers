//! Release-curated npm installation, staged activation, and local opt-out.
//! The existing managed process registry owns every executable child.
use crate::builtin_mcp::{BuiltinMcp, CHROME_DEVTOOLS};
#[cfg(target_os = "macos")]
use crate::darwin_managed::{DarwinManagedSessions as ManagedSessions, SessionState};
#[cfg(target_os = "linux")]
use crate::linux_managed::{LinuxManagedSessions as ManagedSessions, SessionState};
use crate::mcp_client::Client;
#[cfg(windows)]
use crate::windows_managed::{SessionState, WindowsManagedSessions as ManagedSessions};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, BufReader, Read, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const REGISTRY: &str = "https://registry.npmjs.org";
const NODE_ORIGIN: &str = "https://nodejs.org";
const INSTALL_LIMIT: Duration = Duration::from_secs(120);
const PROBE_LIMIT: Duration = Duration::from_secs(45);

#[derive(Debug, thiserror::Error)]
pub enum InstallError {
    #[error("built-in MCP is disabled for this device")]
    NotEnabled,
    #[error("legacy MCP state is ambiguous; explicitly enable or disable it")]
    LegacyPolicy,
    #[error("built-in MCP requires an ordinary user account")]
    Account,
    #[error("unsafe or unavailable local installation state")]
    State,
    #[error("managed browser unavailable: {0}")]
    ManagedBrowser(&'static str),
    #[error("official npm latest metadata unavailable or invalid")]
    Metadata,
    #[error("compatible Node runtime unavailable")]
    Runtime,
    #[error("{0} failed")]
    RuntimeStage(&'static str),
    #[error("npm installation or integrity check failed")]
    Package,
    #[error("candidate MCP protocol or tool check failed")]
    Probe,
    #[error("candidate MCP {stage} failed: {reason}")]
    ProbeStage {
        stage: &'static str,
        reason: &'static str,
        incompatible: bool,
    },
    #[error(
        "{phase} failed ({reason}, exit code {exit_code:?}); inspect managed session {session_id}"
    )]
    CommandFailed {
        phase: &'static str,
        reason: &'static str,
        exit_code: Option<i32>,
        session_id: String,
    },
    #[error("built-in MCP installation already in progress; retry only with a fresh intent after it settles")]
    Busy,
    #[error("installation cancelled")]
    Cancelled,
    #[error("{phase} cleanup uncertain: {session_id}")]
    Owned {
        phase: &'static str,
        session_id: String,
    },
}
type Result<T> = std::result::Result<T, InstallError>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum BrowserKind {
    Chrome,
    Edge,
}
impl BrowserKind {
    fn private_dirs(self) -> (&'static str, &'static str) {
        match self {
            Self::Chrome => ("managed-home", "browser-profile"),
            Self::Edge => ("managed-home-edge", "browser-profile-edge"),
        }
    }
}
#[derive(Clone, Debug)]
struct ManagedBrowser {
    kind: BrowserKind,
    executable: PathBuf,
}
// The curated descriptor owns the one managed launch and internal probe.
#[derive(Clone, Copy)]
struct Config<'a> {
    builtin: BuiltinMcp,
    bin: &'static str,
    probe_args: &'static [&'static str],
    launch_args: &'static [&'static str],
    browser: Option<&'a ManagedBrowser>,
    session_browser_root: Option<&'a Path>,
    probe_tool: &'static str,
    node_compatible: fn(&str) -> bool,
}
const ISOLATED: &[&str] = &[
    "--headless",
    "--isolated",
    "--no-usage-statistics",
    "--no-performance-crux",
];
// The official MCP owns the browser and pipe connection for PWA tools.
// A persistent user-data directory is independent of the installed package.
const CHROME_MANAGED: &[&str] = &[
    #[cfg(not(windows))]
    "--headless",
    "--categoryPwa",
    "--categoryExtensions",
    "--categoryWebauthn",
    "--no-usage-statistics",
    "--no-performance-crux",
];
const CHROME: Config<'static> = Config {
    builtin: CHROME_DEVTOOLS,
    bin: "chrome-devtools-mcp",
    probe_args: ISOLATED,
    launch_args: CHROME_MANAGED,
    browser: None,
    session_browser_root: None,
    probe_tool: "list_pages",
    node_compatible: compatible_node,
};
const CURATED: &[Config<'static>] = &[CHROME];
fn curated(id: &str) -> Option<Config<'static>> {
    CURATED.iter().copied().find(|c| c.builtin.id == id)
}
fn ordinary_account() -> Result<()> {
    #[cfg(unix)]
    if unsafe { libc::geteuid() } == 0 {
        return Err(InstallError::Account);
    }
    #[cfg(windows)]
    if crate::is_windows_system_identity().map_err(|_| InstallError::Account)? {
        return Err(InstallError::Account);
    }
    Ok(())
}
fn random_name(prefix: &str) -> Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| InstallError::State)?;
    Ok(format!(
        "{prefix}{}",
        bytes.iter().map(|b| format!("{b:02x}")).collect::<String>()
    ))
}
fn valid_slot(s: &str) -> bool {
    s.strip_prefix("package-").is_some_and(|v| {
        v.len() == 32
            && v.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}
fn version_parts(s: &str) -> Option<[u32; 3]> {
    let parts: Vec<_> = s.split('.').collect();
    if parts.len() != 3
        || parts.iter().any(|p| {
            p.is_empty()
                || !p.bytes().all(|b| b.is_ascii_digit())
                || (p.len() > 1 && p.starts_with('0'))
        })
    {
        return None;
    }
    Some([
        parts[0].parse().ok()?,
        parts[1].parse().ok()?,
        parts[2].parse().ok()?,
    ])
}
fn compatible_node(s: &str) -> bool {
    version_parts(s.trim().strip_prefix('v').unwrap_or("")).is_some_and(|[major, minor, _]| {
        (major == 20 && minor >= 19) || (major == 22 && minor >= 12) || major >= 23
    })
}
fn private_path(path: &Path, dir: bool) -> Result<()> {
    if !path.is_absolute() {
        return Err(InstallError::State);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let m = fs::symlink_metadata(path).map_err(|_| InstallError::State)?;
        if (if dir { !m.is_dir() } else { !m.is_file() })
            || m.file_type().is_symlink()
            || m.uid() != unsafe { libc::geteuid() }
            || m.mode() & 0o077 != 0
            || (!dir && m.nlink() != 1)
            || fs::canonicalize(path).ok().as_deref() != Some(path)
        {
            return Err(InstallError::State);
        }
    }
    #[cfg(windows)]
    crate::validate_windows_private_path(path, dir).map_err(|_| InstallError::State)?;
    Ok(())
}
fn private_directory(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => (),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                fs::DirBuilder::new()
                    .mode(0o700)
                    .create(path)
                    .map_err(|_| InstallError::State)?;
            }
            #[cfg(windows)]
            {
                fs::create_dir(path).map_err(|_| InstallError::State)?;
                crate::seal_new_windows_private_directory(path).map_err(|_| InstallError::State)?;
            }
        }
        Err(_) => return Err(InstallError::State),
    }
    private_path(path, true)
}
// Release explicitly when this owner finishes: a concurrent fork can retain
// the same open file description until exec, delaying close-only unlock.
struct PrivateLock(fs::File);

impl Drop for PrivateLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

// Shared runtime and package preparation must not overlap even if an old
// WSS executor has cancelled its worker but a bounded network read is still
// returning. Retain the OS-owned crash fallback; never unlink the lock.
fn installation_lock(root: &Path) -> Result<PrivateLock> {
    private_lock(root, "installation.lock")
}
fn private_lock(root: &Path, name: &str) -> Result<PrivateLock> {
    private_path(root, true)?;
    let path = root.join(name);
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = match fs::symlink_metadata(&path) {
        Ok(_) => {
            private_path(&path, false)?;
            options.open(&path).map_err(|_| InstallError::State)?
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            match options.create_new(true).open(&path) {
                Ok(file) => {
                    #[cfg(windows)]
                    crate::seal_new_windows_private_file(&path).map_err(|_| InstallError::State)?;
                    private_path(&path, false)?;
                    file
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    private_path(&path, false)?;
                    fs::OpenOptions::new()
                        .read(true)
                        .write(true)
                        .open(&path)
                        .map_err(|_| InstallError::State)?
                }
                Err(_) => return Err(InstallError::State),
            }
        }
        Err(_) => return Err(InstallError::State),
    };
    match file.try_lock() {
        Ok(()) => Ok(PrivateLock(file)),
        Err(std::fs::TryLockError::WouldBlock) => Err(InstallError::Busy),
        Err(_) => Err(InstallError::State),
    }
}
fn staging_name(name: &str, prefix: &str) -> bool {
    name.strip_prefix(prefix).is_some_and(|s| {
        s.len() == 32
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}
fn clean_node_stages(root: &Path, check: &impl Fn() -> bool) -> Result<()> {
    for entry in fs::read_dir(root).map_err(|_| InstallError::State)? {
        active(check)?;
        let entry = entry.map_err(|_| InstallError::State)?;
        if entry
            .file_name()
            .to_str()
            .is_some_and(|name| staging_name(name, ".node-"))
            && private_path(&entry.path(), true).is_ok()
        {
            fs::remove_dir_all(entry.path()).map_err(|_| InstallError::State)?;
        }
    }
    Ok(())
}

fn read_record<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(InstallError::State),
        Ok(m) if m.len() > 16384 => return Err(InstallError::State),
        Ok(_) => (),
    }
    private_path(path, false)?;
    serde_json::from_reader(
        fs::File::open(path)
            .map_err(|_| InstallError::State)?
            .take(16384),
    )
    .map(Some)
    .map_err(|_| InstallError::State)
}
fn write_record(path: &Path, record: &impl Serialize) -> Result<()> {
    let bytes = serde_json::to_vec(record).map_err(|_| InstallError::State)?;
    #[cfg(windows)]
    return crate::replace_windows_private_record(path, &bytes).map_err(|_| InstallError::State);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let parent = path.parent().ok_or(InstallError::State)?;
        private_path(parent, true)?;
        if fs::symlink_metadata(path).is_ok() {
            private_path(path, false)?;
        }
        let stage = parent.join(random_name(".record-")?);
        let result = (|| -> io::Result<()> {
            let mut f = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&stage)?;
            f.write_all(&bytes)?;
            f.sync_all()?;
            drop(f);
            fs::rename(&stage, path)?;
            fs::File::open(parent)?.sync_all()
        })();
        if result.is_err() {
            let _ = fs::remove_file(&stage);
        }
        result.map_err(|_| InstallError::State)
    }
}
#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Consent {
    device_id: String,
    mcp_id: String,
    package: String,
    generation: String,
    // Enabled records remain readable by the preceding Agent release.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    disabled: bool,
}
fn package_dir(identity_parent: &Path, builtin: BuiltinMcp) -> PathBuf {
    identity_parent.join("builtin-mcp").join(builtin.id)
}

enum LocalPolicy {
    Fresh,
    LegacyMissing,
    Recorded(Consent),
}
fn policy(identity_parent: &Path, device_id: &str, builtin: BuiltinMcp) -> Result<LocalPolicy> {
    ordinary_account()?;
    if !crate::identity::valid_device_id(device_id) {
        return Err(InstallError::State);
    }
    private_path(identity_parent, true)?;
    let shared = identity_parent.join("builtin-mcp");
    let dir = package_dir(identity_parent, builtin);
    for path in [&shared, &dir] {
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(LocalPolicy::Fresh),
            Ok(_) => private_path(path, true)?,
            Err(_) => return Err(InstallError::State),
        }
    }
    let Some(v) = read_record::<Consent>(&dir.join("owner.json"))? else {
        // Old disable removed only the record, never its directory.
        return Ok(LocalPolicy::LegacyMissing);
    };
    if v.device_id != device_id
        || v.mcp_id != builtin.id
        || v.package != builtin.npm_package
        || v.generation.len() != 32
        || !v.generation.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(InstallError::State);
    }
    Ok(LocalPolicy::Recorded(v))
}

fn write_policy(
    identity_parent: &Path,
    device_id: &str,
    builtin: BuiltinMcp,
    disabled: bool,
) -> Result<String> {
    let shared = identity_parent.join("builtin-mcp");
    private_directory(&shared)?;
    let dir = package_dir(identity_parent, builtin);
    let record = Consent {
        device_id: device_id.into(),
        mcp_id: builtin.id.into(),
        package: builtin.npm_package.into(),
        generation: random_name("")?,
        disabled,
    };
    match fs::symlink_metadata(&dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            // Publish the first policy and its directory together. An interrupted
            // initialization must never resemble a legacy opt-out. The policy
            // lock serializes this transaction with explicit enable/disable.
            let stage = shared.join(format!(".{}-policy-init", builtin.id));
            match fs::symlink_metadata(&stage) {
                Ok(_) => {
                    private_path(&stage, true)?;
                    fs::remove_dir_all(&stage).map_err(|_| InstallError::State)?;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(_) => return Err(InstallError::State),
            }
            private_directory(&stage)?;
            write_record(&stage.join("owner.json"), &record)?;
            fs::rename(&stage, &dir).map_err(|_| InstallError::State)?;
            #[cfg(unix)]
            fs::File::open(&shared)
                .and_then(|f| f.sync_all())
                .map_err(|_| InstallError::State)?;
        }
        Ok(_) => {
            private_path(&dir, true)?;
            write_record(&dir.join("owner.json"), &record)?;
        }
        Err(_) => return Err(InstallError::State),
    }
    Ok(record.generation)
}

// Called only after a real start is admitted by the signed device lease.
// Serialize initialization with local restriction changes, without holding
// the lock during installation or cancellation.
pub(crate) fn admit_generation(
    identity_parent: &Path,
    device_id: &str,
    builtin: BuiltinMcp,
) -> Result<String> {
    ordinary_account()?;
    let _lock = private_lock(identity_parent, "builtin-mcp-policy.lock")?;
    match policy(identity_parent, device_id, builtin)? {
        LocalPolicy::Fresh => write_policy(identity_parent, device_id, builtin, false),
        LocalPolicy::Recorded(v) if !v.disabled => Ok(v.generation),
        LocalPolicy::Recorded(_) => Err(InstallError::NotEnabled),
        LocalPolicy::LegacyMissing => Err(InstallError::LegacyPolicy),
    }
}
fn set_policy(identity_parent: &Path, device_id: &str, id: &str, disabled: bool) -> Result<()> {
    ordinary_account()?;
    let config = curated(id).ok_or(InstallError::NotEnabled)?;
    let _lock = private_lock(identity_parent, "builtin-mcp-policy.lock")?;
    match policy(identity_parent, device_id, config.builtin)? {
        LocalPolicy::Recorded(v) if v.disabled == disabled => Ok(()),
        _ => write_policy(identity_parent, device_id, config.builtin, disabled).map(|_| ()),
    }
}

/// Explicitly lift the local restriction; no separate confirmation is needed.
pub fn enable(identity_parent: &Path, device_id: &str, id: &str) -> Result<()> {
    set_policy(identity_parent, device_id, id, false)
}
/// Disable just this built-in, retaining installed packages and historical receipts.
pub fn disable(identity_parent: &Path, device_id: &str, id: &str) -> Result<()> {
    set_policy(identity_parent, device_id, id, true)
}
/// Validate the actual installed identity before changing local restriction.
pub fn set_enabled_from_identity(key: &Path, id: &str, enabled: bool) -> Result<()> {
    ordinary_account()?;
    private_path(key, false)?;
    let sidecar = PathBuf::from(format!("{}.device-id", text(key)?));
    private_path(&sidecar, false)?;
    let read = |path: &Path, max: u64| -> Result<String> {
        if fs::metadata(path).map_err(|_| InstallError::State)?.len() > max {
            return Err(InstallError::State);
        }
        fs::read_to_string(path).map_err(|_| InstallError::State)
    };
    let pem = read(key, 8192)?;
    let device = read(&sidecar, 128)?;
    let device = device.trim();
    if !crate::identity::valid_device_id(device)
        || crate::identity::signed_session_proof(&pem, device, "ABCDEFGHIJKLMNOPQRSTUVWX").is_err()
    {
        return Err(InstallError::State);
    }
    let parent = key.parent().ok_or(InstallError::State)?;
    if enabled {
        enable(parent, device, id)
    } else {
        disable(parent, device, id)?;
        println!("Built-in MCP disabled; process cleanup is asynchronous. Check existing managed session status to confirm termination.");
        Ok(())
    }
}

pub(crate) fn installed_launches(
    parent: &Path,
    device_id: &str,
) -> Vec<crate::builtin_mcp::BuiltinMcpLaunch> {
    CURATED
        .iter()
        .map(|config| crate::builtin_mcp::BuiltinMcpLaunch::Installed {
            builtin: config.builtin,
            identity_parent: parent.to_path_buf(),
            device_id: device_id.to_owned(),
        })
        .collect()
}

pub fn is_enabled(identity_parent: &Path, device_id: &str, builtin: BuiltinMcp) -> bool {
    consent_generation(identity_parent, device_id, builtin).is_some()
}

pub(crate) fn consent_generation(
    identity_parent: &Path,
    device_id: &str,
    builtin: BuiltinMcp,
) -> Option<String> {
    match policy(identity_parent, device_id, builtin).ok()? {
        LocalPolicy::Recorded(v) if !v.disabled => Some(v.generation),
        _ => None,
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct NodeRuntime {
    node: PathBuf,
    npm: PathBuf,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Slot {
    directory: String,
    version: String,
    integrity: String,
    runtime: NodeRuntime,
    #[serde(default)]
    incompatible: bool,
    // Interpreted from a private per-package marker. Keep the legacy record
    // shape and make unverified slots ineligible to legacy readers.
    #[serde(skip)]
    browser_probe_pending: bool,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Installed {
    current: Slot,
    previous: Option<Slot>,
}
impl Slot {
    fn rejected(&self) -> bool {
        self.incompatible && !self.browser_probe_pending
    }
    fn pending_marker(&self, dir: &Path) -> PathBuf {
        dir.join(&self.directory).join("browser-probe-pending.json")
    }
}

fn read_installed(dir: &Path) -> Result<Option<Installed>> {
    let Some(mut record) = read_record::<Installed>(&dir.join("active.json"))? else {
        return Ok(None);
    };
    if !valid_slot(&record.current.directory)
        || record
            .previous
            .as_ref()
            .is_some_and(|p| !valid_slot(&p.directory) || p.directory == record.current.directory)
    {
        return Err(InstallError::State);
    }
    for slot in std::iter::once(&mut record.current).chain(record.previous.iter_mut()) {
        if slot.incompatible {
            slot.browser_probe_pending = match read_record::<bool>(&slot.pending_marker(dir))? {
                None => false,
                Some(true) => true,
                Some(false) => return Err(InstallError::State),
            };
        }
    }
    Ok(Some(record))
}

// Keep the last fully verified candidate; prefer the newest within that class.
fn previous_candidates(old: Option<&Installed>) -> Vec<&Slot> {
    let mut candidates: Vec<_> = old
        .into_iter()
        .flat_map(|s| std::iter::once(&s.current).chain(s.previous.iter()))
        .filter(|s| !s.rejected())
        .collect();
    candidates.sort_by_key(|slot| slot.browser_probe_pending);
    candidates
}

#[derive(Debug, Deserialize)]
struct Latest {
    name: String,
    version: String,
    dist: Distribution,
}
#[derive(Debug, Deserialize)]
struct Distribution {
    integrity: String,
}

fn network() -> Result<reqwest::blocking::Client> {
    reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|_| InstallError::Metadata)
}
fn fetch(client: &reqwest::blocking::Client, url: &str, max: usize) -> Result<Vec<u8>> {
    let response = client.get(url).send().map_err(|_| InstallError::Metadata)?;
    if !response.status().is_success() {
        return Err(InstallError::Metadata);
    }
    let mut buf = Vec::new();
    response
        .take(max as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|_| InstallError::Metadata)?;
    if buf.len() > max {
        return Err(InstallError::Metadata);
    }
    Ok(buf)
}
fn valid_integrity(value: &str) -> bool {
    use base64::Engine;
    value
        .strip_prefix("sha512-")
        .and_then(|s| base64::engine::general_purpose::STANDARD.decode(s).ok())
        .is_some_and(|v| v.len() == 64)
}
fn metadata(config: Config, tag: &str) -> Result<Latest> {
    let mut url = url::Url::parse(REGISTRY).map_err(|_| InstallError::Metadata)?;
    url.path_segments_mut()
        .map_err(|_| InstallError::Metadata)?
        .push(config.builtin.npm_package)
        .push(tag);
    let data: Latest = serde_json::from_slice(&fetch(&network()?, url.as_str(), 256 * 1024)?)
        .map_err(|_| InstallError::Metadata)?;
    if data.name != config.builtin.npm_package
        || version_parts(&data.version).is_none()
        || !valid_integrity(&data.dist.integrity)
    {
        return Err(InstallError::Metadata);
    }
    Ok(data)
}

fn quote(value: &str) -> String {
    #[cfg(unix)]
    return format!("'{}'", value.replace(char::from(39), r#"'"'"'"#));
    #[cfg(windows)]
    return format!("'{}'", value.replace(char::from(39), "''"));
}
fn text(path: &Path) -> Result<&str> {
    path.to_str().ok_or(InstallError::State)
}
#[derive(Clone, Copy)]
enum ChildHome {
    Private,
    // Windows Chrome must resolve its genuine OS known folders to prove
    // the explicit browser data directory is not the default profile.
    BrowserPrivate,
    #[cfg(target_os = "linux")]
    FixedUbuntuBrowser,
}
fn command(
    executable: &Path,
    args: &[String],
    home: &Path,
    work: &Path,
    home_policy: ChildHome,
) -> Result<String> {
    let argv = args.iter().map(|v| quote(v)).collect::<Vec<_>>().join(" ");
    #[cfg(unix)]
    {
        let bin = executable.parent().ok_or(InstallError::State)?;
        let path = format!("{}:/usr/bin:/bin", text(bin)?);
        // Do not pass inherited Agent credentials, NODE_OPTIONS or npm config.
        let home = text(home)?;
        let work = text(work)?;
        #[cfg(target_os = "linux")]
        let prefix = if matches!(home_policy, ChildHome::FixedUbuntuBrowser) {
            // The existing managed supervisor owns both MCP and its display.
            // xvfb-run selects an unused display and creates private Xauthority.
            // Keep diagnostics off the protocol stdout.
            "/usr/bin/xvfb-run -a -e /dev/stderr "
        } else {
            ""
        };
        #[cfg(not(target_os = "linux"))]
        let prefix = {
            let _ = home_policy;
            ""
        };
        Ok(format!(
            "cd {} && exec /usr/bin/env -i PATH={} HOME={} TMPDIR=/tmp CI=1 LANG=C.UTF-8 {}{} {}",
            quote(work),
            quote(&path),
            quote(home),
            prefix,
            quote(text(executable)?),
            argv
        ))
    }
    #[cfg(windows)]
    {
        let allow="SystemRoot,WINDIR,ProgramFiles,ProgramFiles(x86),ProgramW6432,COMSPEC,LOCALAPPDATA,APPDATA,USERPROFILE,HOMEDRIVE,HOMEPATH,TEMP,TMP";
        let bin = text(executable.parent().ok_or(InstallError::State)?)?;
        // PowerShell redirected progress records (CLIXML) contaminate
        // machine-readable Node version output. Suppress only wrapper
        // progress, never child stderr or command failures.
        let mut cmd=format!("$ProgressPreference='SilentlyContinue'; $keep='{}' -split ','; Get-ChildItem Env: | Where-Object {{ $keep -notcontains $_.Name }} | ForEach-Object {{ [Environment]::SetEnvironmentVariable($_.Name,$null,'Process') }}; $env:PATH={}+';'+$env:SystemRoot+'\\System32'; $env:CI='1'; Set-Location -LiteralPath {}; ",allow,quote(bin),quote(text(work)?));
        {
            cmd.push_str(&format!("$env:HOME={0}; $env:LOCALAPPDATA={0}; $env:APPDATA={0}; $env:TEMP={0}; $env:TMP={0}; ",quote(text(home)?)));
            // Do not spoof USERPROFILE for Chrome. Doing so makes Chrome
            // reject even an explicit non-default user-data directory and
            // prevents its native CDP pipe from responding. Installation
            // commands retain the fully private environment.
            if matches!(home_policy, ChildHome::Private) {
                cmd.push_str(&format!("$env:USERPROFILE={}; ", quote(text(home)?)));
            }
        }
        cmd.push_str(&format!(
            "& {} {}; exit $LASTEXITCODE",
            quote(text(executable)?),
            argv
        ));
        Ok(cmd)
    }
}
fn active(check: &impl Fn() -> bool) -> Result<()> {
    if check() {
        Ok(())
    } else {
        Err(InstallError::Cancelled)
    }
}
fn launch_error(
    error: crate::protocol_io::LaunchError,
    kind: InstallError,
    phase: &'static str,
) -> InstallError {
    error
        .session_id
        .map_or(kind, |session_id| InstallError::Owned { phase, session_id })
}
fn settled(
    sessions: &ManagedSessions,
    id: &str,
    limit: Instant,
    phase: &'static str,
) -> Result<()> {
    loop {
        match sessions.get(id) {
            Some(s) if matches!(s.state, SessionState::Completed | SessionState::Failed) => {
                return Ok(())
            }
            Some(s) if s.state == SessionState::Running && Instant::now() < limit => {
                std::thread::sleep(Duration::from_millis(30))
            }
            _ => {
                return Err(InstallError::Owned {
                    phase,
                    session_id: id.into(),
                })
            }
        }
    }
}
fn run(
    sessions: &ManagedSessions,
    cmd: &str,
    check: &impl Fn() -> bool,
    kind: InstallError,
) -> Result<String> {
    run_with_limit(sessions, cmd, check, kind, INSTALL_LIMIT)
}
fn run_with_limit(
    sessions: &ManagedSessions,
    cmd: &str,
    check: &impl Fn() -> bool,
    kind: InstallError,
    limit: Duration,
) -> Result<String> {
    active(check)?;
    let phase = match &kind {
        InstallError::Package => "npm installation",
        InstallError::Runtime => "Node runtime operation",
        InstallError::RuntimeStage(stage) => stage,
        _ => "managed installation command",
    };
    let start = sessions
        .start_owned(cmd)
        .map_err(|e| launch_error(e, kind, phase))?;
    let id = &start.session_id;
    let deadline = Instant::now() + limit;
    loop {
        if !check() || Instant::now() >= deadline {
            sessions.request_stop(id);
            settled(sessions, id, Instant::now() + Duration::from_secs(7), phase)?;
            return if check() {
                Err(InstallError::CommandFailed {
                    phase,
                    reason: "deadline exceeded; cleanup confirmed",
                    exit_code: sessions.get(id).and_then(|s| s.exit_code),
                    session_id: id.clone(),
                })
            } else {
                Err(InstallError::Cancelled)
            };
        }
        match sessions.get(id) {
            Some(s) if s.state == SessionState::Running => {
                std::thread::sleep(Duration::from_millis(30))
            }
            Some(s) if matches!(s.state, SessionState::Completed | SessionState::Failed) => {
                if s.exit_code != Some(0) {
                    return Err(InstallError::CommandFailed {
                        phase,
                        reason: "nonzero exit; cleanup confirmed",
                        exit_code: s.exit_code,
                        session_id: id.clone(),
                    });
                }
                let page = sessions
                    .read_output(id, 0, 65536)
                    .map_err(|_| InstallError::State)?
                    .ok_or(InstallError::State)?
                    .page;
                return Ok(page.output);
            }
            _ => {
                return Err(InstallError::Owned {
                    phase,
                    session_id: id.clone(),
                })
            }
        }
    }
}
fn executable_file(path: &Path) -> bool {
    let Ok(m) = fs::symlink_metadata(path) else {
        return false;
    };
    if !m.is_file() || m.file_type().is_symlink() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if ![0, unsafe { libc::geteuid() }].contains(&m.uid()) || m.mode() & 0o022 != 0 {
            return false;
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    true
}
fn trusted_system_file(path: &Path) -> bool {
    if !executable_file(path) {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        path.ancestors().skip(1).all(|p| {
            fs::symlink_metadata(p).is_ok_and(|m| {
                m.is_dir()
                    && !m.file_type().is_symlink()
                    && [0, unsafe { libc::geteuid() }].contains(&m.uid())
                    && m.mode() & 0o022 == 0
            })
        })
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        let Some(base) = std::env::var_os("ProgramFiles").map(PathBuf::from) else {
            return false;
        };
        path.starts_with(base.join("nodejs"))
            && path
                .ancestors()
                .take_while(|p| !p.as_os_str().is_empty())
                .all(|p| fs::symlink_metadata(p).is_ok_and(|m| m.file_attributes() & 0x400 == 0))
    }
}
impl NodeRuntime {
    fn paths(base: &Path) -> Self {
        #[cfg(unix)]
        return Self {
            node: base.join("bin/node"),
            npm: base.join("lib/node_modules/npm/bin/npm-cli.js"),
        };
        #[cfg(windows)]
        return Self {
            node: base.join("node.exe"),
            npm: base.join("node_modules/npm/bin/npm-cli.js"),
        };
    }
    fn trusted(&self, root: &Path) -> bool {
        if self.node.starts_with(root) && self.npm.starts_with(root) {
            if !executable_file(&self.node) || !executable_file(&self.npm) {
                return false;
            }
            #[cfg(unix)]
            return [self.node.as_path(), self.npm.as_path()]
                .iter()
                .all(|p| fs::canonicalize(p).ok().as_deref() == Some(*p));
            #[cfg(windows)]
            return crate::validate_windows_private_path(&self.node, false).is_ok()
                && crate::validate_windows_private_path(&self.npm, false).is_ok();
        }
        trusted_system_file(&self.node) && trusted_system_file(&self.npm)
    }
    fn verify_version(
        &self,
        root: &Path,
        config: Config,
        sessions: &ManagedSessions,
        check: &impl Fn() -> bool,
    ) -> Result<()> {
        if !self.trusted(root) {
            return Err(InstallError::RuntimeStage("Node runtime file validation"));
        }
        let version = run(
            sessions,
            &command(
                &self.node,
                &["--version".into()],
                root,
                root,
                ChildHome::Private,
            )?,
            check,
            InstallError::RuntimeStage("Node runtime version command"),
        )?;
        if !(config.node_compatible)(&version) {
            return Err(InstallError::RuntimeStage(
                "Node runtime version output validation",
            ));
        }
        Ok(())
    }
    fn compatible(
        &self,
        root: &Path,
        config: Config,
        sessions: &ManagedSessions,
        check: &impl Fn() -> bool,
    ) -> Result<bool> {
        match self.verify_version(root, config, sessions, check) {
            Ok(()) => Ok(true),
            Err(
                e @ (InstallError::Owned { .. } | InstallError::Cancelled | InstallError::State),
            ) => Err(e),
            Err(_) => Ok(false),
        }
    }
}
fn system_runtimes() -> Vec<NodeRuntime> {
    #[cfg(unix)]
    return std::env::var_os("PATH")
        .map(|p| {
            std::env::split_paths(&p)
                .filter_map(|dir| {
                    let node = fs::canonicalize(dir.join("node")).ok()?;
                    let base = node.parent()?.parent()?;
                    let npm =
                        fs::canonicalize(base.join("lib/node_modules/npm/bin/npm-cli.js")).ok()?;
                    Some(NodeRuntime { node, npm })
                })
                .collect()
        })
        .unwrap_or_default();
    #[cfg(windows)]
    return std::env::var_os("ProgramFiles")
        .map(|p| vec![NodeRuntime::paths(&PathBuf::from(p).join("nodejs"))])
        .unwrap_or_default();
}
fn node_target() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => "linux-x64.tar.gz",
        ("linux", "aarch64") => "linux-arm64.tar.gz",
        ("macos", "x86_64") => "darwin-x64.tar.gz",
        ("macos", "aarch64") => "darwin-arm64.tar.gz",
        ("windows", "x86_64") => "win-x64.zip",
        _ => "",
    }
}
fn node_asset(sums: &str, target: &str) -> Result<(String, String, String)> {
    if target.is_empty() {
        return Err(InstallError::Runtime);
    }
    let suffix = format!("-{target}");
    let mut matches = sums.lines().filter_map(|line| {
        let (hash, name) = line.split_once("  ")?;
        let version = name.strip_prefix("node-v")?.strip_suffix(&suffix)?;
        if hash.len() != 64
            || !hash.bytes().all(|b| b.is_ascii_hexdigit())
            || !matches!(version_parts(version), Some([24, _, _]))
        {
            return None;
        }
        Some((version.to_owned(), name.to_owned(), hash.to_owned()))
    });
    let one = matches.next().ok_or(InstallError::Runtime)?;
    if matches.next().is_some() {
        return Err(InstallError::Runtime);
    }
    Ok(one)
}
fn download_node(
    root: &Path,
    config: Config,
    sessions: &ManagedSessions,
    check: &impl Fn() -> bool,
) -> Result<NodeRuntime> {
    active(check)?;
    let client = network()
        .map_err(|_| InstallError::RuntimeStage("Node runtime HTTP client initialization"))?;
    let sums = fetch(
        &client,
        &format!("{NODE_ORIGIN}/dist/latest-v24.x/SHASUMS256.txt"),
        64 * 1024,
    )
    .map_err(|_| InstallError::RuntimeStage("Node runtime checksum manifest fetch"))?;
    let (version, asset, hash) = node_asset(
        std::str::from_utf8(&sums)
            .map_err(|_| InstallError::RuntimeStage("Node runtime checksum manifest decoding"))?,
        node_target(),
    )
    .map_err(|_| InstallError::RuntimeStage("Node runtime archive selection"))?;
    let target = root.join(format!("node-{version}"));
    let installed = NodeRuntime::paths(&target);
    if target.exists() {
        installed.verify_version(root, config, sessions, check)?;
        return Ok(installed);
    }
    let stage = root.join(random_name(".node-")?);
    private_directory(&stage)?;
    let outcome = (|| {
        let file = stage.join(&asset);
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&file)
            .map_err(|_| InstallError::RuntimeStage("Node runtime archive creation"))?;
        let mut response = client
            .get(format!("{NODE_ORIGIN}/dist/v{version}/{asset}"))
            .send()
            .map_err(|_| InstallError::RuntimeStage("Node runtime archive request"))?;
        if !response.status().is_success() {
            return Err(InstallError::RuntimeStage(
                "Node runtime archive HTTP response",
            ));
        }
        let mut digest = Sha256::new();
        let mut total = 0usize;
        let mut buf = [0u8; 65536];
        loop {
            active(check)?;
            let n = response
                .read(&mut buf)
                .map_err(|_| InstallError::RuntimeStage("Node runtime archive read"))?;
            if n == 0 {
                break;
            }
            total += n;
            if total > 96 * 1024 * 1024 {
                return Err(InstallError::RuntimeStage(
                    "Node runtime archive size validation",
                ));
            }
            digest.update(&buf[..n]);
            out.write_all(&buf[..n])
                .map_err(|_| InstallError::RuntimeStage("Node runtime archive write"))?;
        }
        out.sync_all()
            .map_err(|_| InstallError::RuntimeStage("Node runtime archive sync"))?;
        drop(out);
        if format!("{:x}", digest.finalize()) != hash {
            return Err(InstallError::RuntimeStage(
                "Node runtime archive SHA-256 validation",
            ));
        }
        #[cfg(unix)]
        let tar = PathBuf::from("/usr/bin/tar");
        #[cfg(windows)]
        let tar = PathBuf::from(
            std::env::var_os("SystemRoot")
                .ok_or(InstallError::RuntimeStage("Node runtime extractor lookup"))?,
        )
        .join("System32/tar.exe");
        run(
            sessions,
            &command(
                &tar,
                &[
                    "-xf".into(),
                    text(&file)?.into(),
                    "-C".into(),
                    text(&stage)?.into(),
                ],
                &stage,
                &stage,
                ChildHome::Private,
            )?,
            check,
            InstallError::RuntimeStage("Node runtime archive extraction"),
        )?;
        let unpacked = stage.join(asset.trim_end_matches(".tar.gz").trim_end_matches(".zip"));
        let candidate = NodeRuntime::paths(&unpacked);
        candidate.verify_version(root, config, sessions, check)?;
        active(check)?;
        match fs::rename(&unpacked, &target) {
            Ok(()) => (),
            Err(_) if installed.compatible(root, config, sessions, check)? => (),
            Err(_) => return Err(InstallError::RuntimeStage("Node runtime activation")),
        }
        Ok(installed)
    })();
    if !matches!(outcome, Err(InstallError::Owned { .. })) {
        let _ = fs::remove_dir_all(&stage);
    }
    outcome
}
fn runtime(
    root: &Path,
    config: Config,
    old: Option<&Slot>,
    sessions: &ManagedSessions,
    check: &impl Fn() -> bool,
) -> Result<NodeRuntime> {
    if let Some(old) = old {
        if old.runtime.compatible(root, config, sessions, check)? {
            return Ok(old.runtime.clone());
        }
    }
    for candidate in system_runtimes() {
        if candidate.compatible(root, config, sessions, check)? {
            return Ok(candidate);
        }
    }
    download_node(root, config, sessions, check)
}
fn bounded_json(path: &Path, max: u64) -> Result<Value> {
    if !executable_file(path) || fs::metadata(path).map_err(|_| InstallError::Package)?.len() > max
    {
        return Err(InstallError::Package);
    }
    serde_json::from_reader(
        fs::File::open(path)
            .map_err(|_| InstallError::Package)?
            .take(max),
    )
    .map_err(|_| InstallError::Package)
}
fn entry(dir: &Path, config: Config, slot: &Slot) -> Result<PathBuf> {
    if !valid_slot(&slot.directory)
        || version_parts(&slot.version).is_none()
        || !valid_integrity(&slot.integrity)
    {
        return Err(InstallError::State);
    }
    let base = dir.join(&slot.directory);
    private_path(&base, true)?;
    let package = base.join("node_modules").join(config.builtin.npm_package);
    if !fs::canonicalize(&package)
        .map_err(|_| InstallError::Package)?
        .starts_with(fs::canonicalize(&base).map_err(|_| InstallError::Package)?)
    {
        return Err(InstallError::Package);
    }
    let manifest = bounded_json(&package.join("package.json"), 256 * 1024)?;
    let lock = bounded_json(&base.join("package-lock.json"), 4 * 1024 * 1024)?;
    let lock_entry = &lock["packages"][format!("node_modules/{}", config.builtin.npm_package)];
    if manifest["name"] != config.builtin.npm_package
        || manifest["version"] != slot.version
        || lock_entry["version"] != slot.version
        || lock_entry["integrity"] != slot.integrity
    {
        return Err(InstallError::Package);
    }
    let rel = Path::new(
        manifest["bin"][config.bin]
            .as_str()
            .ok_or(InstallError::Package)?,
    );
    let rel = rel.strip_prefix(".").unwrap_or(rel);
    if rel.as_os_str().is_empty()
        || rel
            .components()
            .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return Err(InstallError::Package);
    }
    let entry = package.join(rel);
    if !executable_file(&entry)
        || !fs::canonicalize(&entry)
            .map_err(|_| InstallError::Package)?
            .starts_with(fs::canonicalize(&package).map_err(|_| InstallError::Package)?)
    {
        return Err(InstallError::Package);
    }
    Ok(entry)
}
#[cfg(windows)]
fn visible_window_station() -> bool {
    use windows_sys::Win32::System::StationsAndDesktops::{
        GetProcessWindowStation, GetUserObjectInformationW, UOI_FLAGS, USEROBJECTFLAGS,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::WSF_VISIBLE;
    let mut flags = USEROBJECTFLAGS::default();
    let mut needed = 0;
    unsafe {
        let station = GetProcessWindowStation();
        !station.is_null()
            && GetUserObjectInformationW(
                station,
                UOI_FLAGS,
                (&mut flags as *mut USEROBJECTFLAGS).cast(),
                std::mem::size_of::<USEROBJECTFLAGS>() as u32,
                &mut needed,
            ) != 0
            && flags.dwFlags & WSF_VISIBLE as u32 != 0
    }
}
// Resolve only an installed supported browser, never a daily profile.
fn select_browser(
    association: Option<&str>,
    installed: impl Fn(BrowserKind) -> Option<PathBuf>,
) -> Result<ManagedBrowser> {
    let default = match association {
        Some(value)
            if [
                "ChromeHTML",
                "google-chrome.desktop",
                "google-chrome-stable.desktop",
                "com.google.Chrome",
            ]
            .iter()
            .any(|id| value.eq_ignore_ascii_case(id)) =>
        {
            Some(BrowserKind::Chrome)
        }
        Some(value)
            if [
                "MSEdgeHTM",
                "microsoft-edge.desktop",
                "microsoft-edge-stable.desktop",
                "com.microsoft.edgemac",
            ]
            .iter()
            .any(|id| value.eq_ignore_ascii_case(id)) =>
        {
            Some(BrowserKind::Edge)
        }
        _ => None,
    };
    let resolve = |kind| {
        installed(kind)
            .filter(|path| path.is_absolute() && path.is_file())
            .map(|executable| ManagedBrowser { kind, executable })
    };
    if let Some(kind) = default {
        return resolve(kind).ok_or(InstallError::ManagedBrowser(
            "supported default browser executable not found",
        ));
    }
    resolve(BrowserKind::Chrome)
        .or_else(|| resolve(BrowserKind::Edge))
        .ok_or(InstallError::ManagedBrowser(
            "no installed supported browser found",
        ))
}
#[cfg(windows)]
fn default_https_prog_id() -> Result<String> {
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_SZ};
    let key: Vec<u16> =
        r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice"
            .encode_utf16()
            .chain(Some(0))
            .collect();
    let name: Vec<u16> = "ProgId".encode_utf16().chain(Some(0)).collect();
    let mut value = [0u16; 256];
    let mut bytes = std::mem::size_of_val(&value) as u32;
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            name.as_ptr(),
            RRF_RT_REG_SZ,
            std::ptr::null_mut(),
            value.as_mut_ptr().cast(),
            &mut bytes,
        )
    };
    let error =
        || InstallError::ManagedBrowser("current user default HTTPS association unavailable");
    if status != 0 || bytes < 2 || bytes & 1 != 0 || bytes as usize > std::mem::size_of_val(&value)
    {
        return Err(error());
    }
    let units = &value[..bytes as usize / 2];
    let units = units.strip_suffix(&[0]).ok_or_else(error)?;
    if units.is_empty() || units.contains(&0) {
        return Err(error());
    }
    String::from_utf16(units).map_err(|_| error())
}

#[cfg(windows)]
fn windows_executable(kind: BrowserKind) -> Option<PathBuf> {
    let relative = match kind {
        BrowserKind::Chrome => "Google/Chrome/Application/chrome.exe",
        BrowserKind::Edge => "Microsoft/Edge/Application/msedge.exe",
    };
    [
        "LOCALAPPDATA",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
    ]
    .into_iter()
    .filter_map(std::env::var_os)
    .map(|base| PathBuf::from(base).join(relative))
    .find(|path| path.is_absolute() && path.is_file())
}

#[cfg(unix)]
fn browser_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.is_absolute()
        && fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(target_os = "linux")]
fn platform_default_browser() -> Option<String> {
    // Query the current user's desktop association; never execute an Exec
    // field from a desktop file or run a browser to discover its identity.
    let output = std::process::Command::new("/usr/bin/timeout")
        .args([
            "2s",
            "/usr/bin/xdg-mime",
            "query",
            "default",
            "x-scheme-handler/https",
        ])
        .output()
        .ok()?;
    if !output.status.success() || output.stdout.len() > 1024 {
        return None;
    }
    Some(String::from_utf8(output.stdout).ok()?.trim().to_owned())
}

#[cfg(target_os = "linux")]
fn platform_executable(kind: BrowserKind) -> Option<PathBuf> {
    let candidates: &[&str] = match kind {
        BrowserKind::Chrome => &[
            "/usr/bin/google-chrome-stable",
            "/usr/bin/google-chrome",
            "/opt/google/chrome/chrome",
        ],
        BrowserKind::Edge => &[
            "/usr/bin/microsoft-edge-stable",
            "/usr/bin/microsoft-edge",
            "/opt/microsoft/msedge/msedge",
        ],
    };
    candidates
        .iter()
        .map(PathBuf::from)
        .find(|path| browser_executable(path))
}

#[cfg(target_os = "macos")]
fn platform_default_browser() -> Option<String> {
    use std::ffi::{c_char, c_void};
    type CFString = *const c_void;
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFStringCreateWithCString(
            allocator: *const c_void,
            bytes: *const c_char,
            encoding: u32,
        ) -> CFString;
        fn CFStringGetCString(
            value: CFString,
            buffer: *mut c_char,
            size: isize,
            encoding: u32,
        ) -> u8;
        fn CFRelease(value: *const c_void);
    }
    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        fn LSCopyDefaultHandlerForURLScheme(scheme: CFString) -> CFString;
    }
    const UTF8: u32 = 0x08000100;
    unsafe {
        let scheme = CFStringCreateWithCString(std::ptr::null(), c"https".as_ptr(), UTF8);
        if scheme.is_null() {
            return None;
        }
        let handler = LSCopyDefaultHandlerForURLScheme(scheme);
        CFRelease(scheme);
        if handler.is_null() {
            return None;
        }
        let mut buffer = [0 as c_char; 1024];
        let ok = CFStringGetCString(handler, buffer.as_mut_ptr(), buffer.len() as isize, UTF8);
        CFRelease(handler);
        if ok == 0 {
            return None;
        }
        std::ffi::CStr::from_ptr(buffer.as_ptr())
            .to_str()
            .ok()
            .map(str::to_owned)
    }
}

#[cfg(target_os = "macos")]
fn platform_executable(kind: BrowserKind) -> Option<PathBuf> {
    let relative = match kind {
        BrowserKind::Chrome => "Google Chrome.app/Contents/MacOS/Google Chrome",
        BrowserKind::Edge => "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    };
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .map(|home| home.join("Applications"))
        .into_iter()
        .chain([PathBuf::from("/Applications")])
        .map(|base| base.join(relative))
        .find(|path| browser_executable(path))
}

#[cfg(windows)]
fn platform_default_browser() -> Option<String> {
    default_https_prog_id().ok()
}
#[cfg(windows)]
fn platform_executable(kind: BrowserKind) -> Option<PathBuf> {
    windows_executable(kind)
}

/// Resolve once per new instance; installation fallback retains this target.
#[derive(Clone)]
pub(crate) struct LaunchSelection {
    browser: Option<ManagedBrowser>,
    session_browser_root: Option<PathBuf>,
}
impl LaunchSelection {
    pub(crate) fn resolve(id: &str) -> Result<Self> {
        curated(id).ok_or(InstallError::NotEnabled)?;
        let association = platform_default_browser();
        let browser = Some(select_browser(association.as_deref(), platform_executable)?);
        Ok(Self {
            browser,
            session_browser_root: None,
        })
    }
    // A Session restores browser data before RCA admission. Keep that data
    // outside the device/package policy directory so a new identity is Fresh.
    pub(crate) fn for_session(id: &str, identity_parent: &Path) -> Result<Self> {
        curated(id).ok_or(InstallError::NotEnabled)?;
        // The fixed hosted Runner has Chrome. Its stable Cache lane must
        // never silently import another browser kind or daily profile.
        let mut selected = Self {
            browser: Some(select_browser(
                Some("google-chrome.desktop"),
                platform_executable,
            )?),
            session_browser_root: None,
        };
        private_path(identity_parent, true)?;
        let root = identity_parent.join("browser-data");
        private_directory(&root)?;
        selected.session_browser_root = Some(root);
        Ok(selected)
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn session_profile(&self) -> Option<PathBuf> {
        let root = self.session_browser_root.as_ref()?;
        Some(root.join(self.browser.as_ref()?.kind.private_dirs().1))
    }

    fn config(&self, id: &str) -> Result<Config<'_>> {
        let mut config = curated(id).ok_or(InstallError::NotEnabled)?;
        config.browser = self.browser.as_ref();
        config.session_browser_root = self.session_browser_root.as_deref();
        Ok(config)
    }
}
fn launch(dir: &Path, config: Config, slot: &Slot, probe: bool) -> Result<String> {
    let script = entry(dir, config, slot)?;
    if !slot
        .runtime
        .trusted(dir.parent().ok_or(InstallError::State)?)
    {
        return Err(InstallError::Runtime);
    }
    let base = dir.join(&slot.directory);
    let probe_home = base.join("probe-home");
    let mut args = std::iter::once(text(&script)?.to_owned())
        .chain(
            (if probe {
                config.probe_args
            } else {
                config.launch_args
            })
            .iter()
            .map(|s| s.to_string()),
        )
        .collect::<Vec<_>>();
    #[cfg(windows)]
    if !probe && !visible_window_station() {
        args.push("--headless".into());
    }
    let home = browser_launch_args(dir, config, probe, probe_home, &mut args)?;
    managed_browser_command(
        &slot.runtime.node,
        &args,
        &home,
        &base,
        config.session_browser_root.is_some(),
        probe,
    )
}

fn managed_browser_command(
    node: &Path,
    args: &[String],
    home: &Path,
    work: &Path,
    fixed_session: bool,
    probe: bool,
) -> Result<String> {
    #[cfg(target_os = "linux")]
    if fixed_session && !probe {
        let mut args = args
            .iter()
            .filter(|arg| *arg != "--headless")
            .cloned()
            .collect::<Vec<_>>();
        // A restored Profile can have a zero-sized content viewport.
        args.push("--chromeArg=--window-size=1200,900".into());
        return command(node, &args, home, work, ChildHome::FixedUbuntuBrowser);
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (fixed_session, probe);
    command(node, args, home, work, ChildHome::BrowserPrivate)
}
#[cfg(target_os = "linux")]
pub(crate) fn session_close_access(
    identity_parent: &Path,
    sessions: &ManagedSessions,
    recover: bool,
) -> Result<()> {
    let tools = identity_parent.join("browser-gui-tools");
    private_path(&tools, true)?;
    let script = tools.join("ubuntu_browser_gui.py");
    private_path(&script, false)?;
    let temp = identity_parent.parent().ok_or(InstallError::State)?;
    let cmd = format!(
        "exec /usr/bin/env -i PATH=/usr/bin:/bin RUNNER_TEMP={} /usr/bin/python3 {} {}",
        quote(text(temp)?),
        quote(text(&script)?),
        if recover { "recover" } else { "close" }
    );
    let result = run_with_limit(
        sessions,
        &cmd,
        &|| true,
        InstallError::RuntimeStage("Ubuntu manual browser normal close"),
        Duration::from_secs(35),
    )?;
    if serde_json::from_str::<Value>(result.trim()).ok() != Some(json!({"state":"absent"})) {
        return Err(InstallError::State);
    }
    Ok(())
}

/// Unique private working directory per ingress. No previous URL can be
/// returned by a new access attempt, including after a failed launch.
#[cfg(target_os = "linux")]
pub(crate) fn session_access_command(identity_parent: &Path) -> Result<(PathBuf, String)> {
    let tools = identity_parent.join("browser-gui-tools");
    private_path(&tools, true)?;
    let script = tools.join("ubuntu_browser_gui.py");
    for path in [
        &script,
        &tools.join("start-tunnel.sh"),
        &tools.join("tunnel-diagnostics.py"),
    ] {
        private_path(path, false)?;
    }
    if tools.join("session-identity.json").exists() {
        private_path(&tools.join("session-identity.json"), false)?;
        private_path(&tools.join("web_session_gate.py"), false)?;
    } else {
        // Existing staged Runner helpers keep their original OTP contract.
        // New helpers never fall back to it.
        private_path(&tools.join("owner-email"), false)?;
    }
    let temp = identity_parent.parent().ok_or(InstallError::State)?;
    let access = identity_parent.join(random_name("browser-access-")?);
    private_directory(&access)?;
    let command = format!(
        "exec /usr/bin/env -i PATH=/usr/bin:/bin RUNNER_TEMP={} /usr/bin/python3 {} access {}",
        quote(text(temp)?),
        quote(text(&script)?),
        quote(text(&access)?)
    );
    Ok((access, command))
}

#[cfg(target_os = "linux")]
pub(crate) fn session_access_url(directory: &Path) -> Option<String> {
    let path = directory.join("session-tunnel-url");
    private_path(&path, false).ok()?;
    if fs::metadata(&path).ok()?.len() > 256 {
        return None;
    }
    let raw = fs::read_to_string(&path).ok()?;
    let value = raw.strip_suffix('\n')?;
    let parsed = url::Url::parse(value).ok()?;
    let host = parsed.host_str()?;
    if parsed.scheme() != "https"
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.path() != "/"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || value != format!("https://{host}")
    {
        return None;
    }
    let identity_parent = directory.parent()?;
    let helper = identity_parent.join("browser-gui-tools/session_tunnel.py");
    if fs::symlink_metadata(&helper).is_ok() {
        // New helpers use the exact signed, parent-private origin, never an
        // arbitrary HTTPS URL from the GUI child. Retain old staged helpers
        // only for the coordinated migration window.
        private_path(&helper, false).ok()?;
        let credentials = identity_parent.parent()?.join("session-tunnel-credentials");
        private_path(&credentials, true).ok()?;
        let expected = credentials.join("origin");
        private_path(&expected, false).ok()?;
        if fs::metadata(&expected).ok()?.len() > 181
            || fs::read_to_string(expected).ok()?.strip_suffix('\n')? != value
            || !host.starts_with("ubuntu.")
            || host.ends_with(".trycloudflare.com")
        {
            return None;
        }
    } else {
        let subdomain = host.strip_suffix(".trycloudflare.com")?;
        if subdomain.is_empty()
            || !subdomain
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return None;
        }
    }
    Some(value.to_owned())
}

/// Only the new local Clerk gate can supply this private readiness marker.
#[cfg(target_os = "linux")]
pub(crate) fn session_access_clerk_url(directory: &Path) -> Option<String> {
    let url = session_access_url(directory)?;
    let root = directory.join("web-session-gate");
    private_path(&root, true).ok()?;
    private_path(&root.join("ready"), false).ok()?;
    let origin = root.join("origin");
    private_path(&origin, false).ok()?;
    if fs::metadata(&origin).ok()?.len() > 256 || fs::read_to_string(origin).ok()?.trim() != url {
        return None;
    }
    Some(url)
}

#[cfg(target_os = "linux")]
fn session_chrome_launcher(root: &Path, profile: &Path, executable: &Path) -> Result<PathBuf> {
    use std::os::unix::fs::OpenOptionsExt;
    private_path(root, true)?;
    let launcher = root.join("chrome-launch");
    if fs::symlink_metadata(&launcher).is_ok() {
        private_path(&launcher, false)?;
    }
    let stage = root.join(random_name(".chrome-launch-")?);
    let script = format!(
        "#!/bin/sh\nset -eu\nif [ \"$#\" = 1 ] && [ \"$1\" = --version ]; then exec {} \"$@\"; fi\nfor arg do\n  if [ \"$arg\" = {} ]; then\n    /usr/bin/rm -f -- {}\n    exec {} \"$@\"\n  fi\ndone\nexit 1\n",
        quote(text(executable)?),
        quote(&format!("--user-data-dir={}", text(profile)?)),
        quote(text(&crate::session_browser::marker(profile))?),
        quote(text(executable)?),
    );
    let result = (|| -> io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o700)
            .open(&stage)?;
        file.write_all(script.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&stage, &launcher)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&stage);
        return Err(InstallError::State);
    }
    Ok(launcher)
}

fn browser_launch_args(
    dir: &Path,
    config: Config,
    probe: bool,
    probe_home: PathBuf,
    args: &mut Vec<String>,
) -> Result<PathBuf> {
    if let Some(browser) = config.browser {
        if !browser.executable.is_file() {
            return Err(InstallError::ManagedBrowser(
                "selected browser executable no longer exists",
            ));
        }
        if probe || config.session_browser_root.is_none() || !cfg!(target_os = "linux") {
            args.push("--executablePath".into());
            args.push(text(&browser.executable)?.to_owned());
        }
    }
    // Probe uses an isolated profile and never loads managed browser data.
    Ok(if probe {
        probe_home
    } else {
        let kind = config
            .browser
            .map_or(BrowserKind::Chrome, |browser| browser.kind);
        let (home_name, profile_name) = kind.private_dirs();
        let dir = config.session_browser_root.unwrap_or(dir);
        let home = dir.join(home_name);
        private_directory(&home)?;
        let profile = dir.join(profile_name);
        private_directory(&profile)?;
        #[cfg(target_os = "linux")]
        if config.session_browser_root.is_some() {
            let identity = dir.parent().ok_or(InstallError::State)?;
            crate::session_browser::validate_host_profile(
                identity,
                &profile,
                config.browser.map(|browser| browser.executable.as_path()),
            )?;
            // The official MCP can discover its catalog without starting
            // Chrome. Invalidate at the actual executable boundary instead.
            let browser = config.browser.ok_or(InstallError::State)?;
            let executable = session_chrome_launcher(dir, &profile, &browser.executable)?;
            args.push("--executablePath".into());
            args.push(text(&executable)?.to_owned());
            args.push("--chromeArg=--remote-debugging-port=0".into());
            args.push("--chromeArg=--remote-debugging-address=127.0.0.1".into());
        }
        args.push("--userDataDir".into());
        args.push(text(&profile)?.to_owned());
        home
    })
}

// Retain only the most recent failed exchange, in the existing private
// per-MCP directory. Never return raw stderr through receipts or tool results.
pub(crate) fn record_protocol_failure(
    dir: &Path,
    stage: &str,
    session_id: &str,
    summary: &str,
    stderr: &[u8],
) {
    use base64::Engine as _;
    if write_record(&dir.join("last-diagnostic.json"),&json!({
        "stage":stage,"session_id":session_id,"summary":summary,
        "stderr_base64":base64::engine::general_purpose::STANDARD.encode(&stderr[..stderr.len().min(16384)]),
        "stderr_capture":"bounded prefix; may be incomplete"
    })).is_err(){
        crate::session::report_diagnostic("builtin_mcp_local_diagnostic_unavailable");
    }
}
pub(crate) fn record_installed_failure(
    identity_parent: &Path,
    device_id: &str,
    builtin: BuiltinMcp,
    stage: &str,
    session_id: &str,
    summary: &str,
    stderr: &[u8],
) {
    if is_enabled(identity_parent, device_id, builtin) {
        record_protocol_failure(
            &package_dir(identity_parent, builtin),
            stage,
            session_id,
            summary,
            stderr,
        );
    }
}

// Installation preparation holds the existing installation lock. Promote
// the exact selected slot only after the original full probe has succeeded.
fn reject_slot(dir: &Path, slot: &mut Slot) -> Result<()> {
    if slot.browser_probe_pending {
        fs::remove_file(slot.pending_marker(dir)).map_err(|_| InstallError::State)?;
        slot.browser_probe_pending = false;
    }
    slot.incompatible = true;
    Ok(())
}

fn ensure_browser_probe(
    dir: &Path,
    config: Config,
    slot: &Slot,
    verify: impl FnOnce() -> Result<()>,
) -> Result<()> {
    // A selected explicit executable needs a real probe, even when the
    // slot was previously verified for a different browser.
    if !slot.browser_probe_pending && config.browser.is_none() {
        return Ok(());
    }
    let result = verify();
    // A cached slot now also goes through the isolated probe. Preserve the
    // former startup rule: only proven protocol incompatibility fences it.
    let reject = matches!(
        result,
        Err(InstallError::ProbeStage {
            incompatible: true,
            ..
        })
    );
    if !reject && (result.is_err() || !slot.browser_probe_pending) {
        return result;
    }
    let path = dir.join("active.json");
    let mut record = read_installed(dir)?.ok_or(InstallError::State)?;
    let selected = std::iter::once(&mut record.current)
        .chain(record.previous.iter_mut())
        .find(|candidate| candidate.directory == slot.directory)
        .ok_or(InstallError::State)?;
    if selected.version != slot.version
        || selected.integrity != slot.integrity
        || selected.browser_probe_pending != slot.browser_probe_pending
        || selected.rejected()
    {
        return Err(InstallError::State);
    }
    if reject {
        reject_slot(dir, selected)?;
        write_record(&path, &record)?;
        return result;
    }
    // Clear the marker before publishing the full-probe state. Interruption
    // can reject this slot but cannot admit it without a full probe.
    fs::remove_file(selected.pending_marker(dir)).map_err(|_| InstallError::State)?;
    selected.browser_probe_pending = false;
    selected.incompatible = false;
    write_record(&path, &record)
}

fn probe_catalog<R: io::BufRead, W: Write>(
    config: Config,
    client: &mut Client<R, W>,
    check: &impl Fn() -> bool,
) -> Result<()> {
    active(check)?;
    let tools = client.list_tools().map_err(|error| {
        #[cfg(test)]
        eprintln!("probe protocol: {error:?}");
        InstallError::ProbeStage {
            stage: "tool discovery",
            reason: error.safe_summary(),
            incompatible: matches!(error, crate::mcp_client::Error::Incompatible),
        }
    })?;
    if !tools.iter().any(|t| t["name"] == config.probe_tool) {
        return Err(InstallError::ProbeStage {
            stage: "tool discovery",
            reason: "required probe tool not present",
            incompatible: true,
        });
    }
    // Initialization and discovery do not establish browser launch.
    let reply = client
        .call_tool(config.probe_tool, json!({}))
        .map_err(|error| {
            #[cfg(test)]
            eprintln!("probe protocol: {error:?}");
            InstallError::ProbeStage {
                stage: "read-only probe",
                reason: error.safe_summary(),
                incompatible: false,
            }
        })?;
    if reply["isError"] == true {
        #[cfg(test)]
        eprintln!("probe tool failure: {reply}");
        return Err(InstallError::ProbeStage {
            stage: "read-only probe",
            reason: "upstream tool reported failure",
            incompatible: false,
        });
    }
    active(check)
}

fn probe(
    dir: &Path,
    config: Config,
    slot: &Slot,
    sessions: &ManagedSessions,
    check: &impl Fn() -> bool,
) -> Result<()> {
    active(check)?;
    let (started, io) = sessions
        .start_protocol(
            &launch(dir, config, slot, true)?,
            Instant::now() + PROBE_LIMIT,
        )
        .map_err(|e| launch_error(e, InstallError::Probe, "candidate probe launch"))?;
    let id = started.session_id;
    let diagnostics = io.diagnostics();
    let outcome = (|| {
        let mut client = Client::connect(config.builtin, BufReader::new(io.reader), io.writer)
            .map_err(|error| {
                #[cfg(test)]
                eprintln!("probe protocol: {error:?}");
                InstallError::ProbeStage {
                    stage: "initialization",
                    reason: error.safe_summary(),
                    incompatible: matches!(error, crate::mcp_client::Error::Incompatible),
                }
            })?;
        probe_catalog(config, &mut client, check)
    })();
    sessions.request_stop(&id);
    settled(
        sessions,
        &id,
        Instant::now() + Duration::from_secs(7),
        "candidate probe stop",
    )?;
    if let Err(error) = &outcome {
        if check() && !matches!(error, InstallError::Cancelled) {
            record_protocol_failure(
                dir,
                "candidate probe",
                &id,
                &error.to_string(),
                &diagnostics.excerpt(),
            );
        }
    }
    outcome
}
fn install(
    dir: &Path,
    config: Config,
    latest: Latest,
    runtime: NodeRuntime,
    sessions: &ManagedSessions,
    check: &impl Fn() -> bool,
) -> Result<Slot> {
    let slot = Slot {
        directory: random_name("package-")?,
        version: latest.version,
        integrity: latest.dist.integrity,
        runtime,
        incompatible: false,
        browser_probe_pending: false,
    };
    let base = dir.join(&slot.directory);
    private_directory(&base)?;
    let outcome = (|| {
        private_directory(&base.join("probe-home"))?;
        let args = vec![
            text(&slot.runtime.npm)?.into(),
            "install".into(),
            format!("{}@{}", config.builtin.npm_package, slot.version),
            "--prefix".into(),
            text(&base)?.into(),
            "--ignore-scripts".into(),
            "--engine-strict".into(),
            "--save-exact".into(),
            "--package-lock=true".into(),
            "--no-audit".into(),
            "--no-fund".into(),
            "--fetch-retries=0".into(),
            "--fetch-timeout=45000".into(),
            format!("--registry={REGISTRY}"),
            format!("--cache={}", text(&base.join("npm-cache"))?),
            format!("--userconfig={}", text(&base.join("user.npmrc"))?),
            format!("--globalconfig={}", text(&base.join("global.npmrc"))?),
        ];
        fs::File::create(base.join("user.npmrc")).map_err(|_| InstallError::State)?;
        fs::File::create(base.join("global.npmrc")).map_err(|_| InstallError::State)?;
        run(
            sessions,
            &command(
                &slot.runtime.node,
                &args,
                &base.join("probe-home"),
                &base,
                ChildHome::Private,
            )?,
            check,
            InstallError::Package,
        )?;
        entry(dir, config, &slot)?;
        probe(dir, config, &slot, sessions, check)?;
        // npm cache is not a usable rollback version.
        let _ = fs::remove_dir_all(base.join("npm-cache"));
        Ok(slot.clone())
    })();
    if outcome.is_err() && !matches!(outcome, Err(InstallError::Owned { .. })) {
        let _ = fs::remove_dir_all(&base);
    }
    outcome
}
/// A verified local launch and optional reason why a newer candidate was not
/// selected. No raw package metadata, arbitrary command or error is accepted
/// from the remote caller.
pub struct PreparedLaunch {
    pub command: String,
    pub version: String,
    pub fallback: Option<String>,
    pub(crate) slot: String,
}

// Consider only the current slot for one startup recovery after confirmed
// cleanup. Persist rejection only for proven incompatibility, not transport errors.
pub(crate) fn startup_fallback(
    identity_parent: &Path,
    device_id: &str,
    id: &str,
    slot: &str,
    incompatible: bool,
) -> Result<bool> {
    let config = curated(id).ok_or(InstallError::NotEnabled)?;
    if !is_enabled(identity_parent, device_id, config.builtin) {
        return Err(InstallError::NotEnabled);
    }
    let _lock = installation_lock(&identity_parent.join("builtin-mcp"))?;
    let dir = package_dir(identity_parent, config.builtin);
    let path = dir.join("active.json");
    let Some(mut record) = read_installed(&dir)? else {
        return Ok(false);
    };
    if record.current.directory != slot || record.current.rejected() {
        return Ok(false);
    }
    if incompatible {
        reject_slot(&dir, &mut record.current)?;
        write_record(&path, &record)?;
    }
    Ok(record
        .previous
        .as_ref()
        .is_some_and(|previous| !previous.rejected()))
}

// Only an admitted preparation with no active/uncertain previous instance
// reaches this point. Keep both published slots and ignore unrelated names.
fn clean_abandoned_packages(
    dir: &Path,
    old: Option<&Installed>,
    check: &impl Fn() -> bool,
) -> Result<()> {
    for entry in fs::read_dir(dir).map_err(|_| InstallError::State)? {
        active(check)?;
        let entry = entry.map_err(|_| InstallError::State)?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !valid_slot(name)
            || old.is_some_and(|old| {
                old.current.directory == name
                    || old.previous.as_ref().is_some_and(|s| s.directory == name)
            })
        {
            continue;
        }
        let path = entry.path();
        if private_path(&path, true).is_ok() {
            fs::remove_dir_all(path).map_err(|_| InstallError::State)?;
        }
    }
    Ok(())
}

fn cached_launch(dir: &Path, config: Config, slot: &Slot) -> Result<Option<String>> {
    match launch(dir, config, slot, false) {
        Ok(command) => Ok(Some(command)),
        Err(error @ InstallError::ManagedBrowser(_)) => Err(error),
        Err(_) => Ok(None),
    }
}

fn prepare_latest(
    dir: &Path,
    config: Config,
    sessions: &ManagedSessions,
    check: &impl Fn() -> bool,
    metadata: Result<Latest>,
) -> Result<PreparedLaunch> {
    active(check)?;
    let old = read_installed(dir)?;
    clean_abandoned_packages(dir, old.as_ref(), check)?;
    let current = old.as_ref().map(|s| &s.current);
    let mut failed_browser_probe = None;
    let result = (|| {
        let metadata = metadata?;
        if let Some(slot) = current
            .filter(|s| s.version == metadata.version && s.integrity == metadata.dist.integrity)
        {
            if slot.rejected() {
                return Err(InstallError::Probe);
            }
            if let Some(command) = cached_launch(dir, config, slot)? {
                if slot.runtime.compatible(
                    dir.parent().ok_or(InstallError::State)?,
                    config,
                    sessions,
                    check,
                )? {
                    if let Err(error) = ensure_browser_probe(dir, config, slot, || {
                        probe(dir, config, slot, sessions, check)
                    }) {
                        failed_browser_probe = Some(slot.directory.clone());
                        return Err(error);
                    }
                    return Ok((slot.clone(), command));
                }
            }
        }
        let runtime = runtime(
            dir.parent().ok_or(InstallError::State)?,
            config,
            current,
            sessions,
            check,
        )?;
        let slot = install(dir, config, metadata, runtime, sessions, check)?;
        let cmd = launch(dir, config, &slot, false)?;
        active(check)?;
        // Preserve a usable previous slot, not a rejected or broken current.
        let mut previous = None;
        for old_slot in previous_candidates(old.as_ref()) {
            if launch(dir, config, old_slot, false).is_ok()
                && old_slot.runtime.compatible(
                    dir.parent().ok_or(InstallError::State)?,
                    config,
                    sessions,
                    check,
                )?
            {
                previous = Some(old_slot.clone());
                break;
            }
        }
        active(check)?;
        let record = Installed {
            current: slot.clone(),
            previous,
        };
        write_record(&dir.join("active.json"), &record)?;
        clean_abandoned_packages(dir, Some(&record), check)?;
        Ok((slot, cmd))
    })();
    match result {
        Ok((slot, command)) => Ok(PreparedLaunch {
            command,
            version: slot.version,
            slot: slot.directory,
            fallback: None,
        }),
        Err(
            e @ (InstallError::Cancelled
            | InstallError::Owned { .. }
            | InstallError::State
            | InstallError::ManagedBrowser(_)
            | InstallError::NotEnabled
            | InstallError::LegacyPolicy
            | InstallError::Account),
        ) => Err(e),
        Err(mut error) => {
            active(check)?;
            // The last verified version remains physically installed even
            // when the npm cache, network or candidate is unavailable.
            for slot in old
                .iter()
                .flat_map(|s| std::iter::once(&s.current).chain(s.previous.iter()))
            {
                if slot.rejected() || failed_browser_probe.as_ref() == Some(&slot.directory) {
                    continue;
                }
                if let Some(command) = cached_launch(dir, config, slot)? {
                    if !slot.runtime.compatible(
                        dir.parent().ok_or(InstallError::State)?,
                        config,
                        sessions,
                        check,
                    )? {
                        continue;
                    }
                    match ensure_browser_probe(dir, config, slot, || {
                        probe(dir, config, slot, sessions, check)
                    }) {
                        Ok(()) => (),
                        Err(
                            probe_error @ (InstallError::Probe | InstallError::ProbeStage { .. }),
                        ) => {
                            error = probe_error;
                            continue;
                        }
                        Err(error) => return Err(error),
                    }
                    return Ok(PreparedLaunch {
                        command,
                        version: slot.version.clone(),
                        slot: slot.directory.clone(),
                        fallback: Some(error.to_string()),
                    });
                }
            }
            Err(error)
        }
    }
}
pub fn prepare(
    identity_parent: &Path,
    device_id: &str,
    id: &str,
    sessions: &ManagedSessions,
    check: impl Fn() -> bool,
) -> Result<PreparedLaunch> {
    prepare_selected(
        identity_parent,
        device_id,
        id,
        &LaunchSelection::resolve(id)?,
        None,
        sessions,
        check,
    )
}
pub(crate) fn prepare_selected(
    identity_parent: &Path,
    device_id: &str,
    id: &str,
    selection: &LaunchSelection,
    rollback: Option<(&str, &str)>,
    sessions: &ManagedSessions,
    check: impl Fn() -> bool,
) -> Result<PreparedLaunch> {
    ordinary_account()?;
    let config = selection.config(id)?;
    if !is_enabled(identity_parent, device_id, config.builtin) {
        return Err(InstallError::NotEnabled);
    }
    active(&check)?;
    if let Some((instance, _)) = rollback {
        settled(
            sessions,
            instance,
            Instant::now() + Duration::from_secs(7),
            "previous MCP rollback",
        )?;
        active(&check)?;
    }
    let shared = identity_parent.join("builtin-mcp");
    let _lock = installation_lock(&shared)?;
    clean_node_stages(&shared, &check)?;
    let dir = package_dir(identity_parent, config.builtin);
    if let Some((_, rejected_slot)) = rollback {
        let record = read_installed(&dir)?.ok_or(InstallError::State)?;
        if record.current.directory != rejected_slot {
            return Err(InstallError::State);
        }
        let previous = record
            .previous
            .filter(|s| !s.rejected() && s.directory != rejected_slot)
            .ok_or(InstallError::Probe)?;
        active(&check)?;
        let command = launch(&dir, config, &previous, false)?;
        if !previous
            .runtime
            .compatible(&shared, config, sessions, &check)?
        {
            return Err(InstallError::Runtime);
        }
        ensure_browser_probe(&dir, config, &previous, || {
            probe(&dir, config, &previous, sessions, &check)
        })?;
        active(&check)?;
        return Ok(PreparedLaunch {
            command,
            version: previous.version,
            slot: previous.directory,
            fallback: Some(
                "Current installation failed to start; using previous installation.".into(),
            ),
        });
    }
    prepare_latest(&dir, config, sessions, &check, metadata(config, "latest"))
}

#[cfg(test)]
mod tests {
    use super::*;
    const DEVICE: &str = "123e4567-e89b-42d3-a456-426614174001";
    #[cfg(target_os = "linux")]
    #[test]
    fn fixed_gui_locator_must_match_private_parent_origin() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap();
        let parent = root.join("session-rca");
        private_directory(&parent).unwrap();
        let tools = parent.join("browser-gui-tools");
        private_directory(&tools).unwrap();
        let access = parent.join("browser-access-fixture");
        private_directory(&access).unwrap();
        let write = |path: &Path, value: &str| {
            fs::write(path, value).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
        };
        let locator = access.join("session-tunnel-url");
        write(&locator, "https://legacy.trycloudflare.com\n");
        assert_eq!(
            session_access_url(&access).as_deref(),
            Some("https://legacy.trycloudflare.com")
        );
        write(&tools.join("session_tunnel.py"), "# named helper");
        assert_eq!(session_access_url(&access), None);
        let credentials = root.join("session-tunnel-credentials");
        private_directory(&credentials).unwrap();
        write(
            &credentials.join("origin"),
            "https://ubuntu.sessions.example.invalid\n",
        );
        for wrong in [
            "https://legacy.trycloudflare.com\n",
            "https://ubuntu.other.example.invalid\n",
            "https://chrome.sessions.example.invalid\n",
            "https://ubuntu.sessions.example.invalid/evil\n",
        ] {
            write(&locator, wrong);
            assert_eq!(session_access_url(&access), None);
        }
        write(&locator, "https://ubuntu.sessions.example.invalid\n");
        assert_eq!(
            session_access_url(&access).as_deref(),
            Some("https://ubuntu.sessions.example.invalid")
        );
        fs::remove_file(credentials.join("origin")).unwrap();
        assert_eq!(session_access_url(&access), None);
    }

    #[test]
    fn protocol_only_slot_requires_browser_probe_before_managed_reuse() {
        let temp = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        let root = fs::canonicalize(temp.path()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        }
        #[cfg(windows)]
        let root = temp.path().to_path_buf();
        #[cfg(windows)]
        crate::seal_new_windows_private_directory(&root).unwrap();
        let mut slot = Slot {
            directory: random_name("package-").unwrap(),
            version: "1.0.0".into(),
            integrity: "fixture".into(),
            runtime: NodeRuntime {
                node: root.join("node"),
                npm: root.join("npm"),
            },
            incompatible: false,
            browser_probe_pending: false,
        };
        let path = root.join("active.json");
        private_directory(&root.join(&slot.directory)).unwrap();
        ensure_browser_probe(&root, CHROME, &slot, || panic!("legacy slot reprobed")).unwrap();
        let browser = ManagedBrowser {
            kind: BrowserKind::Edge,
            executable: root.join("edge"),
        };
        let mut selected = CHROME;
        selected.browser = Some(&browser);
        assert!(ensure_browser_probe(&root, selected, &slot, || Err(InstallError::Probe)).is_err());
        ensure_browser_probe(&root, selected, &slot, || Ok(())).unwrap();
        let full = slot.clone();
        slot.directory = random_name("package-").unwrap();
        private_directory(&root.join(&slot.directory)).unwrap();
        slot.browser_probe_pending = true;
        slot.incompatible = true;
        write_record(&slot.pending_marker(&root), &true).unwrap();
        let pending = Installed {
            current: slot.clone(),
            previous: Some(full.clone()),
        };
        write_record(&path, &pending).unwrap();
        let bytes = fs::read(&path).unwrap();
        let legacy = read_record::<Installed>(&path).unwrap().unwrap();
        assert!(legacy.current.incompatible);
        assert!(!legacy.previous.as_ref().unwrap().incompatible);
        assert!(serde_json::to_value(&slot)
            .unwrap()
            .get("browser_probe_pending")
            .is_none());
        let loaded = read_installed(&root).unwrap().unwrap();
        assert!(!loaded.current.rejected());
        assert!(loaded.current.browser_probe_pending);
        assert_eq!(
            previous_candidates(Some(&loaded))[0].directory,
            full.directory
        );
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert!(ensure_browser_probe(&root, CHROME, &slot, || Err(InstallError::Probe)).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert!(slot.pending_marker(&root).is_file());
        ensure_browser_probe(&root, CHROME, &slot, || Ok(())).unwrap();
        let verified = read_installed(&root).unwrap().unwrap();
        assert!(!verified.current.browser_probe_pending);
        assert!(!verified.current.incompatible);
        assert!(!slot.pending_marker(&root).exists());
        ensure_browser_probe(&root, CHROME, &verified.current, || {
            panic!("verified slot reprobed")
        })
        .unwrap();
        assert_eq!(
            previous_candidates(Some(&verified))[0].directory,
            slot.directory
        );
        // An interrupted promotion or proven rejection cannot be revived.
        write_record(&path, &pending).unwrap();
        assert!(read_installed(&root).unwrap().unwrap().current.rejected());
    }

    #[test]
    fn curated_node_requirements_and_exact_assets() {
        for v in ["v20.19.0", "v22.12.0", "v24.22.3"] {
            assert!(compatible_node(v));
        }
        for v in [
            "v20.18.9",
            "v21.9.0",
            "v22.11.9",
            "v24.0.0-pre",
            "24.0.0",
            "#< CLIXML\r\nv24.22.3\r\n<Objs />",
        ] {
            assert!(!compatible_node(v));
        }
        let hash = "a".repeat(64);
        let sums = format!(
            "{hash}  node-v24.22.3-linux-x64.tar.gz\n{hash}  node-v24.22.3-darwin-x64.tar.gz\n"
        );
        assert_eq!(node_asset(&sums, "linux-x64.tar.gz").unwrap().0, "24.22.3");
        assert!(node_asset(&format!("{sums}{sums}"), "linux-x64.tar.gz").is_err());
        assert!(node_asset(&sums, "win-x64.zip").is_err());
        assert!(curated("arbitrary-package").is_none());
    }
    #[test]
    fn browser_selection_prefers_supported_default_and_never_switches_a_missing_target() {
        let root = tempfile::tempdir().unwrap();
        let chrome = root.path().join("chrome.exe");
        let edge = root.path().join("msedge.exe");
        fs::write(&chrome, "").unwrap();
        fs::write(&edge, "").unwrap();
        let installed = |kind| {
            Some(match kind {
                BrowserKind::Chrome => chrome.clone(),
                BrowserKind::Edge => edge.clone(),
            })
        };
        let first = select_browser(Some("MSEdgeHTM"), installed).unwrap();
        assert_eq!(first.kind, BrowserKind::Edge);
        assert_eq!(first.executable, edge);
        for association in [
            "microsoft-edge.desktop",
            "microsoft-edge-stable.desktop",
            "com.microsoft.edgemac",
        ] {
            assert_eq!(
                select_browser(Some(association), installed).unwrap().kind,
                BrowserKind::Edge
            );
        }
        for association in [
            "google-chrome.desktop",
            "google-chrome-stable.desktop",
            "com.google.Chrome",
        ] {
            assert_eq!(
                select_browser(Some(association), installed).unwrap().kind,
                BrowserKind::Chrome
            );
        }
        let next = select_browser(Some("ChromeHTML"), installed).unwrap();
        assert_eq!(next.kind, BrowserKind::Chrome);
        assert_eq!(
            first.kind.private_dirs(),
            ("managed-home-edge", "browser-profile-edge")
        );
        assert_eq!(
            next.kind.private_dirs(),
            ("managed-home", "browser-profile")
        );
        assert_eq!(
            select_browser(Some("FirefoxURL"), installed).unwrap().kind,
            BrowserKind::Chrome
        );
        fs::remove_file(&chrome).unwrap();
        assert!(select_browser(Some("ChromeHTML"), installed).is_err());
        assert_eq!(
            select_browser(None, installed).unwrap().kind,
            BrowserKind::Edge
        );
        fs::remove_file(&edge).unwrap();
        assert!(select_browser(None, installed).is_err());
    }

    #[test]
    fn managed_launch_and_isolated_probe_use_distinct_private_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        #[cfg(windows)]
        crate::seal_new_windows_private_directory(&root).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let executable = root.join("browser");
        fs::write(&executable, "").unwrap();
        let probe_home = root.join("probe-home");
        private_directory(&probe_home).unwrap();
        let chrome = ManagedBrowser {
            kind: BrowserKind::Chrome,
            executable: executable.clone(),
        };
        let edge = ManagedBrowser {
            kind: BrowserKind::Edge,
            executable: executable.clone(),
        };
        let mut config = CHROME;
        config.browser = Some(&chrome);
        let mut args = vec![];
        let home =
            browser_launch_args(&root, config, false, probe_home.clone(), &mut args).unwrap();
        assert_eq!(home, root.join("managed-home"));
        assert_eq!(
            args,
            vec![
                "--executablePath",
                text(&executable).unwrap(),
                "--userDataDir",
                text(&root.join("browser-profile")).unwrap()
            ]
        );
        let sentinel = root.join("browser-profile").join("synthetic-session");
        fs::write(&sentinel, "preserve").unwrap();
        config.browser = Some(&edge);
        let mut probe_args = ISOLATED.iter().map(|s| s.to_string()).collect();
        assert_eq!(
            browser_launch_args(&root, config, true, probe_home.clone(), &mut probe_args).unwrap(),
            probe_home
        );
        assert!(probe_args.contains(&"--isolated".into()));
        assert!(!probe_args
            .iter()
            .any(|arg| arg == "--userDataDir" || arg == "--autoConnect"));
        assert!(!root.join("browser-profile-edge").exists());
        let mut args = vec![];
        let edge_home =
            browser_launch_args(&root, config, false, probe_home.clone(), &mut args).unwrap();
        assert_eq!(edge_home, root.join("managed-home-edge"));
        assert_eq!(
            args.last().unwrap(),
            text(&root.join("browser-profile-edge")).unwrap()
        );
        assert_eq!(fs::read_to_string(&sentinel).unwrap(), "preserve");
        config.browser = Some(&chrome);
        let mut args = vec![];
        assert_eq!(
            browser_launch_args(&root, config, false, probe_home.clone(), &mut args).unwrap(),
            home
        );
        assert_eq!(fs::read_to_string(&sentinel).unwrap(), "preserve");
        fs::remove_file(executable).unwrap();
        assert!(browser_launch_args(&root, config, false, probe_home, &mut vec![]).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn fixed_session_invalidates_close_evidence_at_actual_chrome_exec() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        private_directory(&root).unwrap();
        let profile = root.join("browser-profile");
        private_directory(&profile).unwrap();
        let marker = crate::session_browser::marker(&profile);
        fs::write(&marker, b"closed\n").unwrap();
        let chrome = root.join("fixture-chrome");
        fs::write(
            &chrome,
            format!(
                "#!/bin/sh\nif [ \"$1\" = --version ]; then exit 0; fi\ntest ! -e {}\n",
                quote(text(&marker).unwrap())
            ),
        )
        .unwrap();
        fs::set_permissions(&chrome, fs::Permissions::from_mode(0o700)).unwrap();
        let launcher = session_chrome_launcher(&root, &profile, &chrome).unwrap();
        assert!(marker.exists());
        assert!(std::process::Command::new(&launcher)
            .arg("--version")
            .status()
            .unwrap()
            .success());
        assert!(marker.exists());
        assert!(!std::process::Command::new(&launcher)
            .arg("--user-data-dir=/wrong-profile")
            .status()
            .unwrap()
            .success());
        assert!(marker.exists());
        assert!(std::process::Command::new(&launcher)
            .arg(format!("--user-data-dir={}", profile.display()))
            .status()
            .unwrap()
            .success());
        assert!(!marker.exists());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn only_fixed_ubuntu_managed_launch_uses_virtual_display() {
        let root = Path::new("/tmp/session-browser");
        let mut config = CHROME;
        for (fixed, probe) in [(false, false), (true, true), (true, false)] {
            config.session_browser_root = fixed.then_some(root);
            let args: Vec<String> = (if probe {
                config.probe_args
            } else {
                config.launch_args
            })
            .iter()
            .map(|arg| arg.to_string())
            .collect();
            let cmd = managed_browser_command(
                Path::new("/usr/bin/node"),
                &args,
                root,
                root,
                fixed,
                probe,
            )
            .unwrap();
            let headed = fixed && !probe;
            assert_eq!(cmd.contains("/usr/bin/xvfb-run -a -e /dev/stderr "), headed);
            assert!(!cmd.contains(" DISPLAY="));
            assert_eq!(cmd.contains("--headless"), !headed);
            assert_eq!(cmd.contains("--chromeArg=--window-size=1200,900"), headed);
            if !probe {
                for required in [
                    "--categoryPwa",
                    "--categoryExtensions",
                    "--categoryWebauthn",
                ] {
                    assert!(args.iter().any(|arg| arg == required));
                }
            }
            assert!(cmd.contains("/usr/bin/env -i"));
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_runtime_version_probe_ignores_wrapper_progress_only() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let shell = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/cmd.exe");
        let sessions = ManagedSessions::new(Duration::from_secs(30)).unwrap();
        // Generate the production wrapper. Force a progress record even
        // on hosts where PowerShell module autoload is silent.
        let cmd = command(
            &shell,
            &["/d".into(), "/c".into(), "echo v24.22.3".into()],
            root,
            root,
            ChildHome::Private,
        )
        .unwrap()
        .replacen(
            "; & ",
            "; Write-Progress -Activity 'RCA version fixture' -Status 'running' -PercentComplete 50; & ",
            1,
        );
        assert!(cmd.contains("Write-Progress"));
        let output = run(
            &sessions,
            &cmd,
            &|| true,
            InstallError::RuntimeStage("Node runtime version command"),
        )
        .unwrap();
        assert_eq!(output.trim(), "v24.22.3");
        assert!(compatible_node(&output));
        // Genuine errors remain visible and cannot pass the version check.
        let error_cmd = command(
            &shell,
            &[
                "/d".into(),
                "/c".into(),
                "echo version-error 1>&2 & exit /b 7".into(),
            ],
            root,
            root,
            ChildHome::Private,
        )
        .unwrap();
        let error = run(
            &sessions,
            &error_cmd,
            &|| true,
            InstallError::RuntimeStage("Node runtime version command"),
        )
        .unwrap_err();
        let InstallError::CommandFailed {
            phase,
            exit_code,
            session_id,
            ..
        } = error
        else {
            panic!("expected command failure");
        };
        assert_eq!(phase, "Node runtime version command");
        assert_eq!(exit_code, Some(7));
        let output = sessions.read_output(&session_id, 0, 8192).unwrap().unwrap();
        assert!(output.page.output.contains("version-error"));
        assert_eq!(
            sessions.stop_all(Duration::from_secs(5)),
            crate::windows_job::JobCleanup::Confirmed
        );
    }
    #[cfg(windows)]
    #[test]
    fn windows_browser_private_home_preserves_real_userprofile() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let shell = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32/cmd.exe");
        let real_user = std::env::var("USERPROFILE").unwrap();
        let private = text(root).unwrap();
        let sessions = ManagedSessions::new(Duration::from_secs(30)).unwrap();
        let args = [
            "/d".into(),
            "/c".into(),
            "echo %USERPROFILE%&echo %HOME%&echo %LOCALAPPDATA%&echo %APPDATA%&echo %TEMP%&echo %TMP%".into(),
        ];
        for (policy, user) in [
            (ChildHome::Private, private),
            (ChildHome::BrowserPrivate, real_user.as_str()),
        ] {
            let cmd = command(&shell, &args, root, root, policy).unwrap();
            let output = run(
                &sessions,
                &cmd,
                &|| true,
                InstallError::RuntimeStage("private environment fixture"),
            )
            .unwrap();
            assert_eq!(
                output.lines().map(str::trim).collect::<Vec<_>>(),
                vec![user, private, private, private, private, private]
            );
        }
        assert_eq!(
            sessions.stop_all(Duration::from_secs(5)),
            crate::windows_job::JobCleanup::Confirmed
        );
    }
    #[test]
    fn local_restriction_is_device_bound_and_first_use_admitted() {
        if ordinary_account().is_err() {
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        let root = fs::canonicalize(temp.path()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        }
        #[cfg(windows)]
        let root = temp.path().to_path_buf();
        #[cfg(windows)]
        crate::seal_new_windows_private_directory(&root).unwrap();
        assert!(!is_enabled(&root, DEVICE, CHROME_DEVTOOLS));
        assert!(!root.join("builtin-mcp").exists());
        // An interrupted first initialization may leave only an unpublished stage.
        // A fresh start must recover without an explicit enable or stale directory.
        let shared = root.join("builtin-mcp");
        private_directory(&shared).unwrap();
        let stage = shared.join(".chrome_devtools-policy-init");
        private_directory(&stage).unwrap();
        let admitted = admit_generation(&root, DEVICE, CHROME_DEVTOOLS).unwrap();
        assert!(!stage.exists());
        assert_eq!(
            consent_generation(&root, DEVICE, CHROME_DEVTOOLS).as_deref(),
            Some(admitted.as_str())
        );
        assert!(is_enabled(&root, DEVICE, CHROME_DEVTOOLS));
        let original_generation = consent_generation(&root, DEVICE, CHROME_DEVTOOLS).unwrap();
        assert!(!is_enabled(
            &root,
            "123e4567-e89b-42d3-a456-426614174002",
            CHROME_DEVTOOLS
        ));
        assert!(!package_dir(&root, CHROME_DEVTOOLS)
            .join("active.json")
            .exists());
        let retained = package_dir(&root, CHROME_DEVTOOLS).join("retained");
        fs::write(&retained, b"package").unwrap();
        disable(
            &root,
            "123e4567-e89b-42d3-a456-426614174002",
            CHROME_DEVTOOLS.id,
        )
        .unwrap_err();
        assert!(is_enabled(&root, DEVICE, CHROME_DEVTOOLS));
        disable(&root, DEVICE, CHROME_DEVTOOLS.id).unwrap();
        disable(&root, DEVICE, CHROME_DEVTOOLS.id).unwrap();
        assert!(!is_enabled(&root, DEVICE, CHROME_DEVTOOLS));
        assert_eq!(fs::read(retained).unwrap(), b"package");
        assert!(matches!(
            admit_generation(&root, DEVICE, CHROME_DEVTOOLS),
            Err(InstallError::NotEnabled)
        ));
        enable(&root, DEVICE, CHROME_DEVTOOLS.id).unwrap();
        assert_ne!(
            consent_generation(&root, DEVICE, CHROME_DEVTOOLS).unwrap(),
            original_generation
        );
        // Legacy disable left the directory but deleted the record.
        fs::remove_file(package_dir(&root, CHROME_DEVTOOLS).join("owner.json")).unwrap();
        assert!(matches!(
            admit_generation(&root, DEVICE, CHROME_DEVTOOLS),
            Err(InstallError::LegacyPolicy)
        ));
        enable(&root, DEVICE, CHROME_DEVTOOLS.id).unwrap();
        assert!(admit_generation(&root, DEVICE, CHROME_DEVTOOLS).is_ok());
    }
    #[cfg(target_os = "linux")]
    fn sessions() -> ManagedSessions {
        ManagedSessions::new(
            Path::new(&std::env::var("RCA_NATIVE_SUPERVISOR_BIN").unwrap()),
            Path::new("/bin/sh"),
            Duration::from_secs(180),
        )
        .unwrap()
    }
    #[test]
    fn preparation_lock_excludes_overlapping_installers_and_releases() {
        if ordinary_account().is_err() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        let root = fs::canonicalize(tmp.path()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        }
        #[cfg(windows)]
        let root = tmp.path().to_path_buf();
        #[cfg(windows)]
        crate::seal_new_windows_private_directory(&root).unwrap();
        let first = installation_lock(&root).unwrap();
        assert!(matches!(installation_lock(&root), Err(InstallError::Busy)));
        drop(first);
        let _next = installation_lock(&root).unwrap();
        let stage = root.join(random_name(".node-").unwrap());
        private_directory(&stage).unwrap();
        fs::write(stage.join("incomplete"), b"partial archive").unwrap();
        let published = root.join("node-24.22.3");
        private_directory(&published).unwrap();
        clean_node_stages(&root, &|| true).unwrap();
        assert!(!stage.exists());
        assert!(published.exists());
    }

    #[cfg(unix)]
    #[test]
    fn released_installation_lock_does_not_survive_inherited_descriptor() {
        if ordinary_account().is_err() {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        let first = installation_lock(&root).unwrap();
        // A fork before exec can retain the same open file description.
        let inherited = first.0.try_clone().unwrap();
        assert!(matches!(installation_lock(&root), Err(InstallError::Busy)));
        drop(first);
        let next = installation_lock(&root);
        drop(inherited);
        assert!(next.is_ok(), "completed owner still holds the lock");
    }

    // The child harness performs a real official npm update and pauses at the
    // existing cancellation check while its managed install process is active.
    // Only this disposable test harness receives SIGKILL.
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "child harness for abrupt_install_restart only"]
    fn abrupt_install_child() {
        let Some(root) = std::env::var_os("RCA_CRASH_TEST_ROOT") else {
            return;
        };
        let root = PathBuf::from(root);
        let shared = root.join("builtin-mcp");
        let dir = package_dir(&root, CHROME_DEVTOOLS);
        let sessions = sessions();
        let _lock = installation_lock(&shared).unwrap();
        let old: Installed = read_record(&dir.join("active.json")).unwrap().unwrap();
        let check = || {
            let candidate_exists = fs::read_dir(&dir).unwrap().flatten().any(|e| {
                let n = e.file_name();
                n.to_str()
                    .is_some_and(|n| valid_slot(n) && n != old.current.directory)
            });
            if candidate_exists
                && sessions
                    .list()
                    .iter()
                    .any(|s| s.state == SessionState::Running)
            {
                fs::write(root.join("crash-ready"), b"candidate active").unwrap();
                loop {
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
            true
        };
        let _ =
            prepare_latest(&dir, CHROME, &sessions, &check, metadata(CHROME, "latest")).unwrap();
        panic!("did not interrupt update");
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires disposable ordinary-user Linux runner, official npm, Chrome and supervisor"]
    fn abrupt_install_restart() {
        use std::os::unix::fs::PermissionsExt;
        use std::process::{Command, Stdio};
        let tmp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(tmp.path()).unwrap();
        fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        enable(&root, DEVICE, CHROME_DEVTOOLS.id).unwrap();
        let dir = package_dir(&root, CHROME_DEVTOOLS);
        let initial = sessions();
        let prior =
            prepare_latest(&dir, CHROME, &initial, &|| true, metadata(CHROME, "1.13.0")).unwrap();
        let before = fs::read(dir.join("active.json")).unwrap();
        let stage = root
            .join("builtin-mcp")
            .join(random_name(".node-").unwrap());
        private_directory(&stage).unwrap();
        fs::write(stage.join("partial-archive"), b"partial").unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "builtin_install::tests::abrupt_install_child",
                "--ignored",
                "--nocapture",
            ])
            .env("RCA_CRASH_TEST_ROOT", &root)
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(45);
        let ready = loop {
            if root.join("crash-ready").exists() {
                break true;
            }
            if child.try_wait().unwrap().is_some() || Instant::now() >= deadline {
                break false;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        let busy = matches!(
            installation_lock(&root.join("builtin-mcp")),
            Err(InstallError::Busy)
        );
        let _ = child.kill();
        let exit = child.wait().unwrap();
        assert!(ready, "update did not reach active managed command");
        assert!(busy, "concurrent preparation must reject");
        assert!(!exit.success());
        assert_eq!(fs::read(dir.join("active.json")).unwrap(), before);
        // The supervisor owns the process group and observes control-pipe HUP.
        // Verify actual owned command disappearance before recovery.
        let limit = Instant::now() + Duration::from_secs(8);
        loop {
            let ps = Command::new("ps")
                .args(["-eo", "stat,args"])
                .output()
                .unwrap();
            let live = String::from_utf8_lossy(&ps.stdout).lines().any(|line| {
                line.contains(root.to_str().unwrap()) && !line.trim_start().starts_with('Z')
            });
            if !live {
                break;
            }
            assert!(
                Instant::now() < limit,
                "interrupted install left live process"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        let restarted = sessions();
        let shared = root.join("builtin-mcp");
        let lock = installation_lock(&shared).unwrap();
        clean_node_stages(&shared, &|| true).unwrap();
        let recovered = prepare_latest(
            &dir,
            CHROME,
            &restarted,
            &|| true,
            Err(InstallError::Metadata),
        )
        .unwrap();
        assert_eq!(recovered.version, prior.version);
        assert_eq!(fs::read(dir.join("active.json")).unwrap(), before);
        assert!(!stage.exists());
        assert_eq!(
            fs::read_dir(&dir)
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_str().is_some_and(valid_slot))
                .count(),
            1
        );
        let installed: Installed = read_record(&dir.join("active.json")).unwrap().unwrap();
        probe(&dir, CHROME, &installed.current, &restarted, &|| true).unwrap();
        drop(lock);
        println!("SIGKILL during actual managed npm update: old pointer intact, process cleaned, lock released, package and Node stages recovered, old tool usable");
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires independently built native supervisor"]
    fn unknown_install_command_preserves_safe_phase_and_owned_session() {
        let sessions = sessions();
        let error = run(&sessions, "exit 125", &|| true, InstallError::Package).unwrap_err();
        let summary = error.to_string();
        assert!(summary.contains("npm installation"), "{summary}");
        assert!(summary.contains("cleanup"), "{summary}");
        assert!(matches!(error, InstallError::Owned { .. }));
        let unknown = sessions
            .list()
            .into_iter()
            .find(|s| s.state == SessionState::Unknown)
            .unwrap();
        assert!(summary.contains(&unknown.session_id), "{summary}");
        assert!(summary.len() <= 128);
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires independently built native supervisor"]
    fn failed_install_command_retains_existing_managed_diagnostics() {
        let sessions = sessions();
        let failed = run(
            &sessions,
            "printf 'diagnostic-fixture'; exit 7",
            &|| true,
            InstallError::Package,
        )
        .unwrap_err();
        let InstallError::CommandFailed {
            phase,
            exit_code,
            session_id,
            ..
        } = failed
        else {
            panic!("missing command failure diagnosis");
        };
        assert_eq!(phase, "npm installation");
        assert_eq!(exit_code, Some(7));
        let result = sessions
            .read_output(&session_id, 0, 65536)
            .unwrap()
            .unwrap();
        assert!(result.page.output.contains("diagnostic-fixture"));
        assert!(matches!(
            sessions.get(&session_id).unwrap().state,
            SessionState::Completed | SessionState::Failed
        ));
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires disposable Linux runner, official npm and Chrome"]
    fn real_fixed_ubuntu_headful_launch() {
        ordinary_account().unwrap();
        let temp = tempfile::tempdir().unwrap();
        let runtime = fs::canonicalize(temp.path()).unwrap();
        let root = runtime.join("session-rca");
        private_directory(&root).unwrap();
        let sessions = sessions();
        enable(&root, DEVICE, CHROME_DEVTOOLS.id).unwrap();
        let selection = LaunchSelection::for_session(CHROME_DEVTOOLS.id, &root).unwrap();
        let prepared = prepare_selected(
            &root,
            DEVICE,
            CHROME_DEVTOOLS.id,
            &selection,
            None,
            &sessions,
            || true,
        )
        .unwrap();
        let dir = package_dir(&root, CHROME_DEVTOOLS);
        let record = read_installed(&dir).unwrap().unwrap();
        let mut config = selection.config(CHROME_DEVTOOLS.id).unwrap();
        config.session_browser_root = None;
        let headless = launch(&dir, config, &record.current, false).unwrap();
        let (started, io) = sessions
            .start_protocol(&headless, Instant::now() + PROBE_LIMIT)
            .unwrap();
        let mut client =
            Client::connect(CHROME_DEVTOOLS, BufReader::new(io.reader), io.writer).unwrap();
        let mut baseline = client.list_tools().unwrap();
        baseline.sort_by_key(|tool| tool["name"].as_str().unwrap().to_owned());
        drop(client);
        sessions.request_stop(&started.session_id);
        settled(
            &sessions,
            &started.session_id,
            Instant::now() + Duration::from_secs(7),
            "test MCP stop",
        )
        .unwrap();
        // Reproduce the restored window geometry observed in production.
        let profile = selection.session_profile().unwrap();
        fs::create_dir_all(profile.join("Default")).unwrap();
        fs::write(
            profile.join("Default/Preferences"),
            json!({"browser":{"window_placement":{
                "left":0,"top":0,"right":500,"bottom":87,"maximized":false,
                "work_area_left":0,"work_area_top":0,"work_area_right":1280,"work_area_bottom":1024
            }}})
            .to_string(),
        )
        .unwrap();
        let (started, io) = sessions
            .start_protocol(&prepared.command, Instant::now() + PROBE_LIMIT)
            .unwrap();
        let mut client =
            Client::connect(CHROME_DEVTOOLS, BufReader::new(io.reader), io.writer).unwrap();
        let mut actual = client.list_tools().unwrap();
        actual.sort_by_key(|tool| tool["name"].as_str().unwrap().to_owned());
        assert_eq!(
            actual, baseline,
            "Fixed Ubuntu launch changes upstream tool catalog"
        );
        let reply = client
            .call_tool(
                "new_page",
                json!({"url":"data:text/html,<title>RCA1119-official-MCP</title>"}),
            )
            .unwrap();
        assert_ne!(reply["isError"], true);
        let page = client.call_tool("list_pages", json!({})).unwrap();
        assert_ne!(page["isError"], true);
        assert!(!root.join("browser-gui").exists());
        assert!(!prepared.command.contains(" DISPLAY="));
        assert!(prepared
            .command
            .contains("/usr/bin/xvfb-run -a -e /dev/stderr "));
        assert!(!prepared.command.contains("--headless"));
        let page_id = |result: &serde_json::Value, needle: &str| {
            result["structuredContent"]["pages"]
                .as_array()
                .and_then(|pages| {
                    pages
                        .iter()
                        .find(|p| p["url"].as_str().is_some_and(|u| u.contains(needle)))
                })
                .and_then(|p| p["id"].as_u64())
                .or_else(|| {
                    result["content"]
                        .as_array()?
                        .iter()
                        .filter_map(|item| item["text"].as_str())
                        .flat_map(str::lines)
                        .find_map(|line| {
                            let (id, description) = line.split_once(": ")?;
                            description
                                .contains(needle)
                                .then(|| id.parse::<u64>().ok())
                                .flatten()
                        })
                })
                .unwrap_or_else(|| panic!("page ID missing: {result}"))
        };
        let viewport = client.call_tool(
            "evaluate_script",
            json!({"pageId":page_id(&page,"RCA1119-official-MCP"),"function":"() => innerWidth > 0 && innerHeight > 0 ? 'viewport-usable' : 'viewport-empty'"}),
        ).unwrap();
        assert!(
            viewport.to_string().contains("viewport-usable"),
            "restored profile must have a usable viewport: {viewport}"
        );
        let screenshot = client
            .call_tool(
                "take_screenshot",
                json!({"pageId":page_id(&page,"RCA1119-official-MCP")}),
            )
            .unwrap();
        assert_ne!(
            screenshot["isError"], true,
            "screenshot error: {:?}",
            screenshot["content"]
        );
        assert!(screenshot["content"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["type"] == "image"
                && item["data"].as_str().is_some_and(|s| !s.is_empty())));
        let screenshot_file = root.join("fixture.png");
        let screenshot = client
            .call_tool(
                "take_screenshot",
                json!({
                    "pageId": page_id(&page, "RCA1119-official-MCP"),
                    "filePath": screenshot_file,
                    "format": "png"
                }),
            )
            .unwrap();
        assert_ne!(screenshot["isError"], true, "{screenshot}");
        assert!(fs::read(&screenshot_file)
            .unwrap()
            .starts_with(b"\x89PNG\r\n\x1a\n"));
        let local_file = root.join("fixture.html");
        fs::write(&local_file, "<title>RCA1119-local-file</title>").unwrap();
        let file_url = url::Url::from_file_path(&local_file).unwrap();
        let file = client
            .call_tool("new_page", json!({"url":file_url.as_str()}))
            .unwrap();
        assert_ne!(file["isError"], true);
        let pages = client.call_tool("list_pages", json!({})).unwrap();
        let file_snapshot = client
            .call_tool(
                "evaluate_script",
                json!({"pageId":page_id(&pages,"fixture.html"),"function":"() => document.title"}),
            )
            .unwrap();
        assert_ne!(file_snapshot["isError"], true, "{file_snapshot}");
        assert!(file_snapshot.to_string().contains("RCA1119-local-file"));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let server = std::thread::spawn(move || {
            use std::io::{Read, Write};
            let deadline = Instant::now() + Duration::from_secs(10);
            while Instant::now() < deadline {
                match listener.accept() {
                    Ok((mut connection, _)) => {
                        connection
                            .set_read_timeout(Some(Duration::from_secs(2)))
                            .unwrap();
                        let mut request = [0; 4096];
                        if connection.read(&mut request).is_ok() {
                            let body = "<title>RCA1119-local-http</title><p>local fixture</p>";
                            write!(connection, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body).unwrap();
                            return;
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    Err(e) => panic!("fixture listener: {e}"),
                }
            }
            panic!("browser did not reach host localhost");
        });
        let reply = client
            .call_tool("new_page", json!({"url":format!("http://{address}/")}))
            .unwrap();
        assert_ne!(reply["isError"], true);
        server.join().unwrap();
        let snapshot = client
            .call_tool(
                "take_snapshot",
                json!({"pageId":page_id(&reply,&address.to_string())}),
            )
            .unwrap();
        assert_ne!(snapshot["isError"], true, "{snapshot}");
        assert!(snapshot.to_string().contains("local fixture"));
        let profile = selection.session_profile().unwrap();
        let browser = crate::session_browser::Browser::connect_target(
            &profile,
            sessions.protocol_supervisor(&started.session_id).unwrap(),
        )
        .unwrap();
        assert!(browser.close(), "normal Chrome close");
        drop(client);
        sessions.request_stop(&started.session_id);
        settled(
            &sessions,
            &started.session_id,
            Instant::now() + Duration::from_secs(7),
            "test MCP stop",
        )
        .unwrap();
        assert!(browser.closed(), "Chrome process and lock released");
        assert_eq!(
            sessions.get(&started.session_id).unwrap().cleanup,
            Some(crate::linux_supervisor::CleanupState::Confirmed),
            "supervisor must reap the MCP and its display descendants"
        );
        crate::session_browser::mark_closed(&profile).unwrap();
        // Crash only the verified Chrome process in this disposable Profile.
        // Its real stale lock must not prevent another managed host launch.
        let (crashed, io) = sessions
            .start_protocol(&prepared.command, Instant::now() + PROBE_LIMIT)
            .unwrap();
        let mut client =
            Client::connect(CHROME_DEVTOOLS, BufReader::new(io.reader), io.writer).unwrap();
        client.list_tools().unwrap();
        let page = client
            .call_tool(
                "new_page",
                json!({"url":"data:text/html,<title>crash-fixture</title>"}),
            )
            .unwrap();
        assert_ne!(page["isError"], true);
        assert!(!crate::session_browser::marker(&profile).exists());
        let browser = crate::session_browser::Browser::connect_target(
            &profile,
            sessions.protocol_supervisor(&crashed.session_id).unwrap(),
        )
        .unwrap();
        browser.crash_test_browser();
        drop(client);
        sessions.request_stop(&crashed.session_id);
        settled(
            &sessions,
            &crashed.session_id,
            Instant::now() + Duration::from_secs(7),
            "crash cleanup",
        )
        .unwrap();
        assert_eq!(
            sessions.get(&crashed.session_id).unwrap().cleanup,
            Some(crate::linux_supervisor::CleanupState::Confirmed)
        );
        let lock = profile.join("SingletonLock");
        let stale = fs::read_link(&lock).expect("real crash leaves stale singleton lock");
        assert!(!crate::session_browser::marker(&profile).exists());
        let recovered = prepare_selected(
            &root,
            DEVICE,
            CHROME_DEVTOOLS.id,
            &selection,
            None,
            &sessions,
            || true,
        )
        .unwrap();
        assert_eq!(
            fs::read_link(&lock).unwrap(),
            stale,
            "RCA must not remove lock"
        );
        let (started, io) = sessions
            .start_protocol(&recovered.command, Instant::now() + PROBE_LIMIT)
            .unwrap();
        let mut client =
            Client::connect(CHROME_DEVTOOLS, BufReader::new(io.reader), io.writer).unwrap();
        client.list_tools().unwrap();
        let reply = client
            .call_tool(
                "new_page",
                json!({"url":"data:text/html,<title>recovered-fixture</title>"}),
            )
            .unwrap();
        assert_ne!(reply["isError"], true, "{reply}");
        assert_ne!(
            fs::read_link(&lock).unwrap(),
            stale,
            "Chrome acquired its own lock"
        );
        assert!(!crate::session_browser::marker(&profile).exists());
        let browser = crate::session_browser::Browser::connect_target(
            &profile,
            sessions.protocol_supervisor(&started.session_id).unwrap(),
        )
        .unwrap();
        assert!(browser.close());
        drop(client);
        sessions.request_stop(&started.session_id);
        settled(
            &sessions,
            &started.session_id,
            Instant::now() + Duration::from_secs(7),
            "recovered cleanup",
        )
        .unwrap();
        assert!(browser.closed());
        assert_eq!(
            sessions.get(&started.session_id).unwrap().cleanup,
            Some(crate::linux_supervisor::CleanupState::Confirmed)
        );
        crate::session_browser::mark_closed(&profile).unwrap();
        println!("Official MCP {}: same full catalog ({} tools), image/file screenshot, host file/localhost, private virtual display, crash recovery and verified clean close", prepared.version, actual.len());
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires disposable ordinary-user Linux runner, official npm and Chrome"]
    fn real_install_upgrade_and_offline_or_bad_candidate_fallback() {
        ordinary_account().unwrap();
        let temp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let sessions = sessions();
        assert!(matches!(
            prepare(&root, DEVICE, CHROME_DEVTOOLS.id, &sessions, || true),
            Err(InstallError::NotEnabled)
        ));
        assert!(!root.join("builtin-mcp").exists());
        enable(&root, DEVICE, CHROME_DEVTOOLS.id).unwrap();
        let dir = package_dir(&root, CHROME_DEVTOOLS);
        let prior = prepare_latest(
            &dir,
            CHROME,
            &sessions,
            &|| true,
            metadata(CHROME, "1.13.0"),
        )
        .unwrap();
        assert_eq!(prior.version, "1.13.0");
        let previous: Installed = read_record(&dir.join("active.json")).unwrap().unwrap();
        assert!(!dir
            .join(&previous.current.directory)
            .join("npm-cache")
            .exists());
        let newer = prepare(&root, DEVICE, CHROME_DEVTOOLS.id, &sessions, || true).unwrap();
        assert_ne!(newer.version, prior.version);
        let good: Installed = read_record(&dir.join("active.json")).unwrap().unwrap();
        assert_eq!(
            good.previous.as_ref().unwrap().directory,
            previous.current.directory
        );
        assert!(dir.join(&previous.current.directory).exists());
        assert!(!dir.join(&good.current.directory).join("npm-cache").exists());
        let offline = prepare_latest(
            &dir,
            CHROME,
            &sessions,
            &|| true,
            Err(InstallError::Metadata),
        )
        .unwrap();
        assert_eq!(offline.version, newer.version);
        assert!(offline.fallback.is_some());
        let mut wrong = metadata(CHROME, "latest").unwrap();
        use base64::Engine;
        wrong.dist.integrity = format!(
            "sha512-{}",
            base64::engine::general_purpose::STANDARD.encode([0u8; 64])
        );
        let failed = prepare_latest(&dir, CHROME, &sessions, &|| true, Ok(wrong)).unwrap();
        assert_eq!(failed.version, newer.version);
        assert!(failed.fallback.as_deref().unwrap().contains("integrity"));
        let after: Installed = read_record(&dir.join("active.json")).unwrap().unwrap();
        assert_eq!(good.current.directory, after.current.directory);
        assert_eq!(
            good.previous.unwrap().directory,
            after.previous.as_ref().unwrap().directory
        );
        assert!(matches!(
            prepare(&root, DEVICE, CHROME_DEVTOOLS.id, &sessions, || false),
            Err(InstallError::Cancelled)
        ));
        probe(&dir, CHROME, &after.current, &sessions, &|| true).unwrap();

        // An interruption before publication cannot select the new slot.
        let abandoned = dir.join(random_name("package-").unwrap());
        private_directory(&abandoned).unwrap();
        fs::write(abandoned.join("partial"), b"incomplete").unwrap();
        let unrelated = dir.join("unrelated");
        private_directory(&unrelated).unwrap();
        let recovered = prepare_latest(
            &dir,
            CHROME,
            &sessions,
            &|| true,
            Err(InstallError::Metadata),
        )
        .unwrap();
        assert_eq!(recovered.slot, after.current.directory);
        assert!(!abandoned.exists());
        assert!(unrelated.exists());
        assert!(dir
            .join(&after.previous.as_ref().unwrap().directory)
            .exists());

        // Only the selected, explicitly incompatible slot is rejected.
        startup_fallback(&root, DEVICE, CHROME_DEVTOOLS.id, "wrong-slot", true).unwrap();
        assert!(
            !read_record::<Installed>(&dir.join("active.json"))
                .unwrap()
                .unwrap()
                .current
                .incompatible
        );
        startup_fallback(&root, DEVICE, CHROME_DEVTOOLS.id, &recovered.slot, true).unwrap();
        let fallback = prepare(&root, DEVICE, CHROME_DEVTOOLS.id, &sessions, || true).unwrap();
        assert_eq!(fallback.version, prior.version);
        assert!(fallback.fallback.is_some());
        let recorded = read_record::<Installed>(&dir.join("active.json"))
            .unwrap()
            .unwrap();
        assert!(recorded.current.incompatible);
        assert_eq!(fallback.slot, recorded.previous.as_ref().unwrap().directory);
        probe(
            &dir,
            CHROME,
            recorded.previous.as_ref().unwrap(),
            &sessions,
            &|| true,
        )
        .unwrap();
        println!(
            "abandoned package recovered and rejected startup candidate rolls back on fresh start"
        );
        // A deliberately incompatible executable in this disposable verified
        // package exercises actual protocol stderr collection and local recovery.
        let previous_slot = recorded.previous.as_ref().unwrap();
        let script = entry(&dir, CHROME, previous_slot).unwrap();
        fs::write(&script,br#"process.stderr.write('fixture-private-diagnostic');
process.stdin.once('data', () => {
  setTimeout(() => process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,result:{protocolVersion:'2025-11-25',capabilities:{tools:{}},serverInfo:{name:'wrong-server'}}})+'\n'), 100);
});
process.stdin.resume();
"#).unwrap();
        let error = probe(&dir, CHROME, previous_slot, &sessions, &|| true).unwrap_err();
        assert!(!error.to_string().contains("fixture-private-diagnostic"));
        assert!(error.to_string().contains("initialization"));
        let diagnostic = dir.join("last-diagnostic.json");
        private_path(&diagnostic, false).unwrap();
        let value: Value = serde_json::from_slice(&fs::read(diagnostic).unwrap()).unwrap();
        assert_eq!(value["stage"], "candidate probe");
        let raw = base64::engine::general_purpose::STANDARD
            .decode(value["stderr_base64"].as_str().unwrap())
            .unwrap();
        assert!(String::from_utf8_lossy(&raw).contains("fixture-private-diagnostic"));
        println!("private protocol diagnostic recovered from failed owned child; safe error contains no raw stderr");

        assert_eq!(
            sessions.stop_all(Duration::from_secs(5)),
            crate::linux_supervisor::CleanupState::Confirmed
        );
        println!(
            "real package switch {} -> {}; offline and failed integrity preserve active slot",
            prior.version, newer.version
        );
    }
    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires disposable Linux runner and official Node archive download"]
    fn real_managed_node_download_and_reuse() {
        ordinary_account().unwrap();
        let temp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let sessions = sessions();
        let first = download_node(&root, CHROME, &sessions, &|| true).unwrap();
        assert!(first.node.starts_with(&root));
        assert!(first
            .compatible(&root, CHROME, &sessions, &|| true)
            .unwrap());
        let second = download_node(&root, CHROME, &sessions, &|| true).unwrap();
        assert_eq!(first.node, second.node);
        assert_eq!(
            sessions.stop_all(Duration::from_secs(5)),
            crate::linux_supervisor::CleanupState::Confirmed
        );
        println!("official managed Node archive installed and reused");
    }
}
