//! Native RCA Agent shared implementation.
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub mod automatic_update;
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub mod builtin_install;
pub mod builtin_mcp;
#[cfg(target_os = "macos")]
#[path = "unix_managed.rs"]
pub mod darwin_managed;
#[cfg(target_os = "macos")]
#[path = "unix_output.rs"]
pub mod darwin_output;
#[cfg(target_os = "macos")]
pub mod darwin_supervisor;
mod device_info;
pub mod mcp_client;
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
mod native_mcp;
#[cfg(any(unix, windows))]
pub mod protocol_io;
pub mod protocol_limits;
#[cfg(any(windows, test))]
mod shared_browser;
pub use device_info::installed_version;
pub mod device_pairing;
pub mod digest;
pub mod gate0_probe;
pub mod identity;
#[cfg(target_os = "linux")]
pub mod linux_command;
#[cfg(target_os = "linux")]
#[path = "unix_managed.rs"]
pub mod linux_managed;
#[cfg(target_os = "linux")]
#[path = "unix_output.rs"]
pub mod linux_output;
#[cfg(target_os = "linux")]
pub mod linux_supervisor;
pub mod native_browse;
pub mod native_file;
#[cfg(any(target_os = "linux", target_os = "macos", windows))]
pub mod native_process;
pub mod native_read;
mod native_search;
pub mod native_write;
pub mod owner_prompt;
mod receipt_boundary;
pub mod receipts;
pub mod secure_input;
pub mod secure_input_cli;
pub mod session;
#[cfg(target_os = "linux")]
mod session_browser;
pub mod session_enrollment;
mod session_idle;
pub mod session_recovery;
pub mod session_registration;
#[cfg(target_os = "linux")]
pub mod session_runner;
#[cfg(target_os = "linux")]
mod session_scope;
pub mod session_transport_env;
#[cfg(unix)]
pub mod upgrade_control;
#[cfg(windows)]
pub mod windows_job;
#[cfg(windows)]
pub mod windows_log;
#[cfg(windows)]
pub mod windows_managed;
#[cfg(windows)]
pub mod windows_output;
#[cfg(windows)]
mod windows_private;
#[cfg(windows)]
pub mod windows_session_runner;
#[cfg(windows)]
pub mod windows_upgrade_control;

/// Reuse the Windows NTFS handle/ACL guard for the unshipped CLI boundary.
/// This is validation only: no path is created or re-owned by this call.
#[cfg(windows)]
pub fn validate_windows_private_path(
    path: &std::path::Path,
    is_dir: bool,
) -> Result<(), receipts::ReceiptError> {
    windows_private::private_path(path, is_dir)
}

/// Atomically publish a complete record under an existing owner-private directory.
#[cfg(windows)]
pub fn replace_windows_private_record(
    path: &std::path::Path,
    bytes: &[u8],
) -> Result<(), receipts::ReceiptError> {
    windows_private::replace_private_record(path, bytes)
}

/// Seal the just-created Session-private directory and verify its final ACL.
#[cfg(windows)]
pub(crate) fn seal_new_windows_private_directory(
    path: &std::path::Path,
) -> Result<(), receipts::ReceiptError> {
    windows_private::seal_new_private_directory(path)
}

/// Set and verify ownership for a newly-created file under a private directory.
#[cfg(windows)]
pub(crate) fn seal_new_windows_private_file(
    path: &std::path::Path,
) -> Result<(), receipts::ReceiptError> {
    windows_private::seal_new_owner(path, false)?;
    windows_private::private_path(path, false)
}

/// Reject the Windows LocalSystem account for a user-paired Standard Agent.
#[cfg(windows)]
pub fn is_windows_system_identity() -> Result<bool, receipts::ReceiptError> {
    windows_private::is_system_account()
}
