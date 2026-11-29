# RCA Rust Native Agent

This branch retires the Node Agent runtime, macOS manager and Node-specific packaging paths in favor of the shared Rust RCA core and OS adapters across Linux x64/arm64, Windows x64 and macOS x64/arm64, as specified by [Spec #914](https://github.com/lirtual/mcp-workers/issues/914). Keep acceptance status separate from implementation: the macOS updater's independent process execution and LaunchAgent cutover lifecycle remain blocked and Unknown; this branch does not claim that gate passed. Rust identity, approval, signed recovery, STOP and durable receipt contracts remain required. Root and Legacy remain independently tracked by #912 and #911.

## Runtime and release contract

- One Rust core, platform-owned process and filesystem adapters, signed rc-v2 WebSocket, connection-scoped leases, bounded response channel, and exclusive SQLite receipt owner. The single-thread Tokio reactor wakes on socket input, execution completion and liveness deadlines. Unknown effects are never blindly replayed.
- Linux uses the existing C process supervisor and Python stdlib for owner-local management. Windows uses the native process executor, owner-local Task controller and existing PowerShell installer. Rust packages for all five platform profiles contain no Node runtime or JavaScript Agent modules; Node Agent install, update and rollback paths are retired by this change.
- Owner-local initial enrollment, re-pair and upgrade retain existing identity and approval boundaries, signed recovery, PID-bound activation proof and durable recovery state. Detached stable upgrades reuse the same cutover and recovery, never treat launch or a running service as proof. macOS automatic update is unavailable pending #1035 lifecycle acceptance; stored consent is not effective, and explicit enablement is refused. Node/mixed installations are retired on all five targets; reinstall the native Rust Agent instead of migrating.
- Linux x64 and Windows x64 packages include the Rust Session entry. Linux arm64 does not declare a Session entry. Production Session workflows consume the immutable Latest release; existing sessions are not upgraded in place.
- Manual Native Agent candidates on main produces unpublished reviewed artifacts. Stable labels produce the five exact platform profiles; prerelease review artifacts are not promotable Stable assets. The separate owner-only agent-release workflow verifies exact source, immutable release settings, complete asset inventory, digests and Latest readback. Public installers resolve Latest dynamically. Compatible Agent updates do not require Worker redeployment.

## Verification

Use the existing CI and its published immutable Rust baseline for native Linux recovery. The Linux systemd native-only integration verifies real activation, signed-proof refusal, interrupted recovery and identity/receipt preservation, including native-to-native rollback. Historical migration experiments are recorded in Git and #914, not current maintenance requirements. The macOS LaunchAgent updater lifecycle is still Unknown under the platform execution restriction and must not be reported as accepted.

For routine Rust changes, use the crate's existing formatting, Clippy and test checks. Linux real process tests use the existing C supervisor built with `node agent/scripts/build-session-supervisor.mjs`; set `RCA_NATIVE_SUPERVISOR_BIN` to its absolute path. For macOS prototype process tests use `RCA_DARWIN_SUPERVISOR_BIN` with the existing Darwin helper; Windows uses the native Job Object executor. The following opt-in runbooks are disposable nonproduction test tools only, not supported installation commands or additional production release gates.

### Disposable CLI process-boundary tracer (nonproduction only)

`cargo run --locked --bin rca-native-nonprod -- --local DEVICE_UUID DISPOSABLE_ROOT` launches the existing signed native file session as a standalone Linux, macOS or Windows process. It only connects to the **exact** local Wrangler address `http://127.0.0.1:8777/` and requires a separately approved disposable identity at `gate0-test-key.pem` in an `rca-rust-probe-*` private directory. On Unix the root must be a direct canonical child of `/tmp` (0700; identity 0600, single link); SIGINT/SIGTERM stop the bounded reconnect loop. On Windows the root must be a direct child of the current user's temp directory with a protected owner/SYSTEM-only NTFS ACL; the CLI validates the root and single-link identity file through the existing Win32 handle/ACL guard and handles Ctrl+C/Ctrl+Break. A valid `gate0-test-key.pem.owner-stopped` marker blocks connection; invalid markers fail closed. Installed Node Agent state paths and production endpoints are always rejected. Unix root execution remains disabled; Windows root/elevation policy is a separate unverified gate.

An additional explicit **`--local-managed`** mode runs the existing platform-managed WSS executor in that same disposable CLI, without changing the default `--local` file-only policy. Linux requires `RCA_NATIVE_SUPERVISOR_BIN`, macOS requires `RCA_DARWIN_SUPERVISOR_BIN`, and Windows uses the already-validated native Job Object executor without a C helper. On Unix the selected variable must point to an absolute, canonical, owner-owned, executable C helper with no group/world write or setuid/setgid bits; missing or unsafe helpers fail before connecting or opening receipts. Both modes remain limited to the exact loopback Worker and private disposable root. Linux example with a separately built C helper and an approved **disposable** identity:

```sh
RCA_NATIVE_SUPERVISOR_BIN=/ABSOLUTE/DISPOSABLE/agent/.build/session-supervisor \
  cargo run --locked --bin rca-native-nonprod -- \
  --local-managed DEVICE_UUID /tmp/rca-rust-probe-UNIQUE
```

On macOS, pass the canonical temp path (not the `/tmp` symlink):

```sh
RCA_DARWIN_SUPERVISOR_BIN=/ABSOLUTE/DISPOSABLE/rca-darwin-supervisor \
  cargo run --locked --bin rca-native-nonprod -- \
  --local-managed DEVICE_UUID /private/tmp/rca-rust-probe-UNIQUE
```

On Windows, first create an existing disposable root directly inside the current user's temp directory and seal it with the same protected user/SYSTEM NTFS ACL as the test fixture; place only a disposable private PEM in it. A regular inherited temp ACL or junction fails closed. The command has no helper variable:

```powershell
cargo run --locked --bin rca-native-nonprod -- --local-managed DEVICE_UUID "$env:TEMP\rca-rust-probe-UNIQUE"
```

This is **not** an installed CLI, filesystem sandbox, pairing client or released Agent. A disposable local Worker can still authorize file operations with the current OS user's permissions; execute it only in an isolated, throwaway test host with known temporary file targets. The CLI process rejection/Stop tests are in `tests/nonprod_cli.rs`; the real-Owner WSS/file library contract remains in the opt-in `wrangler_native_file.rs`. The opt-in `wrangler_cli_process.rs` now verifies a **real Owner MCP → local Wrangler/SQLite DO → separate CLI subprocess** with a fresh temporary Grant: write/read, durable status, same-ID no-replay, changed-intent conflict and clean SIGTERM (Pass on an isolated Linux runner). The same test now restarts the process against its preserved private SQLite state, proves a new Owner write succeeds, then revokes the temporary Grant while its WSS is active: the process exits within 10 seconds and a subsequent Owner mutation produces no file effect. Its identity and Owner token come only from a separately approved private `/tmp/rca-gate1-file-*` fixture, never from an installed Agent; the fixture Grant and test files are removed after verification. The separate `tests/cli_managed.rs` executes the real CLI subprocess over signed loopback WSS with the actual C Supervisor: **SIGTERM** stops a live owned Shell, **Owner revoke** waits for confirmed cleanup and exits 0 after safe policy close (as in Node), and the original **file-only** CLI still rejects Shell with 1008 and its existing failure exit. Both managed shutdown paths persist the terminal SQLite receipt before process exit; uncertain cleanup still fails. These tests use independent temporary roots/identities and never contact a production Worker. This disposable CLI is not evidence of installed lifecycle acceptance; see #914 for current platform-specific results.

Test in a **disposable** checkout:

```sh
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked --all-targets

# Opt-in only: local Wrangler on 127.0.0.1:8777 and a fresh, privately
# approved temporary fixture (native-test-key.pem, device-id, owner-token).
RCA_LOCAL_NATIVE_FILE_ROOT=/tmp/rca-gate1-file-TEST cargo test --locked \
  --test wrangler_cli_process owner_file_receipt_and_sigterm_reach_real_cli_process \
  -- --ignored --exact --nocapture
```

For optional Unix physical CLI checks, build the platform C helper and reserve localhost port 8777. On Linux set `RCA_NATIVE_SUPERVISOR_BIN`; on macOS set `RCA_DARWIN_SUPERVISOR_BIN`, then run `cargo test --locked --test cli_managed -- --ignored --test-threads=1`. On Windows the real CLI/NTFS ACL/Job Object loopback test is `cargo test --locked --test windows_cli -- --nocapture`; it requires no C helper. These are disposable signed WSS and process/receipt checks, not installed Agent, real deployment or Node-to-Rust upgrade. No actual Worker or temporary Owner Grant is required.

The independent pairing reference test uses Node 24; the Rust library does not require Node at runtime.

### Disposable real-Worker verification adapter (unshipped)

The `gate0_nonprod` Cargo **example** is a bounded, Unix-only test client, not a supported Agent executable. It refuses the production hostname and accepts only an explicitly named `rca-rust-gate0-*.workers.dev` preview, the exact `http://127.0.0.1:8777/` with `--local`, or a one-label `*.trycloudflare.com` URL with `--quick-tunnel`. It reads only `gate0-test-key.pem` inside an owner-private absolute `rca-rust-probe-*` directory; this must be a separately created, **throwaway** PKCS#8 identity (0600), approved only in a disposable nonproduction Owner Grant. Never copy an existing paired Agent key or receipt folder. It handles 1–8 prearranged frames and exits; reconnect/status verification requires a fresh process and challenge while preserving only that same disposable SQLite directory.

```sh
# Dedicated disposable preview Worker, when independently provisioned:
cargo run --locked --example gate0_nonprod -- \
  https://rca-rust-gate0-TEST.account.workers.dev/ DEVICE_UUID \
  /tmp/rca-rust-probe-TEST 1

# Isolated local Wrangler on 127.0.0.1:8777, with a private test-only Owner Grant:
cargo run --locked --example gate0_nonprod -- \
  http://127.0.0.1:8777/ DEVICE_UUID /tmp/rca-rust-probe-TEST 1 --local

# Temporary TLS/WSS tunnel to that same isolated local Worker:
cargo run --locked --example gate0_nonprod -- \
  https://ONE-OFF.trycloudflare.com/ DEVICE_UUID \
  /tmp/rca-rust-probe-TEST 1 --quick-tunnel
```

2026-11-20 evidence: isolated Wrangler, HTTPS/WSS Quick Tunnel, and disposable Cloudflare-hosted Worker tests passed with temporary grants. No production Worker, existing paired device, account secret or release was changed. All disposable local/tunnel/hosted test credentials and Worker resources are removed or allowed to expire after verification.

This example exercises a restricted test path, not the production managed executor. Never point it at a real paired device, current identity, or live receipt directory while another Agent can run.

### Chrome DevTools MCP isolation experiment (#1079)

This draft is not an installed Agent feature or an approved public tool interface. On a disposable ordinary-user Linux Session with Node 24, Chrome, Rust and a free loopback port 8777, install the existing Worker dependencies, build its native supervisor and run:

```sh
# From apps/remote-control-mcp-worker
node agent/scripts/build-session-supervisor.mjs
(cd agent/native-rust && cargo test --locked --test mcp_client && cargo build --locked --bin rca-native-nonprod --example chrome_devtools_mcp_bridge)
node tests/fixtures/chrome-mcp-probe.mjs --isolated-local-test
```

The fixture uses a private temporary identity, local Wrangler/SQLite DO, a fixed test command and the existing managed-process admission/receipt path. Both local MCP experiment surfaces use one live official Chrome DevTools MCP process, with its actual catalog, an isolated browser profile and native MCP tool results. The fixture intentionally pins the previously verified upstream package for repeatability. No production Worker, installed Agent, real browser profile or production credentials are used. The `timeout --foreground` option is necessary to keep the wrapper in the owned process group. Revoke must reject new dispatch and confirm cleanup; a separate post-exit inspection remains useful.

The common Rust client also supports receipt-protected calls through the Agent's existing SQLite receipt store. The operation identity binds the curated MCP ID, owned instance, server identity, tool and arguments; a valid upstream result, an upstream tool error, a pre-dispatch rejection and an unknown effect are distinct. Prior receipts prevent replay, including after restart. They do not contain the original result. Receipt-protected calls are tested at the client/store seam; the experimental stdin bridge and installed Agent dispatch are not yet wired to this entrypoint. The transport owner must enforce the call deadline and suppress replies after lease revocation.

The native managed-session registry now also supports exclusive internal protocol stdio, using the same Unix supervisor or Windows Job and the same ownership, lifetime, Stop/Revoke and capacity accounting as ordinary Shell sessions. Protocol stdout is a bounded streaming queue, not the cumulative Shell output buffer. The private stderr excerpt is bounded and kept out of public output pages; it is not a safe receipt. Ordinary and secure Shell input are denied for protocol sessions. Per-exchange deadlines stop the owned session on blocked I/O; a stopped pipe cannot be rearmed. The owner of the eventual MCP dispatch must set the deadline before each serialized exchange and suppress results after revocation.

To verify the real official server over this new internal seam on disposable Ubuntu (without any HTTP test service), use the same supervisor and pinned upstream test package:

```sh
# From agent/native-rust
RCA_NATIVE_SUPERVISOR_BIN="$(realpath ../.build/session-supervisor)" cargo test --locked --test mcp_client official_mcp_uses_owned_protocol_stream_and_effect_receipts -- --ignored --nocapture
```

The test uses an isolated private browser profile, actual managed stdio and SQLite receipts, and confirms cleanup. This is not the installed Agent's public dispatch, enablement, update or result-paging feature.

The managed Agent executor has an opt-in internal signed-WSS path shared by curated MCPs. The release-owned descriptor supplies the MCP ID, expected server name and npm package; only a trusted local caller prepares launch commands. Existing installed entrypoints leave it disabled. The shared MCP client does not hardcode Chrome identity. Internal mcp_start and mcp_call select a curated MCP by ID and bind the current instance; they return existing persistent operation receipts immediately, then settle actual upstream outcomes on the same SQLite owner while a bounded protocol task per active MCP performs I/O. A new discovery operation refreshes the current instance rather than starting another process. No uncertain instance is replaced before its registry cleanup is confirmed. The existing operation-status lookup remains authoritative; result pages are byte-offset base64 chunks of the original native JSON, limited to 32 KiB raw bytes per page, with explicit missing/expired/invalid-offset results. The common mcp_result read path and transient cache are shared across all built-ins, bounded globally per Agent to 8 MiB, 8 results and 30 minutes; it is not persisted across Agent restart. Wire messages and aggregate tool catalogs each have a 2 MiB budget; catalog envelopes additionally allow bounded initialization metadata. A frame exceeding the wire limit is an explicit protocol failure, not a truncated success; pagination cannot recover a frame rejected at ingress. The original JSON-RPC error is available as a separate rpc_error envelope in the same transient result path, while safe receipts preserve the diagnosis and uncertain effect without raw upstream data. Launch rejection before OS process creation is recorded as failed; a possible process effect retains its existing registry identity until cleanup is established. Calls are bounded to 120 seconds and no same-ID retry dispatches an additional effect. Existing installed owner approval, installation, update and Worker exposure are not yet wired.

The signed-WSS test in the existing native process suite uses two disposable protocol peers with different identities and the same tool names to verify source/instance isolation, cross-MCP receipt conflicts, unlisted MCP rejection, delayed response, multibyte/native image/structured content paging, refresh, replay/conflict, default-disabled admission, concurrent existing process queries and revoke during an upstream call. The real official server was verified separately at the same owned protocol/client seam. No external connection service is required. File references remain native MCP content; actual file reads reuse the existing RCA file interface, not a per-MCP file transport. Large file recovery remains an explicit later acceptance requirement.

The experimental adapter's output budget is the existing cumulative 256 KiB process output cap, not a final per-call result retention contract. Its tool catalog is an instance snapshot, and the underlying stdin receipt proves input delivery, not completion of the browser effect. It makes no promise about ChatGPT tool discovery/refresh, cross-platform process ownership, installed MCP management, large traces or automatic npm updates. These remain #1079 implementation/acceptance work.

### Curated MCP installation (unreleased candidate, #1079)

The Standard native candidate uses the existing attended Owner confirmation
through `rca mcp-enable chrome_devtools`. Consent is local, device- and
package-bound, and disabled by default. The authenticated internal
`mcp_start` operation cannot create consent. First authorized use resolves
the official npm latest version, checks a compatible Node runtime (or installs
the official checksum-verified Node archive privately), installs the exact
package, and probes its protocol and a read-only tool before switching the
active installation. The previous verified installation is retained
independently of npm cache. Installation and protocol processes use the existing
owned process registry; a live instance is not replaced during a call.

The Linux candidate uses an isolated Chrome profile; Windows autoConnect and
the public Worker/ChatGPT tool contract still require acceptance. This is not
a release or a statement that those paths have passed. The local consent path
does not change hosted Session policy.

Network-dependent tests are opt-in on a disposable ordinary-user Linux runner
with Chrome and the independently built native supervisor:
```sh
export RCA_NATIVE_SUPERVISOR_BIN="$(realpath ../.build/session-supervisor)"
cargo test --locked --lib builtin_install::tests::real_ -- --ignored --nocapture
cargo test --locked --test builtin_install_wss -- --ignored --nocapture
```
