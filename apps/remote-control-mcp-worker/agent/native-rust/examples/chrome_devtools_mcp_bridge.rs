//! Opt-in, disposable Linux fixture. Not a released Agent entrypoint.
//! The existing C supervisor owns the entire process tree and its deadline.
#[cfg(target_os = "linux")]
fn main() -> Result<(), Box<dyn std::error::Error>> {
    use rca_native_agent::builtin_mcp::CHROME_DEVTOOLS;
    use rca_native_agent::mcp_client::{Client, Error};
    use serde_json::{json, Value};
    use std::io::{self, BufRead, BufReader, Read, Write};
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::path::PathBuf;
    use std::process::{Child, Command, Stdio};

    struct Owned(Child);
    impl Drop for Owned {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
    assert_ne!(unsafe { libc::geteuid() }, 0, "no root browser");
    let home = PathBuf::from(std::env::var_os("RCA_PROBE_HOME").ok_or("fixture home required")?);
    let metadata = std::fs::symlink_metadata(&home)?;
    assert!(
        metadata.is_dir()
            && !metadata.file_type().is_symlink()
            && metadata.uid() == unsafe { libc::geteuid() }
            && metadata.permissions().mode() & 0o077 == 0
            && home.canonicalize()? == home
            && home.file_name().and_then(|v| v.to_str()) == Some("browser")
            && home
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|v| v.to_str())
                .is_some_and(|v| v.starts_with("rca-rust-probe-1079-"))
    );
    let path = std::env::var_os("PATH").ok_or("PATH required")?;
    let mut child = Owned(
        Command::new("npx")
            .args([
                "-y",
                &format!("{}@1.14.0", CHROME_DEVTOOLS.npm_package),
                "--headless",
                "--isolated",
                "--no-usage-statistics",
                "--no-performance-crux",
            ])
            .env_clear()
            .env("PATH", path)
            .env("HOME", &home)
            .env("TMPDIR", &home)
            .env("npm_config_cache", home.join("npm-cache"))
            .env("npm_config_registry", "https://registry.npmjs.org")
            .env("CI", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?,
    );
    let mut client = Client::connect(
        CHROME_DEVTOOLS,
        BufReader::new(child.0.stdout.take().unwrap()),
        child.0.stdin.take().unwrap(),
    )?;
    let tools = client.list_tools()?;
    let mut output = io::stdout().lock();
    let emit = |out: &mut io::StdoutLock<'_>, value: Value| -> io::Result<()> {
        serde_json::to_writer(&mut *out, &value).map_err(io::Error::other)?;
        out.write_all(b"\n")?;
        out.flush()
    };
    emit(
        &mut output,
        json!({"ready":true,"serverInfo":client.server_info(),"tools":tools}),
    )?;
    let mut input = io::stdin().lock();
    loop {
        let mut line = Vec::new();
        let len = (&mut input).take(8193).read_until(b'\n', &mut line)?;
        if len == 0 {
            break;
        }
        if len > 8192 || line.last() != Some(&b'\n') {
            return Err("fixture request exceeds input budget".into());
        }
        let request: Value = serde_json::from_slice(&line)?;
        let id = request["id"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or("request id required")?;
        let name = request["name"].as_str().ok_or("tool name required")?;
        match client.call_tool(name, request["arguments"].clone()) {
            Ok(result) => {
                // Existing managed output is bounded to 256 KiB total. This
                // experimental consumer explicitly reports oversize; it is not
                // the final per-operation result retention design.
                if result.to_string().len() > 180_000 {
                    emit(
                        &mut output,
                        json!({"id":id,"error":"result_too_large","outcome":"unknown"}),
                    )?;
                    break;
                }
                emit(&mut output, json!({"id":id,"result":result}))?;
            }
            Err(Error::Rpc(error)) => emit(&mut output, json!({"id":id,"rpc_error":error}))?,
            Err(Error::UnknownTool | Error::InvalidArguments) => emit(
                &mut output,
                json!({"id":id,"error":"invalid_call","outcome":"not_dispatched"}),
            )?,
            Err(error) => {
                emit(
                    &mut output,
                    json!({"id":id,"error":error.to_string(),"outcome":"unknown"}),
                )?;
                break;
            }
        }
    }
    drop(client);
    Ok(())
}
#[cfg(not(target_os = "linux"))]
fn main() {
    panic!("disposable fixture requires Linux");
}
