//! Unix process/SQLite compatibility against the independent Node Agent
//! receipt contract and a disposable, actual C-supervised shell.
#![cfg(any(target_os = "linux", target_os = "macos"))]

#[cfg(target_os = "macos")]
use rca_native_agent::darwin_managed::{
    CleanupState, DarwinManagedSessions as ManagedSessions, InputOutcome, SessionState,
};
#[cfg(target_os = "linux")]
use rca_native_agent::linux_managed::{
    InputOutcome, LinuxManagedSessions as ManagedSessions, SessionState,
};
#[cfg(target_os = "linux")]
use rca_native_agent::linux_supervisor::CleanupState;
use rca_native_agent::native_process::{
    execute_process_read, parse_process_mutation, parse_process_read, NativeProcessEngine,
    ProcessMutation, ProcessRead,
};
use rca_native_agent::receipts::{Admission, ReceiptStore};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn sessions() -> Arc<ManagedSessions> {
    #[cfg(target_os = "linux")]
    let helper = std::env::var("RCA_NATIVE_SUPERVISOR_BIN")
        .expect("explicit Linux C supervisor required for physical process tests");
    #[cfg(target_os = "macos")]
    let helper = std::env::var("RCA_DARWIN_SUPERVISOR_BIN")
        .expect("explicit Darwin C supervisor required for physical process tests");
    assert!(Path::new(&helper).is_file());
    Arc::new(
        ManagedSessions::new(
            Path::new(&helper),
            Path::new("/bin/sh"),
            Duration::from_secs(10),
        )
        .unwrap(),
    )
}

fn receipt_dir() -> tempfile::TempDir {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    std::fs::set_permissions(root.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    root
}

fn until_state(
    engine: &mut NativeProcessEngine,
    receipts: &mut ReceiptStore,
    id: &str,
    state: &str,
) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        engine.reconcile(receipts).unwrap();
        if receipts.get(id).unwrap().unwrap().state == state {
            return;
        }
        assert!(Instant::now() < deadline, "receipt did not reach {state}");
        std::thread::sleep(Duration::from_millis(15));
    }
}

#[test]
fn parses_node_process_arguments_and_rejects_protocol_smuggling() {
    let sid = "00000000-0000-4000-8000-000000000000";
    assert!(matches!(
        parse_process_mutation("start_process", &json!({"command":"printf ok"})),
        Some(ProcessMutation::Start {
            timeout_ms: 1000,
            ..
        })
    ));
    assert!(
        parse_process_mutation("start_process", &json!({"command":"😀".repeat(4097)})).is_none()
    );
    assert!(parse_process_mutation("start_process", &json!({"command":"echo \u{0}"})).is_none());
    for args in [
        json!({"command":"ok", "timeout_ms":30001}),
        json!({"command":"ok", "timeout_ms":-1}),
        json!({"command":"ok", "timeout_ms":1.2}),
        json!({"command":"ok", "extra":true}),
    ] {
        assert!(parse_process_mutation("start_process", &args).is_none());
    }
    assert!(parse_process_mutation(
        "interact_with_process",
        &json!({"session_id":sid,"input":"中😀\n"})
    )
    .is_some());
    assert!(parse_process_mutation(
        "interact_with_process",
        &json!({"session_id":sid,"input":"a".repeat(8193)})
    )
    .is_none());
    assert!(parse_process_mutation(
        "interact_with_process",
        &json!({"session_id":sid,"input":""})
    )
    .is_none());
    assert!(
        parse_process_mutation("force_terminate", &json!({"session_id":sid,"pid":123})).is_none()
    );
    assert!(
        parse_process_mutation("force_terminate", &json!({"session_id":"not-a-uuid"})).is_none()
    );
    assert!(matches!(
        parse_process_read("list_sessions", &json!({})),
        Some(ProcessRead::List)
    ));
    assert!(matches!(
        parse_process_read("list_sessions", &json!({"extra":1})),
        Some(ProcessRead::Failed)
    ));
    assert!(matches!(
        parse_process_read("read_process_output", &json!({"session_id":sid})),
        Some(ProcessRead::Output {
            offset: 0,
            length: 16384,
            ..
        })
    ));
    assert!(matches!(
        parse_process_read(
            "read_process_output",
            &json!({"session_id":sid,"length":65537})
        ),
        Some(ProcessRead::Failed)
    ));
    assert!(parse_process_read("run_command", &json!({})).is_none());
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn digest_goldens_match_node_24_normalized_process_args() {
    let root = receipt_dir();
    let mut receipts = ReceiptStore::open(root.path()).unwrap();
    let registry = sessions();
    let mut engine = NativeProcessEngine::new(Arc::clone(&registry));
    let start = engine
        .execute(
            &mut receipts,
            "p-gold-start",
            "start_process",
            &json!({"command":"printf ok"}),
            || true,
        )
        .unwrap();
    assert_eq!(
        start.receipt.unwrap().argument_digest,
        "2e375ea53a2a26589f02b999d73d734f50d50531a8489170f040ede245da076a"
    );
    // Fixed Node 24 digests cover ReceiptStore's canonical algorithm.
    // The engine itself correctly rejects first requests to missing sessions
    // without admission; a real-session action is covered in the next test.
    let sid = "00000000-0000-4000-8000-000000000000";
    let input = receipts
        .admit(
            "p-gold-input",
            "interact_with_process",
            &json!({"session_id":sid,"input":"中😀\n"}),
        )
        .unwrap();
    let Admission::New(input) = input else {
        panic!("expected new input receipt");
    };
    assert_eq!(
        input.argument_digest,
        "91d13bbfd7674d8163bf2816c4513705858a925f22e1897c3168dcac65a70554"
    );
    let stop = receipts
        .admit("p-gold-stop", "force_terminate", &json!({"session_id":sid}))
        .unwrap();
    let Admission::New(stop) = stop else {
        panic!("expected new terminate receipt");
    };
    assert_eq!(
        stop.argument_digest,
        "c00f2cfb0ed26267781d6f92441b734949f974c8afe8a2dba14469c7d8cd3420"
    );
    assert_eq!(
        registry.stop_all(Duration::from_secs(5)),
        CleanupState::Confirmed
    );
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn start_input_exit_receipt_and_same_id_never_replay() {
    let root = receipt_dir();
    let mut receipts = ReceiptStore::open(root.path()).unwrap();
    let registry = sessions();
    let mut engine = NativeProcessEngine::new(Arc::clone(&registry));
    let args = json!({"command":"IFS= read -r v; printf '%s' \"$v\"", "timeout_ms":0});
    let start = engine
        .execute(&mut receipts, "p-start-a", "start_process", &args, || true)
        .unwrap();
    assert_eq!(start.state, "running");
    let sid = start.session_id.unwrap();
    assert_eq!(registry.list().len(), 1);
    let repeat = engine
        .execute(&mut receipts, "p-start-a", "start_process", &args, || true)
        .unwrap();
    assert_eq!(repeat.state, "running");
    assert_eq!(repeat.session_id.as_deref(), Some(sid.as_str()));
    assert_eq!(
        registry.list().len(),
        1,
        "same ID must not launch another command"
    );
    assert_eq!(
        engine
            .execute(
                &mut receipts,
                "p-start-a",
                "start_process",
                &json!({"command":"printf other","timeout_ms":0}),
                || true
            )
            .unwrap()
            .state,
        "conflict"
    );

    let input = json!({"session_id":sid,"input":"中😀\n"});
    assert_eq!(
        engine
            .execute(
                &mut receipts,
                "p-input-a",
                "interact_with_process",
                &input,
                || true
            )
            .unwrap()
            .state,
        "completed"
    );
    assert_eq!(
        engine
            .execute(
                &mut receipts,
                "p-input-a",
                "interact_with_process",
                &input,
                || true
            )
            .unwrap()
            .state,
        "completed"
    );
    assert_eq!(
        engine
            .execute(
                &mut receipts,
                "p-input-a",
                "interact_with_process",
                &json!({"session_id":sid,"input":"different\n"}),
                || true
            )
            .unwrap()
            .state,
        "conflict"
    );
    until_state(&mut engine, &mut receipts, "p-start-a", "completed");
    let read = parse_process_read("read_process_output", &json!({"session_id":sid})).unwrap();
    let wire = execute_process_read(&registry, "00000000-0000-4000-8000-000000000000", &read);
    let message: Value = serde_json::from_str(&wire).unwrap();
    assert_eq!(message["status"], "completed");
    let text: Value = serde_json::from_str(message["text"].as_str().unwrap()).unwrap();
    assert_eq!(text["output"], "中😀");
    assert_eq!(text["state"], "completed");
    assert!(text["started_at"].as_str().unwrap().ends_with('Z'));
    // Independent Node sessions.ts::snapshot contract: ISO-8601 UTC with
    // three fractional digits, refreshed on each observation.
    let observed = text["last_observed_at"].as_str().unwrap();
    assert_eq!(observed.len(), 24);
    assert_eq!(&observed[4..5], "-");
    assert_eq!(&observed[10..11], "T");
    assert_eq!(&observed[19..20], ".");
    assert!(observed.ends_with('Z'));
    std::thread::sleep(Duration::from_millis(20));
    let again: Value = serde_json::from_str(&execute_process_read(
        &registry,
        "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee",
        &ProcessRead::List,
    ))
    .unwrap();
    let snapshots: Value = serde_json::from_str(again["text"].as_str().unwrap()).unwrap();
    let later = snapshots[0]["last_observed_at"].as_str().unwrap();
    assert!(
        later > observed,
        "list_sessions must refresh last_observed_at"
    );
    assert_eq!(
        registry.stop_all(Duration::from_secs(2)),
        CleanupState::Confirmed
    );

    drop(engine);
    drop(receipts);
    let mut restarted = ReceiptStore::open(root.path()).unwrap();
    let next_registry = sessions();
    let mut next = NativeProcessEngine::new(Arc::clone(&next_registry));
    let outcome = next
        .execute(&mut restarted, "p-start-a", "start_process", &args, || true)
        .unwrap();
    assert_eq!(outcome.state, "completed");
    assert!(
        next_registry.list().is_empty(),
        "restart replayed a persisted operation"
    );
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn interrupted_running_receipt_recovers_unknown_without_replay() {
    let root = receipt_dir();
    let registry = sessions();
    let mut receipts = ReceiptStore::open(root.path()).unwrap();
    let mut engine = NativeProcessEngine::new(Arc::clone(&registry));
    let args = json!({"command":"sleep 30","timeout_ms":0});
    let started = engine
        .execute(&mut receipts, "p-crash-a", "start_process", &args, || true)
        .unwrap();
    assert_eq!(started.state, "running");
    assert_eq!(
        registry.stop_all(Duration::from_secs(5)),
        CleanupState::Confirmed
    );
    drop(engine);
    drop(receipts);
    let mut reopened = ReceiptStore::open(root.path()).unwrap();
    assert_eq!(reopened.get("p-crash-a").unwrap().unwrap().state, "unknown");
    let next_registry = sessions();
    let mut next = NativeProcessEngine::new(Arc::clone(&next_registry));
    let same = next
        .execute(&mut reopened, "p-crash-a", "start_process", &args, || true)
        .unwrap();
    assert_eq!(same.state, "unknown");
    assert!(next_registry.list().is_empty());
    assert_eq!(
        next.execute(
            &mut reopened,
            "p-crash-a",
            "start_process",
            &json!({"command":"printf bad","timeout_ms":0}),
            || true
        )
        .unwrap()
        .state,
        "conflict"
    );
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn revoked_lease_cannot_launch_or_write_and_keeps_known_no_effect() {
    let root = receipt_dir();
    let mut receipts = ReceiptStore::open(root.path()).unwrap();
    let registry = sessions();
    let mut engine = NativeProcessEngine::new(Arc::clone(&registry));
    assert_eq!(
        engine
            .execute(
                &mut receipts,
                "p-revoked",
                "start_process",
                &json!({"command":"printf forbidden","timeout_ms":0}),
                || false
            )
            .unwrap()
            .state,
        "unavailable"
    );
    assert!(registry.list().is_empty());
    assert!(receipts.get("p-revoked").unwrap().is_none());
    // Revocation just after admission must also prevent launch.
    let calls = std::cell::Cell::new(0);
    let after_admission = engine
        .execute(
            &mut receipts,
            "p-revoked-after",
            "start_process",
            &json!({"command":"printf forbidden","timeout_ms":0}),
            || {
                let prior = calls.get();
                calls.set(prior + 1);
                prior == 0
            },
        )
        .unwrap();
    assert_eq!(after_admission.state, "failed");
    assert_eq!(
        receipts.get("p-revoked-after").unwrap().unwrap().state,
        "failed"
    );
    assert!(registry.list().is_empty());
    let sid = "00000000-0000-4000-8000-000000000000";
    let outcome = engine
        .execute(
            &mut receipts,
            "p-revoked-input",
            "interact_with_process",
            &json!({"session_id":sid,"input":"do not send"}),
            || false,
        )
        .unwrap();
    assert_eq!(outcome.state, "unavailable");
    assert!(receipts.get("p-revoked-input").unwrap().is_none());
    assert_eq!(registry.stop_all(Duration::ZERO), CleanupState::Confirmed);
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn owned_terminate_waits_for_confirmed_cleanup() {
    let root = receipt_dir();
    let mut receipts = ReceiptStore::open(root.path()).unwrap();
    let registry = sessions();
    let mut engine = NativeProcessEngine::new(Arc::clone(&registry));
    let started = engine
        .execute(
            &mut receipts,
            "p-stop-start",
            "start_process",
            &json!({"command":"sleep 30","timeout_ms":0}),
            || true,
        )
        .unwrap();
    let sid = started.session_id.unwrap();
    let stopped = engine
        .execute(
            &mut receipts,
            "p-stop-op",
            "force_terminate",
            &json!({"session_id":sid}),
            || true,
        )
        .unwrap();
    assert_eq!(stopped.state, "completed");
    let ended = registry.get(&sid).unwrap();
    assert_eq!(ended.state, SessionState::Completed);
    assert_eq!(ended.cleanup, Some(CleanupState::Confirmed));
    assert_eq!(
        registry.stop_all(Duration::from_secs(1)),
        CleanupState::Confirmed
    );
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn missing_managed_session_does_not_consume_receipts() {
    let root = receipt_dir();
    let mut receipts = ReceiptStore::open(root.path()).unwrap();
    let registry = sessions();
    let mut engine = NativeProcessEngine::new(Arc::clone(&registry));
    let missing = "00000000-0000-4000-8000-000000000000";
    for (operation, tool, args) in [
        (
            "p-missing-input",
            "interact_with_process",
            json!({"session_id":missing,"input":"x"}),
        ),
        (
            "p-missing-stop",
            "force_terminate",
            json!({"session_id":missing}),
        ),
    ] {
        let result = engine
            .execute(&mut receipts, operation, tool, &args, || true)
            .unwrap();
        assert_eq!(result.state, "not_found");
        assert!(result.receipt.is_none());
        assert!(receipts.get(operation).unwrap().is_none());
    }
    assert_eq!(registry.stop_all(Duration::ZERO), CleanupState::Confirmed);
}

#[test]
#[ignore = "requires disposable Unix runner and platform C helper"]
fn max_output_page_is_adapted_to_bounded_wss_frame() {
    let root = receipt_dir();
    let mut receipts = ReceiptStore::open(root.path()).unwrap();
    let registry = sessions();
    let mut engine = NativeProcessEngine::new(Arc::clone(&registry));
    let started = engine
        .execute(
            &mut receipts,
            "p-large-output",
            "start_process",
            &json!({"command":"yes Z | head -c 65536; sleep 2","timeout_ms":0}),
            || true,
        )
        .unwrap();
    let sid = started.session_id.unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while registry
        .read_output(&sid, 0, 65536)
        .unwrap()
        .unwrap()
        .page
        .next_offset
        < 65536
    {
        assert!(Instant::now() < deadline, "large output did not arrive");
        std::thread::sleep(Duration::from_millis(15));
    }
    let mut offset = 0usize;
    let mut output = String::new();
    while offset < 65536 {
        let wire = execute_process_read(
            &registry,
            "dddddddd-dddd-dddd-dddd-dddddddddddd",
            &ProcessRead::Output {
                session_id: sid.clone(),
                offset,
                length: 65536,
            },
        );
        assert!(wire.len() <= 65536, "encoded WSS frame exceeded 64 KiB");
        let frame: Value = serde_json::from_str(&wire).unwrap();
        assert_eq!(frame["status"], "completed", "{frame}");
        let page: Value = serde_json::from_str(frame["text"].as_str().unwrap()).unwrap();
        let next = page["next_offset"].as_u64().unwrap() as usize;
        assert!(
            next > offset && next <= 65536,
            "pagination failed to advance"
        );
        output.push_str(page["output"].as_str().unwrap());
        offset = next;
    }
    assert_eq!(output.len(), 65536);
    assert_eq!(output.as_bytes()[0], b'Z');
    assert_eq!(
        registry.stop_all(Duration::from_secs(5)),
        CleanupState::Confirmed
    );
}

#[test]
#[ignore = "requires independently built native supervisor"]
fn private_protocol_streams_are_separate_reusable_and_revoke_with_existing_registry() {
    use std::io::{Read, Write};
    let registry = sessions();
    let (started, mut protocol) = registry
        .start_protocol(
            "printf 'diagnostic-only' >&2; dd if=/dev/zero bs=1024 count=320 2>/dev/null; cat",
            Instant::now() + Duration::from_secs(5),
        )
        .unwrap();
    assert!(registry.read_output(&started.session_id, 0, 64).is_err());
    assert_eq!(
        registry.write_input(&started.session_id, "shell-injection"),
        InputOutcome::Failed
    );
    assert_eq!(
        registry.write_secure_input(&started.session_id, "secure-injection"),
        InputOutcome::Failed
    );
    let mut payload = vec![1; 320 * 1024];
    protocol.reader.read_exact(&mut payload).unwrap();
    assert!(payload.iter().all(|b| *b == 0));
    let diagnostic_deadline = Instant::now() + Duration::from_secs(2);
    while !String::from_utf8_lossy(&protocol.stderr_excerpt()).contains("diagnostic-only") {
        assert!(
            Instant::now() < diagnostic_deadline,
            "private stderr was not retained"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    protocol.writer.write_all(b"actual-protocol").unwrap();
    let mut echoed = [0; 15];
    protocol.reader.read_exact(&mut echoed).unwrap();
    assert_eq!(&echoed, b"actual-protocol");
    assert_eq!(
        registry.stop_all(Duration::from_secs(5)),
        CleanupState::Confirmed
    );
    assert!(protocol.writer.write_all(b"after-revoke").is_err());
}

#[test]
#[ignore = "requires independently built native supervisor"]
fn protocol_call_timeout_stops_the_owned_process_and_cannot_be_rearmed() {
    use std::io::{Read, Write};
    let registry = sessions();
    let (started, mut protocol) = registry
        .start_protocol(
            "printf 'ready'; sleep 30",
            Instant::now() + Duration::from_secs(3),
        )
        .unwrap();
    let mut ready = [0; 5];
    protocol.reader.read_exact(&mut ready).unwrap();
    assert_eq!(&ready, b"ready");
    protocol
        .deadline
        .set(Instant::now() + Duration::from_millis(120))
        .unwrap();
    let start = Instant::now();
    let error = protocol.reader.read_exact(&mut [0]).unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
    assert!(start.elapsed() < Duration::from_secs(2));
    assert!(protocol
        .deadline
        .set(Instant::now() + Duration::from_secs(5))
        .is_err());
    assert!(protocol.writer.write_all(b"no replay").is_err());
    assert_eq!(
        registry.stop_all(Duration::from_secs(5)),
        CleanupState::Confirmed
    );
    assert_eq!(
        registry.get(&started.session_id).unwrap().cleanup,
        Some(CleanupState::Confirmed)
    );
}

#[test]
#[ignore = "requires independently built native supervisor"]
fn protocol_write_timeout_stops_blocked_pipe_without_retry() {
    use std::io::Write;
    let registry = sessions();
    let (started, mut protocol) = registry
        .start_protocol("sleep 30", Instant::now() + Duration::from_secs(2))
        .unwrap();
    protocol
        .deadline
        .set(Instant::now() + Duration::from_millis(200))
        .unwrap();
    let start = Instant::now();
    assert!(protocol.writer.write_all(&vec![b'x'; 512 * 1024]).is_err());
    assert!(start.elapsed() < Duration::from_secs(2));
    assert!(protocol
        .deadline
        .set(Instant::now() + Duration::from_secs(5))
        .is_err());
    assert_eq!(
        registry.stop_all(Duration::from_secs(5)),
        CleanupState::Confirmed
    );
    assert_eq!(
        registry.get(&started.session_id).unwrap().cleanup,
        Some(CleanupState::Confirmed)
    );
}

#[test]
fn protocol_launch_errors_before_exec_leave_no_owned_session() {
    let root = tempfile::tempdir().unwrap();
    let registry = ManagedSessions::new(
        &root.path().join("absent-supervisor"),
        std::path::Path::new("/bin/sh"),
        Duration::from_secs(30),
    )
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    let rejected = registry
        .start_protocol("", deadline)
        .err()
        .expect("invalid command");
    assert!(rejected.session_id.is_none());
    assert!(registry.list().is_empty());
    let missing = registry
        .start_protocol("sleep 30", deadline)
        .err()
        .expect("missing supervisor");
    assert!(
        missing.session_id.is_none(),
        "no supervisor process was launched"
    );
    assert!(registry.list().is_empty());
    assert_eq!(
        registry.stop_all(Duration::from_millis(100)),
        CleanupState::Confirmed
    );
}

#[test]
fn lost_supervisor_handshake_retains_owned_result_but_not_confirmed_cleanup_block() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    // The fixture stands in for the trusted supervisor's normal wait status.
    // It emits no ready ACK; the process outcome must remain uncertain.
    let helper = root.path().join("helper");
    std::fs::write(&helper, "#!/bin/sh\nexit 0\n").unwrap();
    std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
    let registry = Arc::new(
        ManagedSessions::new(&helper, Path::new("/bin/sh"), Duration::from_secs(5)).unwrap(),
    );
    let error = registry
        .start_protocol("printf ignored", Instant::now() + Duration::from_secs(5))
        .err()
        .expect("no ready ACK");
    let id = error.session_id.expect("owned entry retained");
    let entry = registry.get(&id).unwrap();
    assert_eq!(entry.state, SessionState::Unknown);
    assert_eq!(entry.cleanup, Some(CleanupState::Confirmed));
    assert!(NativeProcessEngine::new(Arc::clone(&registry)).is_quiescent_for_upgrade());
    assert_eq!(registry.stop_all(Duration::ZERO), CleanupState::Confirmed);
}

#[test]
fn shell_handshake_failure_preserves_unknown_receipt_and_releases_only_proven_cleanup() {
    use std::os::unix::fs::PermissionsExt;
    for (script, cleanup) in [
        ("exit 0", CleanupState::Confirmed),
        ("exit 125", CleanupState::Unknown),
        ("kill -TERM $$", CleanupState::Unknown),
    ] {
        let fixture = tempfile::tempdir().unwrap();
        let helper = fixture.path().join("helper");
        let calls = fixture.path().join("helper.calls");
        std::fs::write(
            &helper,
            format!("#!/bin/sh\nprintf x >> \"$0.calls\"\n{script}\n"),
        )
        .unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
        let registry = Arc::new(
            ManagedSessions::new(&helper, Path::new("/bin/sh"), Duration::from_secs(5)).unwrap(),
        );
        let root = receipt_dir();
        let mut receipts = ReceiptStore::open(root.path()).unwrap();
        let mut engine = NativeProcessEngine::new(Arc::clone(&registry));
        let args = json!({"command":"printf ignored"});
        let outcome = engine
            .execute(&mut receipts, "p-handshake", "start_process", &args, || {
                true
            })
            .unwrap();
        assert_eq!(outcome.state, "unknown");
        let id = outcome.session_id.expect("owned launch retained");
        let entry = registry.get(&id).unwrap();
        assert_eq!(entry.state, SessionState::Unknown);
        assert_eq!(entry.cleanup, Some(cleanup));
        assert_eq!(
            engine.is_quiescent_for_upgrade(),
            cleanup == CleanupState::Confirmed
        );
        assert_eq!(registry.stop_all(Duration::ZERO), cleanup);
        assert_eq!(
            receipts
                .get("p-handshake")
                .unwrap()
                .unwrap()
                .session_id
                .as_deref(),
            Some(id.as_str())
        );
        if cleanup == CleanupState::Confirmed {
            drop(engine);
            drop(receipts);
            let mut reopened = ReceiptStore::open(root.path()).unwrap();
            let next_registry = Arc::new(
                ManagedSessions::new(&helper, Path::new("/bin/sh"), Duration::from_secs(5))
                    .unwrap(),
            );
            let mut next = NativeProcessEngine::new(Arc::clone(&next_registry));
            let replay = next
                .execute(&mut reopened, "p-handshake", "start_process", &args, || {
                    true
                })
                .unwrap();
            assert_eq!(replay.state, "unknown");
            assert!(next_registry.list().is_empty());
            assert_eq!(std::fs::read(&calls).unwrap(), b"x");
        }
    }
}

#[test]
fn shell_prelaunch_failure_is_failed_without_owned_session() {
    let fixture = tempfile::tempdir().unwrap();
    let registry = Arc::new(
        ManagedSessions::new(
            &fixture.path().join("absent-supervisor"),
            Path::new("/bin/sh"),
            Duration::from_secs(5),
        )
        .unwrap(),
    );
    let root = receipt_dir();
    let mut receipts = ReceiptStore::open(root.path()).unwrap();
    let mut engine = NativeProcessEngine::new(Arc::clone(&registry));
    let outcome = engine
        .execute(
            &mut receipts,
            "p-prelaunch",
            "start_process",
            &json!({"command":"printf ignored"}),
            || true,
        )
        .unwrap();
    assert_eq!(outcome.state, "failed");
    assert!(outcome.session_id.is_none());
    assert!(registry.list().is_empty());
    assert!(engine.is_quiescent_for_upgrade());
}

#[test]
fn confirmed_unknown_history_does_not_consume_capacity_or_discard_receipts() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = tempfile::tempdir().unwrap();
    let helper = fixture.path().join("helper");
    let calls = fixture.path().join("helper.calls");
    std::fs::write(&helper, "#!/bin/sh\nprintf x >> \"$0.calls\"\nexit 0\n").unwrap();
    std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
    let registry = Arc::new(
        ManagedSessions::new(&helper, Path::new("/bin/sh"), Duration::from_secs(5)).unwrap(),
    );
    let root = receipt_dir();
    let mut receipts = ReceiptStore::open(root.path()).unwrap();
    let mut engine = NativeProcessEngine::new(Arc::clone(&registry));
    let args = json!({"command":"printf ignored"});
    for i in 0..12 {
        let op = format!("p-cleaned-{i}");
        let outcome = engine
            .execute(&mut receipts, &op, "start_process", &args, || true)
            .unwrap();
        assert_eq!(outcome.state, "unknown");
        let session = registry.get(&outcome.session_id.unwrap()).unwrap();
        assert_eq!(session.cleanup, Some(CleanupState::Confirmed));
    }
    assert!(registry.list().len() <= 10);
    assert!(engine.is_quiescent_for_upgrade());
    for i in 0..12 {
        let op = format!("p-cleaned-{i}");
        let outcome = engine
            .execute(&mut receipts, &op, "start_process", &args, || true)
            .unwrap();
        assert_eq!(outcome.state, "unknown");
    }
    assert_eq!(std::fs::read(&calls).unwrap(), b"xxxxxxxxxxxx");
}
