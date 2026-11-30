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

### Curated MCP candidate (#1079)

The Standard native candidate reuses the existing Owner/Device Grant for first
use without a local confirmation or preinstallation. Local
`rca mcp-disable chrome_devtools` persists an opt-out and requests asynchronous
cleanup of its owned instance; a successful CLI return does not prove process
termination. Use managed session status for cleanup evidence.
`rca mcp-enable chrome_devtools` explicitly removes the opt-out without a prompt.
A new generation invalidates previously admitted instances; installed packages,
browser profile and historical receipts remain intact. This policy is not an
independent OS security boundary. A legacy package directory with a missing
policy record could represent an earlier disable and requires an explicit local
enable or disable decision. No package directory means no previous opt-out in
the legacy implementation. Initial policy and directory publish together; an
interrupted unpublished stage is discarded on retry. Idle instances stop after ten minutes between
operations, releasing the existing upgrade gate; rediscovery uses a new
operation ID and never replays a prior call. Remote requests cannot supply an
arbitrary package, registry or launch command. First authorized use
resolves npm latest, reuses compatible Node or installs a checksum-verified
official archive privately, installs the exact package, and checks the
candidate protocol before publishing its installation pointer. Managed and
isolated modes also require the read-only browser probe in an isolated profile.
For system-default existing mode, installation checks initialization and tool
discovery without launching or connecting to a daily browser or requiring Chrome.
A slot that has passed only protocol checks must pass the isolated browser probe
before managed/isolated reuse, including fallback. Its pending state is part of
the existing private installation record and a per-package marker. Older
Agents see a protocol-only candidate as ineligible and can use the retained
fully verified previous slot. Subsequent updates prioritize retaining that
last fully verified slot. If no such slot exists, a downgrade cannot promise
managed-browser recovery; upgrading back preserves the new contract.
The previous usable package is retained independently of npm cache. A private OS file lock serializes preparation across built-ins and reconnects;
fresh preparation recovers unreferenced private package and Node staging slots.
The lock is released on process death without unlinking its file.
An explicit incompatible server identity, negotiated protocol or malformed
mandatory tool catalog at actual startup rejects the current slot. Startup
transport, malformed protocol or size failures can also recover the same
discovery operation once using the previous installation after confirmed
owned-process cleanup, without permanently rejecting the current package.
Recovery does not query the registry or install another candidate. Browser tool
errors and authorization failures are not treated as package incompatibility.
No live instance is replaced mid-call or unknown tool effect replayed.

The existing Worker/DO routes internal `mcp_start`, `mcp_call` and
`mcp_result` over the authorized device's signed WSS. The public candidate uses
`builtin_mcp_discover`, `builtin_mcp_call` and `builtin_mcp_result` at the
existing authenticated endpoint. Recover pending operations through the
existing receipt lookup, then read the original result without redispatch.
The final public surface remains subject to real ChatGPT acceptance.
A Worker handshake advertises the unattended curated capability; only a
configured, healthy compatible Agent reports it on the signed connection.
The DO rejects unsupported or stale capability before starting an instance.
Mixed releases continue ordinary RCA operations without silently changing the
meaning of the old default browser mode. Deploy the compatible Worker before
issuing the corresponding Agent release. The Agent uses its existing SQLite receipt owner and managed
Unix supervisor or Windows Job; protocol stdio remains separate from Shell
input and output. Calls bind the curated MCP ID, actual instance, server
identity, tool and arguments. A fresh discovery operation refreshes a live
instance in the same mode. Discovery accepts an optional curated mode and returns
the selected mode and supported modes. Chrome DevTools defaults to an MCP-owned persistent private profile, with
the official PWA, extension and virtual WebAuthn categories. Experimental WebMCP and third-party developer tool discovery remain off; PWA requires an MCP-owned pipe. Windows uses a visible window station when available
and headless mode otherwise; Unix launches headless. Explicit `isolated` retains
the temporary-profile behavior. On Windows, explicit `existing` reads the current user's HTTPS UserChoice
association at launch, selects Chrome or Edge Stable's standard User Data directory,
and passes it to the official `--autoConnect` flow. Native browser debugging
approval is required. An unsupported/missing association or profile fails explicitly;
there is no fallback to another browser, profile creation, or browser launch.
Custom profile locations, other Chromium distributions and non-Windows existing
mode are not yet supported. The compatible Worker translates public existing
to a distinct internal start intent; old Agents reject it and their discovery
catalog does not advertise that public mode. The new Agent refuses a fresh
legacy Chrome-only start. Historical results remain readable with their
legacy meaning identified. Discovery only confirms the tool catalog; a
successful browser tool such as list_pages is needed to confirm attachment.
Microsoft documents Edge's connection path, but upstream only guarantees
Chrome / Chrome for Testing. A new launch reads the current association; a
live instance stays bound until stopped. To switch modes, stop the exact previous managed session and confirm
cleanup before rediscovery. Arbitrary flags, endpoints and commands are not
accepted. The managed profile and home are outside installation slots so
package replacement and fallback do not delete them. Browser session restoration
and optional tools remain subject to host/browser support. For servers advertising listChanged, a pre-dispatch ping drains
queued notifications; a changed catalog requires rediscovery. This does not
make concurrent upstream catalog changes atomic. Results are the original MCP JSON, including native image, resource,
structured and error content, with 32 KiB raw byte-offset pages. Worker-side
reassembly rejects missing, invalid or mismatched pages. Cache budget is 8 MiB,
8 results and 30 minutes per Agent; it is not persistent across restart.
Individual wire messages and aggregate catalogs each have a 2 MiB limit;
a catalog envelope also accommodates initialization metadata. An oversized
upstream frame is an explicit failure, not a truncated success. File references are preserved. The shared read_file tool supports explicit
base64 byte ranges (32 KiB per page), with offsets, total bytes, EOF and a
metadata-based file stamp for completed files. This detects ordinary file
changes but is not an immutable snapshot. The loopback fixture validates a
real official screenshot file exceeding the MCP frame limit by SHA-256.

#1079 production acceptance covers the default managed Chrome mode and real
ChatGPT discovery/call. Client-side catalog refresh remains separate acceptance
evidence. Existing daily Chrome remains unverified under #1092;
the unified Windows system-default `existing` candidate (#1096) requires a
released Agent and actual RAY-WORKSPACE Edge acceptance before production support. Linux abrupt
interruption was exercised by killing the isolated update harness during actual
npm installation, then restoring the previous official package; other OS crash
paths are not yet verified. Failed managed install
commands expose their phase, exit code and existing session identifier;
probe failures retain the stage and safe protocol reason. The most recent
failed protocol exchange in an installed MCP also retains a bounded stderr
prefix (base64) in its Owner-private `builtin-mcp/<id>/last-diagnostic.json`;
not a durable receipt or automatically published tool result. It may contain
sensitive browser or upstream details and can be incomplete. Actual acceptance uses the existing production RCA connection after
its release gates; no second Worker or hosted Session policy change.

On a disposable ordinary-user Linux runner with Chrome and the Worker
dependencies, use the independently built native supervisor. Network-dependent
tests are opt-in:

```sh
# From apps/remote-control-mcp-worker
node agent/scripts/build-session-supervisor.mjs
(cd agent/native-rust && cargo build --locked --bin rca-native-nonprod)
node tests/fixtures/chrome-mcp-probe.mjs --isolated-local-test
# From agent/native-rust
export RCA_NATIVE_SUPERVISOR_BIN="$(realpath ../.build/session-supervisor)"
cargo test --locked --lib builtin_install::tests::real_ -- --ignored --nocapture
cargo test --locked --lib builtin_install::tests::abrupt_install_restart -- --ignored --nocapture
cargo test --locked --test builtin_install_wss -- --ignored --nocapture
cargo test --locked --test mcp_client official_mcp_uses_owned_protocol_stream_and_effect_receipts -- --ignored --nocapture
```

The loopback Wrangler fixture uses a fresh temporary identity, first-use
admission through the existing grant, actual npm latest, the existing DO and native WSS dispatch, and one
official MCP instance. Its fixed search/call and independent-tool views are
test adapters only; they verify native schemas and image results, receipt
deduplication, changed-intent conflict, wrong-device rejection and confirmed
revocation. They do not establish compatibility with a real ChatGPT client.
