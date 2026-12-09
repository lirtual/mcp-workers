//! Fixed Ubuntu only: a user-owned transient Scope provides process-lifetime
//! evidence across transport replacement. Receipt effects and browser fences
//! remain independent; this never stops, migrates or guesses another owner.
use crate::session_enrollment::SessionPhysicalAttempt;
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const MARKER: &str = "session-owner-scope.json";
const MAX_MARKER: u64 = 2048;

fn invalid() -> io::Error {
    io::Error::other("Session owner Scope evidence unavailable")
}

fn uid() -> u32 {
    unsafe { libc::geteuid() }
}

fn prefix(attempt: &SessionPhysicalAttempt) -> String {
    format!("rca-session-{}-", attempt.attempt_id)
}

fn valid_unit(attempt: &SessionPhysicalAttempt, unit: &str) -> bool {
    crate::identity::valid_device_id(&attempt.attempt_id)
        && unit
            .strip_prefix(&prefix(attempt))
            .and_then(|v| v.strip_suffix(".scope"))
            .is_some_and(|v| {
                v.len() == 32
                    && v.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
}

pub(crate) fn new_unit(attempt: &SessionPhysicalAttempt) -> io::Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| invalid())?;
    let suffix: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!("{}{suffix}.scope", prefix(attempt)))
}

fn parent_path() -> PathBuf {
    let uid = uid();
    PathBuf::from(format!(
        "/user.slice/user-{uid}.slice/user@{uid}.service/app.slice"
    ))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Owner {
    attempt: SessionPhysicalAttempt,
    boot: String,
    uid: u32,
    unit: String,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct OwnerRecord {
    owner: Owner,
    database: (u64, u64),
}

fn current(attempt: &SessionPhysicalAttempt) -> io::Result<Option<Owner>> {
    let raw = fs::read_to_string("/proc/self/cgroup")?;
    let parent = parent_path();
    let Some(unit) = raw.lines().find_map(|line| {
        let path = Path::new(line.strip_prefix("0::")?);
        let name = path.strip_prefix(&parent).ok()?.to_str()?;
        valid_unit(attempt, name).then_some(name.to_owned())
    }) else {
        return Ok(None);
    };
    let owner = Owner {
        attempt: attempt.clone(),
        boot: fs::read_to_string("/proc/sys/kernel/random/boot_id")?
            .trim()
            .to_owned(),
        uid: uid(),
        unit,
    };
    let base = Path::new("/sys/fs/cgroup").join(parent.strip_prefix("/").map_err(|_| invalid())?);
    if populated(&base, &owner.unit)? != Some(true) {
        return Err(invalid());
    }
    Ok(Some(owner))
}

pub(crate) fn in_scope(attempt: &SessionPhysicalAttempt) -> io::Result<bool> {
    Ok(current(attempt)?.is_some())
}

// The current verified Scope shares this exact cgroup parent. A missing old
// child directory is meaningful only when that parent is still observable.
fn populated(parent: &Path, unit: &str) -> io::Result<Option<bool>> {
    let group = parent.join(unit);
    match fs::symlink_metadata(&group) {
        Ok(m) if m.is_dir() && !m.file_type().is_symlink() => (),
        Err(e) if e.kind() == io::ErrorKind::NotFound && parent.is_dir() => return Ok(None),
        Ok(_) => return Err(invalid()),
        Err(e) => return Err(e),
    }
    match fs::read_to_string(group.join("cgroup.events")) {
        Ok(s) => {
            let mut values = s.lines().filter_map(|l| l.strip_prefix("populated "));
            let value = match values.next() {
                Some("0") => false,
                Some("1") => true,
                _ => return Err(invalid()),
            };
            if values.next().is_some() {
                return Err(invalid());
            }
            Ok(Some(value))
        }
        Err(e)
            if e.kind() == io::ErrorKind::NotFound
                && matches!(fs::symlink_metadata(&group), Err(e) if e.kind() == io::ErrorKind::NotFound)
                && parent.is_dir() =>
        {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

fn load(path: &Path) -> io::Result<Option<OwnerRecord>> {
    let mut file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let m = file.metadata()?;
    if !m.is_file()
        || m.uid() != uid()
        || m.mode() & 0o777 != 0o600
        || m.nlink() != 1
        || m.len() > MAX_MARKER
    {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    (&mut file).take(MAX_MARKER + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_MARKER {
        return Err(invalid());
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| invalid())
}

fn publish(directory: &Path, record: &OwnerRecord) -> io::Result<()> {
    let temp = directory.join(format!(".{}.tmp", record.owner.unit));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temp)?;
        serde_json::to_writer(&mut file, record).map_err(|_| invalid())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        fs::rename(&temp, directory.join(MARKER))?;
        File::open(directory)?.sync_all()
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

// Caller already holds the exclusive SQLite owner, before WSS admission.
// The old receipt rows are untouched. No marker means no historical proof;
// never let a later restart bless an unscoped legacy history.
pub(crate) fn reconcile(
    directory: &Path,
    attempt: &SessionPhysicalAttempt,
    has_receipts: impl FnOnce() -> io::Result<bool>,
) -> io::Result<bool> {
    let parent =
        Path::new("/sys/fs/cgroup").join(parent_path().strip_prefix("/").map_err(|_| invalid())?);
    reconcile_at(directory, attempt, current(attempt)?, &parent, has_receipts)
}

fn reconcile_at(
    directory: &Path,
    attempt: &SessionPhysicalAttempt,
    now: Option<Owner>,
    parent: &Path,
    has_receipts: impl FnOnce() -> io::Result<bool>,
) -> io::Result<bool> {
    let previous = load(&directory.join(MARKER))?;
    let Some(now) = now else {
        return if previous.is_none() {
            Ok(false)
        } else {
            Err(invalid())
        };
    };
    if now.attempt != *attempt
        || !valid_unit(attempt, &now.unit)
        || populated(parent, &now.unit)? != Some(true)
    {
        return Err(invalid());
    }
    // Metadata only: opening another descriptor to the SQLite inode can
    // release POSIX locks. The existing ReceiptStore owns the actual DB.
    let db = fs::symlink_metadata(directory.join("operation-receipts.sqlite"))?;
    if !db.is_file() || db.file_type().is_symlink() || db.uid() != uid() {
        return Err(invalid());
    }
    let database = (db.dev(), db.ino());
    let recovered = if let Some(previous) = previous {
        if previous.database != database {
            return Err(invalid());
        }
        let old = previous.owner;
        if old.attempt != *attempt
            || old.boot != now.boot
            || old.uid != now.uid
            || old.unit == now.unit
            || !valid_unit(attempt, &old.unit)
            || populated(parent, &old.unit)? == Some(true)
        {
            return Err(invalid());
        }
        // Receipt availability is still mandatory before rotating ownership.
        let _ = has_receipts()?;
        true
    } else {
        if has_receipts()? {
            return Err(invalid());
        }
        false
    };
    publish(
        directory,
        &OwnerRecord {
            owner: now,
            database,
        },
    )?;
    Ok(recovered)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::receipts::{Admission, ReceiptStore};
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    fn attempt() -> SessionPhysicalAttempt {
        SessionPhysicalAttempt {
            attempt_id: "aabbaabb-1234-4123-8123-123456789012".into(),
            github_run_id: 9001,
            github_run_attempt: 1,
            workflow_name: "ubuntu".into(),
        }
    }

    fn owner(attempt: &SessionPhysicalAttempt, ch: char) -> Owner {
        Owner {
            attempt: attempt.clone(),
            boot: "fixture-boot".into(),
            uid: uid(),
            unit: format!("{}{}.scope", prefix(attempt), ch.to_string().repeat(32)),
        }
    }

    fn group(parent: &Path, owner: &Owner, events: &str) {
        let dir = parent.join(&owner.unit);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("cgroup.events"), events).unwrap();
    }

    #[test]
    fn recovery_requires_previous_scope_proof_and_never_blesses_legacy_history() {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().join("groups");
        let ledger = temp.path().join("ledger");
        fs::create_dir(&ledger).unwrap();
        let db = ledger.join("operation-receipts.sqlite");
        fs::write(&db, b"fixture").unwrap();
        let attempt = attempt();
        let old = owner(&attempt, 'a');
        let new = owner(&attempt, 'b');
        group(&parent, &old, "populated 1\nfrozen 0\n");
        group(&parent, &new, "populated 1\nfrozen 0\n");
        let recover =
            |now, has_rows| reconcile_at(&ledger, &attempt, now, &parent, || Ok(has_rows));
        assert!(recover(Some(old.clone()), true).is_err());
        assert!(!ledger.join(MARKER).exists());
        assert!(!recover(Some(old.clone()), false).unwrap());
        let saved = fs::read(ledger.join(MARKER)).unwrap();
        assert!(recover(Some(new.clone()), true).is_err());
        assert!(recover(None, true).is_err());
        assert!(recover(Some(old.clone()), true).is_err());
        assert_eq!(fs::read(ledger.join(MARKER)).unwrap(), saved);
        group(&parent, &old, "populated invalid\n");
        assert!(recover(Some(new.clone()), true).is_err());
        let mut wrong_boot = new.clone();
        wrong_boot.boot = "different-boot".into();
        fs::remove_dir_all(parent.join(&old.unit)).unwrap();
        assert!(recover(Some(wrong_boot), true).is_err());
        assert!(
            reconcile_at(&ledger, &attempt, Some(new.clone()), &parent, || Err(
                invalid()
            ))
            .is_err()
        );
        assert_eq!(fs::read(ledger.join(MARKER)).unwrap(), saved);
        let original = ledger.join("original-db");
        fs::rename(&db, &original).unwrap();
        fs::write(&db, b"replacement").unwrap();
        assert!(recover(Some(new.clone()), true).is_err());
        assert_eq!(fs::read(ledger.join(MARKER)).unwrap(), saved);
        fs::remove_file(&db).unwrap();
        fs::rename(&original, &db).unwrap();
        assert!(recover(Some(new.clone()), true).unwrap());
        assert_eq!(load(&ledger.join(MARKER)).unwrap().unwrap().owner, new);
    }

    #[test]
    fn scope_recovery_does_not_accept_untrusted_marker() {
        let temp = tempfile::tempdir().unwrap();
        let attempt = attempt();
        let now = owner(&attempt, 'c');
        group(temp.path(), &now, "populated 1\n");
        let path = temp.path().join(MARKER);
        std::os::unix::fs::symlink("/does-not-exist", &path).unwrap();
        assert!(reconcile_at(temp.path(), &attempt, Some(now), temp.path(), || Ok(false)).is_err());
        assert!(fs::symlink_metadata(path).unwrap().file_type().is_symlink());
    }

    // Actual Scope membership, a real receipt DB and a detached child
    // surviving its original owner. No Worker, credentials or real Profile.
    #[test]
    #[ignore = "requires the existing ordinary-user systemd bus on disposable Linux"]
    fn real_owner_scope_recovery_preserves_receipts_and_blocks_live_descendants() {
        const STAGE: &str = "RCA_SCOPE_TEST_STAGE";
        const ROOT: &str = "RCA_SCOPE_TEST_ROOT";
        let attempt = attempt();
        if let Ok(stage) = std::env::var(STAGE) {
            let root = PathBuf::from(std::env::var_os(ROOT).unwrap());
            if stage == "launch" {
                let source = std::collections::BTreeMap::from([
                    ("GITHUB_ACTIONS".into(), "true".into()),
                    ("RUNNER_ENVIRONMENT".into(), "github-hosted".into()),
                    ("GITHUB_WORKFLOW".into(), "ubuntu".into()),
                    (
                        "GITHUB_REPOSITORY".into(),
                        "example/renamed-session-repo".into(),
                    ),
                    ("ATTEMPT_ID".into(), attempt.attempt_id.clone()),
                    ("GITHUB_RUN_ID".into(), attempt.github_run_id.to_string()),
                    ("GITHUB_RUN_ATTEMPT".into(), "1".into()),
                    ("RUNNER_TEMP".into(), root.to_str().unwrap().into()),
                    ("RUNNER_TRACKING_ID".into(), "synthetic-job".into()),
                    ("SESSION_TAILSCALE_HOSTNAME".into(), "session-ubuntu".into()),
                    ("SESSION_ACTION_RCA".into(), "1".into()),
                    ("HOME".into(), root.to_str().unwrap().into()),
                    (
                        "BASH_ENV".into(),
                        root.join(".config/session-actions/rca-env.bash")
                            .to_str()
                            .unwrap()
                            .into(),
                    ),
                    ("PATH".into(), "/usr/bin:/bin".into()),
                    ("GH_TOKEN".into(), "synthetic-secret".into()),
                    (
                        "ACTIONS_ID_TOKEN_REQUEST_TOKEN".into(),
                        "synthetic-oidc".into(),
                    ),
                ]);
                let grant = crate::session_registration::RegisteredSessionDevice {
                    device_id: "123e4567-e89b-42d3-a456-426614174001".into(),
                    expires_at: 1_800_000_000_000,
                };
                crate::session_runner::enter_fixed_session_scope(
                    &source,
                    &root.join("launch.sh"),
                    &grant,
                    false,
                )
                .unwrap();
                panic!("expected real scope exec");
            }
            let mut store = ReceiptStore::open(&root.join("receipts")).unwrap();
            assert!(in_scope(&attempt).unwrap());
            match stage.as_str() {
                "old" => {
                    assert!(!store.reconcile_session_scope(&attempt).unwrap());
                    store.enable_session_activity(false).unwrap();
                    let args = serde_json::json!({"fixture":true});
                    assert!(matches!(
                        store.admit("old-effect", "write_file", &args).unwrap(),
                        Admission::New(_)
                    ));
                    store
                        .update("old-effect", "unknown", "fixture uncertainty", None, false)
                        .unwrap();
                    let mut child = Command::new("/bin/sh");
                    child.env_clear()
                        .arg("-c")
                        .arg("i=0; while [ ! -e \"$1\" ] && [ \"$i\" -lt 200 ]; do /usr/bin/sleep 0.1; i=$((i+1)); done")
                        .arg("scope-fixture")
                        .arg(root.join("release"))
                        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
                    unsafe {
                        child.pre_exec(|| {
                            if libc::setsid() < 0 {
                                Err(io::Error::last_os_error())
                            } else {
                                Ok(())
                            }
                        });
                    }
                    // This fixture deliberately exits the owner while its child
                    // remains alive. The bounded child exits on the release
                    // file or its own timeout; the kernel adopts and reaps it.
                    #[allow(clippy::zombie_processes)]
                    let _child = child.spawn().unwrap();
                }
                "blocked" => assert!(store.reconcile_session_scope(&attempt).is_err()),
                "recovered" => {
                    assert!(store.reconcile_session_scope(&attempt).unwrap());
                    store.enable_session_activity(true).unwrap();
                    let snapshot = |store: &mut ReceiptStore| {
                        let (_, frame) = store
                            .session_activity
                            .as_mut()
                            .unwrap()
                            .snapshot(&attempt, true, false);
                        serde_json::from_str::<serde_json::Value>(&frame).unwrap()["state"]
                            .as_str()
                            .unwrap()
                            .to_owned()
                    };
                    assert_eq!(snapshot(&mut store), "idle");
                    let args = serde_json::json!({"fixture":true});
                    assert!(
                        matches!(store.admit("old-effect", "write_file", &args).unwrap(),
                        Admission::Same(r) if r.state == "unknown")
                    );
                    store.admit("new-effect", "write_file", &args).unwrap();
                    store
                        .update("new-effect", "unknown", "new uncertainty", None, false)
                        .unwrap();
                    assert_eq!(snapshot(&mut store), "unknown");
                }
                _ => panic!("unexpected stage"),
            }
            return;
        }
        assert_ne!(uid(), 0);
        let root = tempfile::tempdir().unwrap();
        let exe = std::env::current_exe().unwrap();
        let runtime = format!("/run/user/{}", uid());
        let parent = Path::new("/sys/fs/cgroup").join(parent_path().strip_prefix("/").unwrap());
        let run = |unit: &str, stage: &str| {
            let status = Command::new("/usr/bin/systemd-run")
                .env_clear()
                .env("XDG_RUNTIME_DIR", &runtime)
                .env("DBUS_SESSION_BUS_ADDRESS", format!("unix:path={runtime}/bus"))
                .args(["--user", "--scope", "--quiet", "--slice=app.slice"])
                .arg(format!("--unit={unit}"))
                .args(["--", "/usr/bin/env", "-i"])
                .arg(format!("{STAGE}={stage}"))
                .arg(format!("{ROOT}={}", root.path().display()))
                .arg(&exe)
                .args(["--exact", "session_scope::tests::real_owner_scope_recovery_preserves_receipts_and_blocks_live_descendants", "--ignored", "--nocapture"])
                .status().unwrap();
            assert!(status.success(), "scope fixture {stage} failed");
        };
        // Exercise the actual launch adapter from a detached process, rather
        // than only the fixture's equivalent systemd-run invocation.
        let script = root.path().join("launch.sh");
        fs::write(&script, br#"#!/bin/sh
set -eu
test "$1" = --session-scoped-transport
test "$2" = 123e4567-e89b-42d3-a456-426614174001
test "$3" = 1800000000000
test "$RUNNER_TRACKING_ID" = synthetic-job
test "$SESSION_TAILSCALE_HOSTNAME" = session-ubuntu
test -z "${GH_TOKEN+x}" && test -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN+x}" && test -z "${DBUS_SESSION_BUS_ADDRESS+x}"
/usr/bin/grep -Eq '^0::/user.slice/user-[0-9]+.slice/user@[0-9]+.service/app.slice/rca-session-aabbaabb-1234-4123-8123-123456789012-[a-f0-9]{32}.scope$' /proc/self/cgroup
printf ok > "$RUNNER_TEMP/launch-ok"
"#).unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
        let mut launcher = Command::new(&exe);
        launcher.env(STAGE, "launch").env(ROOT, root.path())
            .args(["--exact", "session_scope::tests::real_owner_scope_recovery_preserves_receipts_and_blocks_live_descendants", "--ignored", "--nocapture"])
            .stdin(Stdio::null());
        unsafe {
            launcher.pre_exec(|| {
                if libc::setsid() < 0 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
        assert!(launcher.status().unwrap().success());
        assert_eq!(fs::read(root.path().join("launch-ok")).unwrap(), b"ok");
        let old = new_unit(&attempt).unwrap();
        run(&old, "old");
        assert_eq!(populated(&parent, &old).unwrap(), Some(true));
        run(&new_unit(&attempt).unwrap(), "blocked");
        fs::write(root.path().join("release"), b"done").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while populated(&parent, &old).unwrap() == Some(true) {
            assert!(
                Instant::now() < deadline,
                "owned fixture descendant still live"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        run(&new_unit(&attempt).unwrap(), "recovered");
    }
}
