//! Locally selected, user-owned native browser connection. No launch, page
//! inspection, credentials, user-data mutation or browser shutdown occurs here.
#[cfg(windows)]
use std::path::{Path, PathBuf};

#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SharedBrowserKind {
    Chrome,
    Edge,
}

#[cfg(windows)]
impl SharedBrowserKind {
    fn name(self) -> &'static str {
        match self {
            Self::Chrome => "Chrome",
            Self::Edge => "Edge",
        }
    }
    fn inspect(self) -> &'static str {
        match self {
            Self::Chrome => "chrome://inspect/#remote-debugging",
            Self::Edge => "edge://inspect/#remote-debugging",
        }
    }
}

#[cfg(windows)]
#[derive(Debug)]
pub struct SharedBrowserError {
    kind: SharedBrowserKind,
    reason: &'static str,
}

#[cfg(windows)]
impl std::fmt::Display for SharedBrowserError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "{}: {}. Open {}; enable debugging, then approve.",
            self.kind.name(),
            self.reason,
            self.kind.inspect()
        )
    }
}
#[cfg(windows)]
impl std::error::Error for SharedBrowserError {}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Marker {
    port: u16,
    path: String,
}

// User-data-dir native DevToolsActivePort file is only a candidate, not an
// authority. Strictly handle its small documented two-line local format.
fn parse_marker(data: &str) -> Option<Marker> {
    let mut lines = data.lines();
    let raw_port = lines.next()?;
    if raw_port.is_empty() || !raw_port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port: u16 = raw_port.parse().ok()?;
    let path = lines.next()?;
    if port == 0 || lines.next().is_some() {
        return None;
    }
    // Chromium can expose the bare native browser endpoint or one with a
    // UUID. Query strings, paths, authority changes and legacy page targets
    // are not allowed.
    if path != "/devtools/browser" {
        let id = path.strip_prefix("/devtools/browser/")?;
        if !crate::identity::valid_device_id(id) {
            return None;
        }
    }
    Some(Marker {
        port,
        path: path.to_owned(),
    })
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Snapshot {
    marker: Marker,
    written: u64,
    created: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Generation {
    pid: u32,
    created: u64,
}

fn current_generation(
    expected_marker: &Snapshot,
    expected_process: Generation,
    marker: &Snapshot,
    process: Generation,
) -> bool {
    marker == expected_marker && process == expected_process && marker.written >= process.created
}

fn approval_only(port: u16) -> bool {
    // Approval-only Chromium deliberately disables its normal HTTP JSON
    // discovery API. A 404 here excludes the known unapproved default
    // debugging server; it is not a replacement for the actual browser
    // WebSocket approval, exact listener identity or actual MCP probe.
    reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(1))
        .build()
        .and_then(|client| {
            client
                .get(format!("http://127.0.0.1:{port}/json/version"))
                .send()
        })
        .is_ok_and(|response| response.status() == reqwest::StatusCode::NOT_FOUND)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_marker_accepts_browser_endpoint_but_not_arbitrary_address() {
        let marker =
            parse_marker("9213\n/devtools/browser/01234567-89ab-cdef-0123-456789abcdef\n").unwrap();
        assert_eq!(marker.port, 9213);
        assert_eq!(
            marker.path,
            "/devtools/browser/01234567-89ab-cdef-0123-456789abcdef"
        );
        assert!(parse_marker("9222\r\n/devtools/browser\r\n").is_some());
        for data in [
            "0\n/devtools/browser",
            "65536\n/devtools/browser",
            "22abc\n/devtools/browser",
            "22\n/devtools/page/01234567-89ab-cdef-0123-456789abcdef",
            "22\n/devtools/browser?foo",
            "22\n//elsewhere/devtools/browser",
            "22\n/devtools/browser\nthird",
            "22\n/devtools/browser/anything",
            "22\n/devtools/browser/01234567-89ab-cdef-0123-456789abcdef#other",
        ] {
            assert!(parse_marker(data).is_none(), "{data}");
        }
    }

    #[test]
    fn unchanged_port_is_not_a_new_process_or_marker_generation() {
        let marker = Snapshot {
            marker: parse_marker("9222\n/devtools/browser").unwrap(),
            written: 100,
            created: 90,
        };
        let process = Generation {
            pid: 71,
            created: 80,
        };
        assert!(current_generation(&marker, process, &marker, process));
        assert!(!current_generation(
            &marker,
            process,
            &marker,
            Generation {
                pid: 71,
                created: 99
            }
        ));
        assert!(!current_generation(
            &marker,
            process,
            &Snapshot {
                written: 101,
                ..marker.clone()
            },
            process
        ));
        let stale = Generation {
            pid: 71,
            created: 101,
        };
        assert!(!current_generation(&marker, stale, &marker, stale));
    }

    #[test]
    fn approval_mode_probe_rejects_default_debug_server_and_redirect() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;
        for (status, approved) in [
            ("404 Not Found", true),
            ("200 OK", false),
            ("302 Found", false),
            ("403 Forbidden", false),
        ] {
            let server = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = server.local_addr().unwrap().port();
            let responder = std::thread::spawn(move || {
                let (mut socket, _) = server.accept().unwrap();
                socket
                    .set_read_timeout(Some(std::time::Duration::from_secs(1)))
                    .unwrap();
                {
                    let mut reader = BufReader::new(&socket);
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    assert_eq!(line, "GET /json/version HTTP/1.1\r\n");
                    loop {
                        line.clear();
                        reader.read_line(&mut line).unwrap();
                        if line == "\r\n" || line.is_empty() {
                            break;
                        }
                    }
                }
                write!(socket, "HTTP/1.1 {status}\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
            });
            assert_eq!(approval_only(port), approved);
            responder.join().unwrap();
        }
    }
}

#[cfg(windows)]
mod native {
    use super::*;
    use std::fs::{self, File};
    use std::io::Read;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::ptr::null_mut;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{
        LocalFree, ERROR_FILE_NOT_FOUND, ERROR_INSUFFICIENT_BUFFER, FILETIME,
    };
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, MIB_TCP_STATE_ESTAB, MIB_TCP_STATE_LISTEN,
        TCP_TABLE_CLASS, TCP_TABLE_OWNER_PID_ALL, TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows_sys::Win32::Networking::WinSock::AF_INET;
    use windows_sys::Win32::Security::{
        EqualSid, GetTokenInformation, IsValidSid, TokenUser, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    use windows_sys::Win32::System::Registry::{
        RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_ANY,
    };
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::Shell::CommandLineToArgvW;

    fn same_path(a: &Path, b: &Path) -> bool {
        a == b
            || a.to_string_lossy()
                .eq_ignore_ascii_case(&b.to_string_lossy())
    }

    fn read_marker(path: &Path) -> Option<Snapshot> {
        fn acceptable(metadata: &fs::Metadata) -> bool {
            metadata.is_file()
                && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
                && metadata.len() <= 256
        }
        let meta = fs::symlink_metadata(path).ok()?;
        if !acceptable(&meta) {
            return None;
        }
        let file = File::options()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .ok()?;
        let before = file.metadata().ok()?;
        if !acceptable(&before)
            || before.last_write_time() != meta.last_write_time()
            || before.creation_time() != meta.creation_time()
            || before.len() != meta.len()
        {
            return None;
        }
        let mut contents = String::new();
        (&file).take(257).read_to_string(&mut contents).ok()?;
        let after = file.metadata().ok()?;
        if !acceptable(&after)
            || contents.len() as u64 != before.len()
            || after.last_write_time() != before.last_write_time()
            || after.creation_time() != before.creation_time()
            || after.len() != before.len()
        {
            return None;
        }
        Some(Snapshot {
            marker: parse_marker(&contents)?,
            written: before.last_write_time(),
            created: before.creation_time(),
        })
    }

    // Windows IP Helper returns the actual local listener owner PID; do not
    // infer the browser from the number of running processes or open windows.
    fn tcp_rows(class: TCP_TABLE_CLASS) -> Option<Vec<MIB_TCPROW_OWNER_PID>> {
        let mut bytes = 0u32;
        let status =
            unsafe { GetExtendedTcpTable(null_mut(), &mut bytes, 0, AF_INET as u32, class, 0) };
        if status != ERROR_INSUFFICIENT_BUFFER || !(4..=4_194_304).contains(&bytes) {
            return None;
        }
        // The C structure is DWORD aligned. The table count precedes the
        // variable length sequence of MIB_TCPROW_OWNER_PID rows.
        let mut buffer = vec![0u32; (bytes as usize).div_ceil(4)];
        if unsafe {
            GetExtendedTcpTable(
                buffer.as_mut_ptr().cast(),
                &mut bytes,
                0,
                AF_INET as u32,
                class,
                0,
            )
        } != 0
        {
            return None;
        }
        let count = *buffer.first()? as usize;
        let row_size = std::mem::size_of::<MIB_TCPROW_OWNER_PID>();
        let size = 4usize.checked_add(count.checked_mul(row_size)?)?;
        if size > bytes as usize || size > buffer.len() * 4 {
            return None;
        }
        let raw = buffer
            .as_ptr()
            .wrapping_add(1)
            .cast::<MIB_TCPROW_OWNER_PID>();
        Some(unsafe { std::slice::from_raw_parts(raw, count) }.to_vec())
    }

    fn listener(port: u16) -> Option<u32> {
        let mut selected = None;
        for row in tcp_rows(TCP_TABLE_OWNER_PID_LISTENER)? {
            if row.dwState != MIB_TCP_STATE_LISTEN as u32
                || u16::from_be(row.dwLocalPort as u16) != port
            {
                continue;
            }
            if row.dwLocalAddr.to_ne_bytes() != [127, 0, 0, 1]
                || row.dwOwningPid == 0
                || selected.is_some()
            {
                return None;
            }
            selected = Some(row.dwOwningPid);
        }
        selected
    }

    fn is_current_user(process: &OwnedHandle) -> Option<bool> {
        let mut token = null_mut();
        if unsafe { OpenProcessToken(process.as_raw_handle(), TOKEN_QUERY, &mut token) } == 0 {
            return None;
        }
        let token = unsafe { OwnedHandle::from_raw_handle(token) };
        let mut bytes = 0u32;
        unsafe { GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut bytes) };
        if !(1..=4096).contains(&bytes) {
            return None;
        }
        let mut data = vec![0usize; (bytes as usize).div_ceil(std::mem::size_of::<usize>())];
        if unsafe {
            GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                data.as_mut_ptr().cast(),
                bytes,
                &mut bytes,
            )
        } == 0
        {
            return None;
        }
        let sid = unsafe { (*(data.as_ptr().cast::<TOKEN_USER>())).User.Sid };
        if sid.is_null() || unsafe { IsValidSid(sid) } == 0 {
            return None;
        }
        let current = crate::windows_private::current_user_sid().ok()?;
        let current_sid = unsafe { (*(current.as_ptr().cast::<TOKEN_USER>())).User.Sid };
        Some(unsafe { EqualSid(current_sid, sid) } != 0)
    }

    fn generation(pid: u32, expected_executable: Option<&Path>) -> Option<Generation> {
        let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if raw.is_null() {
            return None;
        }
        let process = unsafe { OwnedHandle::from_raw_handle(raw) };
        if !is_current_user(&process)? {
            return None;
        }
        if let Some(expected_executable) = expected_executable {
            let mut name = vec![0u16; 32768];
            let mut size = name.len() as u32;
            if unsafe {
                QueryFullProcessImageNameW(process.as_raw_handle(), 0, name.as_mut_ptr(), &mut size)
            } == 0
                || size == 0
                || size as usize >= name.len()
            {
                return None;
            }
            let actual = fs::canonicalize(PathBuf::from(
                String::from_utf16(&name[..size as usize]).ok()?,
            ))
            .ok()?;
            if !same_path(&actual, expected_executable) {
                return None;
            }
        }
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        if unsafe {
            GetProcessTimes(
                process.as_raw_handle(),
                &mut creation,
                &mut exit,
                &mut kernel,
                &mut user,
            )
        } == 0
        {
            return None;
        }
        let created = ((creation.dwHighDateTime as u64) << 32) | creation.dwLowDateTime as u64;
        Some(Generation { pid, created })
    }

    /// The selected instance's UDD is determined locally. On Windows the
    /// standard browser directory is authoritative only if no UserDataDir
    /// policy redirects it and no other directory was specified at launch.
    fn standard_root(kind: SharedBrowserKind) -> Option<PathBuf> {
        let path = PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join(match kind {
            SharedBrowserKind::Chrome => "Google/Chrome/User Data",
            SharedBrowserKind::Edge => "Microsoft/Edge/User Data",
        });
        fs::canonicalize(path).ok()
    }

    fn has_no_directory_policy(kind: SharedBrowserKind) -> bool {
        let subkey: Vec<u16> = match kind {
            SharedBrowserKind::Chrome => r"Software\Policies\Google\Chrome",
            SharedBrowserKind::Edge => r"Software\Policies\Microsoft\Edge",
        }
        .encode_utf16()
        .chain(Some(0))
        .collect();
        let name: Vec<u16> = "UserDataDir".encode_utf16().chain(Some(0)).collect();
        // Do not read the value (which may contain user-specific paths).
        // Only a confirmed absent override supports the standard path.
        [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE]
            .into_iter()
            .all(|root| {
                let mut bytes = 0u32;
                (unsafe {
                    RegGetValueW(
                        root,
                        subkey.as_ptr(),
                        name.as_ptr(),
                        RRF_RT_ANY,
                        null_mut(),
                        null_mut(),
                        &mut bytes,
                    )
                }) == ERROR_FILE_NOT_FOUND
            })
    }

    fn selected_process_arguments(kind: SharedBrowserKind, pid: u32, root: &Path) -> bool {
        // Request only the already selected listener's command line from the
        // documented local Windows provider, never scan browser processes.
        // Its contents are neither retained nor returned/logged.
        let Some(system) = std::env::var_os("SystemRoot") else {
            return false;
        };
        let shell = PathBuf::from(system).join("System32/WindowsPowerShell/v1.0/powershell.exe");
        if !shell.is_absolute() {
            return false;
        }
        let script = format!("$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $p=Get-CimInstance Win32_Process -Filter 'ProcessId={pid}'; if ($null -eq $p -or $null -eq $p.CommandLine) {{ exit 1 }}; [Console]::Out.Write($p.CommandLine)");
        let Ok(mut child) = Command::new(shell)
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                &script,
            ])
            .creation_flags(0x08000000) // CREATE_NO_WINDOW
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
        else {
            return false;
        };
        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return false;
        };
        let Ok(reader) = std::thread::Builder::new()
            .name("rca-shared-browser-process".into())
            .spawn(move || {
                let mut raw = Vec::new();
                let result = stdout.take(131073).read_to_end(&mut raw);
                (result, raw)
            })
        else {
            let _ = child.kill();
            let _ = child.wait();
            return false;
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        let success = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.success(),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break false;
                }
            }
        };
        let Ok((result, mut raw)) = reader.join() else {
            return false;
        };
        let accepted = success
            && result.is_ok()
            && raw.len() <= 131072
            && std::str::from_utf8(&raw).ok().is_some_and(|line| {
                use zeroize::Zeroize;
                let mut wide = line.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
                let result = if wide.len() <= 32768 && !wide[..wide.len() - 1].contains(&0) {
                    parse_args(kind, &wide, root)
                } else {
                    false
                };
                wide.zeroize();
                result
            });
        use zeroize::Zeroize;
        raw.zeroize();
        accepted
    }

    fn parse_args(kind: SharedBrowserKind, line: &[u16], root: &Path) -> bool {
        let mut count = 0i32;
        let argv = unsafe { CommandLineToArgvW(line.as_ptr(), &mut count) };
        if argv.is_null() || count <= 0 {
            return false;
        }
        struct Args(*mut *mut u16);
        impl Drop for Args {
            fn drop(&mut self) {
                unsafe { LocalFree(self.0.cast()) };
            }
        }
        let guard = Args(argv);
        let mut specified = false;
        for &arg in unsafe { std::slice::from_raw_parts(guard.0, count as usize) }
            .iter()
            .skip(1)
        {
            if arg.is_null() {
                return false;
            }
            let len = (0..32768).find(|&i| unsafe { *arg.add(i) } == 0);
            let Some(len) = len else { return false };
            let units = unsafe { std::slice::from_raw_parts(arg, len) };
            let Ok(mut text) = String::from_utf16(units) else {
                return false;
            };
            // Do not interpret the user-data-dir value as part of a shell
            // command, and do not accept command-line debugging (no prompt).
            // Chromium's Windows command line accepts "/", "-", and
            // "--" as switch prefixes; compare only the actual switch name.
            let switch = text
                .strip_prefix("--")
                .or_else(|| text.strip_prefix('-'))
                .or_else(|| text.strip_prefix('/'));
            let result = if let Some(switch) = switch {
                let (name, value) = switch
                    .split_once('=')
                    .map_or((switch, None), |(name, value)| (name, Some(value)));
                if name.eq_ignore_ascii_case("remote-debugging-port")
                    || name.eq_ignore_ascii_case("remote-debugging-pipe")
                {
                    false
                } else if name.eq_ignore_ascii_case("user-data-dir") {
                    let accepted = !specified
                        && value.is_some_and(|value| {
                            let path = Path::new(value);
                            path.is_absolute()
                                && fs::canonicalize(path)
                                    .is_ok_and(|actual| same_path(&actual, root))
                        });
                    specified = true;
                    accepted
                } else {
                    true
                }
            } else {
                true
            };
            use zeroize::Zeroize;
            text.zeroize();
            if !result {
                return false;
            }
        }
        // Explicit custom directory allowed only if it exactly matches the
        // trusted local selection (used by isolated candidate fixtures).
        has_no_directory_policy(kind)
            && (specified || standard_root(kind).is_some_and(|path| same_path(&path, root)))
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    struct Connection {
        process: Generation,
        local_port: u16,
    }

    fn established_loopback(row: &MIB_TCPROW_OWNER_PID) -> bool {
        row.dwState == MIB_TCP_STATE_ESTAB as u32
            && row.dwLocalAddr.to_ne_bytes() == [127, 0, 0, 1]
            && row.dwRemoteAddr.to_ne_bytes() == [127, 0, 0, 1]
            && row.dwOwningPid != 0
    }

    fn client_port(row: &MIB_TCPROW_OWNER_PID, browser_port: u16) -> Option<u16> {
        if established_loopback(row) && u16::from_be(row.dwRemotePort as u16) == browser_port {
            let port = u16::from_be(row.dwLocalPort as u16);
            (port != 0 && port != browser_port).then_some(port)
        } else {
            None
        }
    }

    fn server_has_connection(
        rows: &[MIB_TCPROW_OWNER_PID],
        browser_port: u16,
        browser_pid: u32,
        client_port: u16,
    ) -> bool {
        rows.iter().any(|row| {
            established_loopback(row)
                && row.dwOwningPid == browser_pid
                && u16::from_be(row.dwLocalPort as u16) == browser_port
                && u16::from_be(row.dwRemotePort as u16) == client_port
        })
    }

    fn select_connection(
        rows: &[MIB_TCPROW_OWNER_PID],
        browser_port: u16,
        browser_pid: u32,
        owns: impl Fn(u32) -> bool,
        process_of: impl Fn(u32) -> Option<Generation>,
    ) -> Option<Connection> {
        let mut selected = None;
        for row in rows {
            let Some(local_port) = client_port(row, browser_port) else {
                continue;
            };
            if !owns(row.dwOwningPid) {
                continue;
            }
            if selected.is_some()
                || !server_has_connection(rows, browser_port, browser_pid, local_port)
            {
                return None;
            }
            selected = Some(Connection {
                process: process_of(row.dwOwningPid)?,
                local_port,
            });
        }
        selected
    }

    fn same_connection(
        rows: &[MIB_TCPROW_OWNER_PID],
        browser_port: u16,
        browser_pid: u32,
        selected: Connection,
        process_of: impl Fn(u32) -> Option<Generation>,
    ) -> bool {
        rows.iter()
            .filter(|row| {
                row.dwOwningPid == selected.process.pid
                    && client_port(row, browser_port) == Some(selected.local_port)
            })
            .count()
            == 1
            && process_of(selected.process.pid) == Some(selected.process)
            && server_has_connection(rows, browser_port, browser_pid, selected.local_port)
    }

    #[cfg(test)]
    mod connection_tests {
        use super::*;

        fn established(owner: u32, local: u16, remote: u16) -> MIB_TCPROW_OWNER_PID {
            let mut row = MIB_TCPROW_OWNER_PID::default();
            row.dwState = MIB_TCP_STATE_ESTAB as u32;
            row.dwOwningPid = owner;
            row.dwLocalAddr = u32::from_ne_bytes([127, 0, 0, 1]);
            row.dwRemoteAddr = row.dwLocalAddr;
            row.dwLocalPort = local.to_be() as u32;
            row.dwRemotePort = remote.to_be() as u32;
            row
        }
        fn process_of(pid: u32) -> Option<Generation> {
            Some(Generation { pid, created: 100 })
        }

        #[test]
        fn exact_owned_connection_never_adopts_unrelated_debugger_or_new_connection() {
            let mut rows = vec![
                established(7, 9222, 40100),
                established(31, 40100, 9222),
                established(7, 9222, 40101),
                established(32, 40101, 9222),
            ];
            assert!(
                select_connection(&rows, 9222, 7, |_| false, process_of).is_none(),
                "unrelated debuggers cannot establish readiness"
            );
            let original = select_connection(&rows, 9222, 7, |pid| pid == 31, process_of).unwrap();
            assert_eq!(original.local_port, 40100);
            assert!(same_connection(&rows, 9222, 7, original, process_of));
            assert!(
                !same_connection(&rows, 9222, 7, original, |pid| Some(Generation {
                    pid,
                    created: 101
                })),
                "same PID reused"
            );
            assert!(
                !same_connection(&rows, 9222, 8, original, process_of),
                "wrong browser owner"
            );
            assert!(
                select_connection(&rows, 9222, 7, |_| true, process_of).is_none(),
                "ambiguous owned connection"
            );
            rows[0] = established(7, 9222, 40102);
            rows[1] = established(31, 40102, 9222);
            assert!(
                !same_connection(&rows, 9222, 7, original, process_of),
                "automatic reconnect changes local socket"
            );
        }
    }

    #[derive(Clone, Debug)]
    pub(crate) struct SharedBrowser {
        executable: PathBuf,
        marker_path: PathBuf,
        marker: Snapshot,
        process: Generation,
        endpoint: String,
        connection: Option<Connection>,
    }

    impl SharedBrowser {
        /// Only accepts caller-owned local product selection, never client
        /// network addresses or arbitrary remote directory inputs.
        pub(crate) fn resolve(
            kind: SharedBrowserKind,
            executable: &Path,
            user_data_dir: &Path,
        ) -> Result<Self, SharedBrowserError> {
            let fail = |reason| SharedBrowserError { kind, reason };
            if !executable.is_absolute() || !user_data_dir.is_absolute() {
                return Err(fail("local browser target unavailable"));
            }
            let executable =
                fs::canonicalize(executable).map_err(|_| fail("browser executable unavailable"))?;
            let expected_name = match kind {
                SharedBrowserKind::Chrome => "chrome.exe",
                SharedBrowserKind::Edge => "msedge.exe",
            };
            if executable
                .file_name()
                .and_then(|n| n.to_str())
                .is_none_or(|name| !name.eq_ignore_ascii_case(expected_name))
            {
                return Err(fail("browser executable differs"));
            }
            let user_data_dir = fs::canonicalize(user_data_dir)
                .map_err(|_| fail("browser data directory unavailable"))?;
            let marker_path = user_data_dir.join("DevToolsActivePort");
            let marker =
                read_marker(&marker_path).ok_or_else(|| fail("native endpoint missing/invalid"))?;
            let pid = listener(marker.marker.port)
                .ok_or_else(|| fail("native listener missing/ambiguous"))?;
            let process = generation(pid, Some(&executable))
                .ok_or_else(|| fail("native listener identity differs"))?;
            if !selected_process_arguments(kind, pid, &user_data_dir) {
                return Err(fail("native directory or approval mode unverified"));
            }
            let endpoint = format!(
                "ws://127.0.0.1:{}{}",
                marker.marker.port, marker.marker.path
            );
            let selected = Self {
                executable,
                marker_path,
                marker,
                process,
                endpoint,
                connection: None,
            };
            if !selected.still_current() {
                return Err(fail("native endpoint changed or not in approval mode"));
            }
            Ok(selected)
        }

        pub(crate) fn endpoint(&self) -> &str {
            &self.endpoint
        }

        /// Bind the actual approved MCP connection only after the upstream
        /// read-only readiness probe returned. The supplied predicate must
        /// establish kernel membership in the exact owned MCP Job. Seeing
        /// another browser debugger's connection is not proof of readiness.
        pub(crate) fn pin_connection(&mut self, owns: impl Fn(u32) -> bool) -> bool {
            if self.connection.is_some() || !self.still_current() {
                return false;
            }
            let Some(rows) = tcp_rows(TCP_TABLE_OWNER_PID_ALL) else {
                return false;
            };
            let Some(selected) = select_connection(
                &rows,
                self.marker.marker.port,
                self.process.pid,
                owns,
                |pid| generation(pid, None),
            ) else {
                return false;
            };
            self.connection = Some(selected);
            self.still_current()
        }

        fn connection_current(&self) -> bool {
            let Some(selected) = self.connection else {
                return true;
            };
            let Some(rows) = tcp_rows(TCP_TABLE_OWNER_PID_ALL) else {
                return false;
            };
            same_connection(
                &rows,
                self.marker.marker.port,
                self.process.pid,
                selected,
                |pid| generation(pid, None),
            )
        }

        pub(crate) fn still_current(&self) -> bool {
            let current = || {
                let marker = read_marker(&self.marker_path)?;
                let process = generation(listener(marker.marker.port)?, Some(&self.executable))?;
                current_generation(&self.marker, self.process, &marker, process).then_some(())
            };
            // Check before and after the HTTP request. Only the native MCP
            // actual approved WebSocket probe can establish attachment.
            current().is_some()
                && self.connection_current()
                && approval_only(self.marker.marker.port)
                && current().is_some()
                && self.connection_current()
        }
    }
}

#[cfg(windows)]
pub(crate) use native::SharedBrowser;
