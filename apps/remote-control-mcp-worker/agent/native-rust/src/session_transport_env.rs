//! Credential-free environment for the future GitHub-hosted Session transport.
//! The one-shot OIDC registration process must not pass inherited secrets to
//! the long-lived, Shell-capable Agent process.
use std::collections::BTreeMap;
use std::process::Command;

// Exact existing Node Session allowlist. RUNNER_TRACKING_ID preserves GitHub
// job-exit cleanup; arbitrary OIDC, GH_TOKEN and process injection are excluded.
const TRANSPORT_KEYS: &[&str] = &[
    "GITHUB_ACTIONS",
    "RUNNER_ENVIRONMENT",
    "GITHUB_WORKFLOW",
    "GITHUB_RUN_ID",
    "GITHUB_RUN_ATTEMPT",
    "GITHUB_REPOSITORY",
    "ATTEMPT_ID",
    "RUNNER_TEMP",
    "RUNNER_TRACKING_ID",
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "TMPDIR",
    "TMP",
    "TEMP",
    "SystemRoot",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "HOMEDRIVE",
    "HOMEPATH",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "PROCESSOR_ARCHITECTURE",
    "NUMBER_OF_PROCESSORS",
];

/// The normal managed browser belongs to the fixed Ubuntu Runner or a verified
/// additional reader with the exact physical hostname and staged selection.
#[cfg(target_os = "linux")]
pub(crate) fn session_browser_hostname(source: &BTreeMap<String, String>) -> Option<&str> {
    let (attempt, temp) = crate::session_runner::checked_runner_context(source).ok()?;
    let host = source.get("SESSION_TAILSCALE_HOSTNAME")?;
    if host == "session-ubuntu" {
        return Some(host);
    }
    if *host
        == format!(
            "sa-{}-a{}",
            attempt.github_run_id, attempt.github_run_attempt
        )
        && crate::builtin_install::session_profile_selector(&temp.join("session-rca"))
            .is_ok_and(|name| name.is_some())
    {
        return Some(host);
    }
    None
}

/// Reproduce Node's exact-key-first, case-insensitive alias fallback so a
/// Windows Runner cannot hide a needed host variable behind uppercase aliases.
pub fn session_transport_environment(
    source: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut clean = BTreeMap::new();
    for key in TRANSPORT_KEYS {
        let value = source.get(*key).or_else(|| {
            source
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case(key))
                .map(|(_, value)| value)
        });
        if let Some(value) = value {
            clean.insert((*key).to_owned(), value.clone());
        }
    }

    // Keep the existing Ubuntu Session Shell loader only. Its path is not a
    // credential, but it must never be attacker-selected BASH_ENV.
    if source.get("GITHUB_ACTIONS").map(String::as_str) == Some("true")
        && source.get("GITHUB_WORKFLOW").map(String::as_str) == Some("ubuntu")
        && source.get("SESSION_ACTION_RCA").map(String::as_str) == Some("1")
    {
        #[cfg(target_os = "linux")]
        if let Some(hostname) = session_browser_hostname(source) {
            clean.insert("SESSION_TAILSCALE_HOSTNAME".into(), hostname.into());
        }
        if let Some(home) = source.get("HOME").filter(|home| home.starts_with('/')) {
            let expected = format!("{home}/.config/session-actions/rca-env.bash");
            if source
                .get("BASH_ENV")
                .is_some_and(|value| value == &expected)
            {
                clean.insert("SESSION_ACTION_RCA".into(), "1".into());
                clean.insert("BASH_ENV".into(), expected);
            }
        }
    }
    clean
}

/// The caller supplies a *new* child Command; clear all inherited variables
/// before applying the reviewed allowlist. Never spawn through a shell.
pub fn apply_transport_environment(command: &mut Command, source: &BTreeMap<String, String>) {
    command.env_clear();
    command.envs(session_transport_environment(source));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn ubuntu_browser_scope_uses_exact_temporary_reader_and_no_credentials() {
        let mut source = BTreeMap::from([
            ("GITHUB_ACTIONS".into(), "true".into()),
            ("RUNNER_ENVIRONMENT".into(), "github-hosted".into()),
            ("GITHUB_WORKFLOW".into(), "ubuntu".into()),
            ("GITHUB_RUN_ID".into(), "123".into()),
            ("GITHUB_RUN_ATTEMPT".into(), "1".into()),
            (
                "ATTEMPT_ID".into(),
                "123e4567-e89b-42d3-a456-426614174001".into(),
            ),
            ("RUNNER_TRACKING_ID".into(), "fixture".into()),
            (
                "GITHUB_REPOSITORY".into(),
                "example/renamed-session-repo".into(),
            ),
            ("SESSION_ACTION_RCA".into(), "1".into()),
            ("HOME".into(), "/home/runner".into()),
            (
                "BASH_ENV".into(),
                "/home/runner/.config/session-actions/rca-env.bash".into(),
            ),
            ("SESSION_TAILSCALE_HOSTNAME".into(), "session-ubuntu".into()),
            ("SESSION_BROWSER_CACHE_KEY".into(), "fixture".into()),
        ]);
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(temp.path()).unwrap();
        let identity = root.join("session-rca");
        std::fs::create_dir(&identity).unwrap();
        std::fs::set_permissions(&identity, std::fs::Permissions::from_mode(0o700)).unwrap();
        source.insert("RUNNER_TEMP".into(), root.display().to_string());
        let clean = session_transport_environment(&source);
        assert_eq!(
            clean.get("SESSION_TAILSCALE_HOSTNAME").map(String::as_str),
            Some("session-ubuntu")
        );
        assert_eq!(
            clean.get("SESSION_ACTION_RCA").map(String::as_str),
            Some("1")
        );
        assert_eq!(
            clean.get("BASH_ENV").map(String::as_str),
            Some("/home/runner/.config/session-actions/rca-env.bash")
        );
        assert!(!clean.contains_key("SESSION_BROWSER_CACHE_KEY"));
        source.insert("SESSION_TAILSCALE_HOSTNAME".into(), "sa-123-a1".into());
        assert!(!session_transport_environment(&source).contains_key("SESSION_TAILSCALE_HOSTNAME"));
        let marker = identity.join("browser-profile-directory");
        std::fs::write(&marker, "Default").unwrap();
        std::fs::set_permissions(&marker, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            session_transport_environment(&source)
                .get("SESSION_TAILSCALE_HOSTNAME")
                .map(String::as_str),
            Some("sa-123-a1")
        );
        source.insert("SESSION_TAILSCALE_HOSTNAME".into(), "sa-123-a2".into());
        assert!(!session_transport_environment(&source).contains_key("SESSION_TAILSCALE_HOSTNAME"));
        source.insert("SESSION_TAILSCALE_HOSTNAME".into(), "sa-123-a1".into());
        std::fs::write(&marker, "../Default").unwrap();
        assert!(!session_transport_environment(&source).contains_key("SESSION_TAILSCALE_HOSTNAME"));
        source.insert("SESSION_TAILSCALE_HOSTNAME".into(), "session-ubuntu".into());
        source.insert(
            "GITHUB_REPOSITORY".into(),
            "another-owner/another-name".into(),
        );
        let renamed = session_transport_environment(&source);
        assert_eq!(
            renamed.get("SESSION_ACTION_RCA").map(String::as_str),
            Some("1")
        );
        assert_eq!(
            renamed.get("BASH_ENV").map(String::as_str),
            Some("/home/runner/.config/session-actions/rca-env.bash")
        );
        assert_eq!(
            renamed
                .get("SESSION_TAILSCALE_HOSTNAME")
                .map(String::as_str),
            Some("session-ubuntu")
        );
    }

    #[test]
    fn windows_transport_allowlist_drops_oidc_and_cli_credentials() {
        let source = BTreeMap::from([
            ("GITHUB_ACTIONS".into(), "true".into()),
            ("RUNNER_ENVIRONMENT".into(), "github-hosted".into()),
            ("GITHUB_WORKFLOW".into(), "windows".into()),
            (
                "GITHUB_REPOSITORY".into(),
                "example/renamed-session-repo".into(),
            ),
            (
                "ATTEMPT_ID".into(),
                "123e4567-e89b-42d3-a456-426614174001".into(),
            ),
            ("RUNNER_TEMP".into(), "C:\\runner\\temp".into()),
            ("RUNNER_TRACKING_ID".into(), "job-1".into()),
            (
                "ACTIONS_ID_TOKEN_REQUEST_URL".into(),
                "https://oidc.invalid".into(),
            ),
            ("ACTIONS_ID_TOKEN_REQUEST_TOKEN".into(), "one-time".into()),
            ("WORKFLOW_ACTION_OIDC_AUDIENCE".into(), "audience".into()),
            ("GH_TOKEN".into(), "gh-secret".into()),
            ("SESSION_RCA_AGENT".into(), "rust-candidate".into()),
        ]);
        let clean = session_transport_environment(&source);
        assert_eq!(
            clean.get("RUNNER_TRACKING_ID").map(String::as_str),
            Some("job-1")
        );
        for key in [
            "ACTIONS_ID_TOKEN_REQUEST_URL",
            "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
            "WORKFLOW_ACTION_OIDC_AUDIENCE",
            "GH_TOKEN",
            "SESSION_RCA_AGENT",
        ] {
            assert!(
                !clean.contains_key(key),
                "{key} crossed the transport boundary"
            );
        }
    }
}
