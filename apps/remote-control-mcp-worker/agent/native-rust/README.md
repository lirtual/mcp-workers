# RCA Rust Native Agent

RCA uses a shared Rust core and platform-owned adapters across Linux x64/arm64, Windows x64 and macOS x64/arm64. The Node Agent retirement is complete ([#914](https://github.com/lirtual/mcp-workers/issues/914)); direct Node/mixed upgrade or rollback is not supported. Preserve identity, approval, signed recovery, STOP and durable receipt contracts. macOS automatic update remains deferred under [#1061](https://github.com/lirtual/mcp-workers/issues/1061); physical macOS lifecycle acceptance was waived under #1035 and remains unverified. Legacy Linux and Root have separate eligibility and acceptance requirements (#911/#912).

## Runtime and release contract

- One Rust core, platform-owned process and filesystem adapters, signed rc-v2 WebSocket, connection-scoped leases, bounded response channel, and exclusive SQLite receipt owner. The single-thread Tokio reactor wakes on socket input, execution completion and liveness deadlines. Unknown effects are never blindly replayed.
- Linux uses the existing C process supervisor and Python stdlib for owner-local management. Windows uses the native process executor, owner-local Task controller and existing PowerShell installer. Rust packages for all five platform profiles contain no Node runtime or JavaScript Agent modules; Node Agent install, update and rollback paths are retired.
- Owner-local initial enrollment, re-pair and upgrade retain existing identity and approval boundaries, signed recovery, PID-bound activation proof and durable recovery state. Detached stable upgrades reuse the same cutover and recovery, never treat launch or a running service as proof. macOS automatic update is unavailable under #1061; stored consent is not effective, and explicit enablement is refused. Node/mixed installations are retired on all five targets; reinstall the native Rust Agent instead of migrating.
- Linux x64 and Windows x64 packages include the Rust Session entry. Linux arm64 does not declare a Session entry. Production Session workflows consume the immutable Latest release; existing sessions are not upgraded in place.
- Manual Native Agent candidates on main produces unpublished reviewed artifacts. Stable labels produce the five exact platform profiles; prerelease review artifacts are not promotable Stable assets. The separate owner-only agent-release workflow verifies exact source, immutable release settings, complete asset inventory, digests and Latest readback. Public installers resolve Latest dynamically. Compatible Agent updates do not require Worker redeployment.

## Verification

Use the existing CI and its published immutable Rust baseline for native Linux recovery. The Linux systemd upgrade/recovery integration verifies real activation, signed-proof refusal, interrupted recovery and identity/receipt preservation, including native-to-native rollback. Historical migration experiments are recorded in Git and #914, not current maintenance requirements. The macOS automatic-update lifecycle remains deferred under #1061 and must not be reported as accepted.

For routine Rust changes, use the crate's existing formatting, Clippy and test checks. Linux real process tests use the existing C supervisor built with `node agent/scripts/build-session-supervisor.mjs`; set `RCA_NATIVE_SUPERVISOR_BIN` to its absolute path. For macOS process tests use `RCA_DARWIN_SUPERVISOR_BIN` with the existing Darwin helper; Windows uses the native Job Object executor. The following opt-in runbooks are disposable nonproduction test tools only, not supported installation commands or additional production release gates.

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

### Curated MCP

The Standard Agent reuses the existing Owner/Device Grant for first
managed use without a local confirmation or preinstallation. Daily-browser
sharing additionally requires the browser's native approval and explicit Owner
authorization for the selected instance and task. Local
`rca mcp-disable chrome_devtools` persists an opt-out and requests asynchronous
cleanup of its owned instance; a successful CLI return does not prove process
termination. Use managed session status for cleanup evidence.
`rca mcp-enable chrome_devtools` explicitly removes the opt-out without a prompt.
The same Owner CLI commands apply to the separately selected daily-browser
identities below; enabling them does not grant native browser connection approval.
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
candidate protocol and read-only browser launch in an isolated profile before publishing its installation pointer.
A slot that has passed only protocol checks must pass the isolated browser probe
before managed reuse, including fallback. Its pending state is part of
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
`mcp_result` over the authorized device's signed WSS. The public interface uses
`builtin_mcp_discover`, `builtin_mcp_call` and `builtin_mcp_result` at the
existing authenticated endpoint. Recover pending operations through the
existing receipt lookup, then read the original result without redispatch.
The public surface is the three curated MCP tools; discover takes no mode and
selects the curated identifier explicitly.
A Worker handshake advertises the unattended curated capability; only a
configured, healthy compatible Agent reports it on the signed connection.
The DO rejects unsupported or stale capability before starting an instance.
The Worker advertises managed and shared-browser negotiation in addition to the legacy curated handshake. A fresh signed managed or shared report admits managed starts/calls; shared starts/calls require the shared report negotiated with the Worker and derived from the actual registered launch identities. A managed-only report rejects shared starts/calls as unsupported_agent before dispatch, while a supported but unavailable instance retains its local failure result. Older Agent reports retain result reads. The new Agent reports the legacy contract to an older Worker but rejects retired starts. Ordinary RCA operations remain unchanged. Deploy the compatible Worker before
issuing the corresponding Agent release. The Agent uses its existing SQLite receipt owner and managed
Unix supervisor or Windows Job; protocol stdio remains separate from Shell
input and output. Calls bind the curated MCP ID, actual instance, server
identity, tool and arguments. A fresh discovery operation refreshes a live
instance without changing its browser. The #1117 public discovery schema has no mode. All explicit legacy modes, including default, are rejected for new starts. Historical results remain available through the existing receipt/result readers.
Chrome DevTools owns a persistent private browser profile, with the official PWA,
extension and virtual WebAuthn categories. Experimental WebMCP and third-party
developer tool discovery remain off; PWA requires an MCP-owned pipe.
Windows uses a visible window station when available and headless otherwise.
On Windows a new start resolves the current user's HTTPS UserChoice association
and selects the installed Chrome or Edge Stable executable. A recognized but
missing executable fails; an unsupported or unavailable association selects
installed Chrome then Edge. Linux/WSL2 queries the current user's HTTPS desktop association via a bounded xdg-mime lookup; macOS uses Launch Services. Both resolve standard installed Chrome or Edge paths and launch headlessly, except fixed Ubuntu Sessions: their managed launch uses a supervised local Xvfb display on demand (#1291). The isolated installation probe remains headless. On all platforms the isolated probe uses the selected executable before cached reuse. Unsupported or absent associations fall back to installed Chrome then Edge; a recognized default with no executable fails explicitly. Custom browser installation paths and other distributions are not claimed as supported.
Chrome keeps the original managed-home and browser-profile; Edge uses separate
managed-home-edge and browser-profile-edge directories. The managed default
`chrome_devtools` does not access, copy or attach daily browser data. A new
managed launch resolves the browser again; a live instance remains bound until
stopped. Physical Windows Edge launch is verified in #1117; this does not claim
real-device acceptance on every platform.
Arbitrary flags, endpoints and commands are not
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

#### Owner daily-browser instance sharing (#1492)

Select `chrome_devtools_shared_chrome` for the current ordinary Windows
user's standard Chrome Stable instance, or `chrome_devtools_shared_edge`
for Edge Stable. These are distinct curated identities using the official
Chrome DevTools MCP, not legacy connection modes. Each has its own RCA
connection lifecycle and local opt-out. A compatible Agent and a
verifiable native endpoint are required; hosted Sessions, custom data
directories, other channels and unsupported platforms are not silently
substituted. The managed default and #1460 Session Profile ownership
are unchanged.

The shared instance is the selected browser's entire User Data Directory:
it can contain multiple Profiles and native browsing contexts, not isolated
tabs or Profiles. Before sharing, the Owner explicitly selects the
browser and approves the task scope. Only task-authorized data may be
operated on; the Owner completes protected authentication and credential
entry. Sharing does not bypass website restrictions or guarantee Google
or Slack login success.

If the native remote-debugging endpoint is not available, the Owner uses
`chrome://inspect/#remote-debugging` or `edge://inspect/#remote-debugging`
in the selected browser to enable debugging where permitted. The Agent
does not change browser settings, start a debugging browser or accept
approval for the Owner. A new native connection requires actual browser
approval. Shared discovery completes only after a real read-only native
connection probe and publishes the native tool catalog, not the probe's
raw page data. Reuse a live discovered instance; a wrong, stale or
unavailable target must fail, not select the default browser. Review
the original receipt and its result before submitting a new intent.

Stop the exact shared connection session ID using the existing
`stop_session` operation and verify termination: only the RCA-owned MCP
connection is stopped, not the user-owned browser. Use
`rca mcp-disable chrome_devtools_shared_chrome` or
`rca mcp-disable chrome_devtools_shared_edge` to persist a local opt-out
and invalidate that identity's instances. Re-enable through
`rca mcp-enable MCP_ID` if desired; native approval and fresh discovery
are still required for reconnection. Agent release, platform support and
actual attended connection acceptance must be verified separately from
the Worker/public contract.

Historical #1079, #1092 and #1096 acceptance records describe superseded
browser connection contracts. #1117 records the replacement managed browser
contract, actual Windows Edge interaction and persistence, and real ChatGPT
client discovery/call; it is not acceptance of #1492. Linux abrupt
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
cargo test --locked --lib real_session_browser_timeout_closes_and_recovers_without_replay -- --ignored --nocapture
cargo test --locked --lib builtin_install::tests::abrupt_install_restart -- --ignored --nocapture
cargo test --locked --test builtin_install_wss -- --ignored --nocapture
cargo test --locked --test mcp_client official_mcp_uses_owned_protocol_stream_and_effect_receipts -- --ignored --nocapture
```

The opt-in Windows shared-browser candidate test uses a fresh, disjoint
synthetic data directory and identity, and needs a human with the actual
browser window. Set `RCA_SHARED_BROWSER_TEST_ROOT` to an existing **empty**
disposable directory named `slimo-rca1492-candidate-*`, and
`RCA_SHARED_BROWSER_TEST_EXECUTABLE` to the known installed selected browser executable, and
`RCA_SHARED_BROWSER_TEST_KIND` to `chrome` or `edge`.
Run `cargo test --locked --lib real_shared_browser_handoff_and_disconnect -- --ignored --nocapture --test-threads=1`.
Only operate the explicitly created synthetic browser: click the fixture
button, enable native debugging, and approve its actual native prompt.
This test does not attach to a real daily browser or touch the installed
Agent's identity. After the exact shared MCP stop is confirmed it verifies
the synthetic browser remains running; the fixture itself then cleans up
its own browser.
To validate live native withdrawal and restart instead, run the same command
with `real_shared_browser_handoff_and_revoke`. After the human/Agent handoff,
when the fixture reports `RCA1492_REVOKE_PENDING`, turn remote debugging off
in that synthetic browser. It checks loss of the live listener, rejection of
the stale instance without a dispatched call, and preservation of the browser;
it then restarts only the synthetic browser and local receipt owner, verifying
the withdrawn endpoint and stale instance remain unavailable. It does not
claim a real installed Agent upgrade or access the user's daily browser.

The loopback Wrangler fixture uses a fresh temporary identity, first-use
admission through the existing grant, actual npm latest, the existing DO and native WSS dispatch, and one
official MCP instance. Its fixed search/call and independent-tool views are
test adapters only; they verify native schemas and image results, receipt
deduplication, changed-intent conflict, wrong-device rejection and confirmed
revocation. They do not establish compatibility with a real ChatGPT client.
