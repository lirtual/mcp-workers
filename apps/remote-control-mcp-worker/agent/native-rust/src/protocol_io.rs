//! Exclusive bounded stdio for an owned protocol process, not a Shell stream.
use std::io::{self, ErrorKind, Read, Write};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender, TrySendError},
    Arc, Mutex,
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
const POLL: Duration = Duration::from_millis(10);
const CHUNK: usize = 16 * 1024;

/// A launch failure either occurred before OS launch or belongs to an
/// existing registry entry whose cleanup must be reconciled there.
#[derive(Debug, thiserror::Error)]
#[error("{source}")]
pub struct LaunchError {
    pub source: io::Error,
    pub session_id: Option<String>,
}
impl From<io::Error> for LaunchError {
    fn from(source: io::Error) -> Self {
        Self {
            source,
            session_id: None,
        }
    }
}
impl LaunchError {
    pub(crate) fn owned(source: io::Error, id: &str) -> Self {
        Self {
            source,
            session_id: Some(id.to_owned()),
        }
    }
}

#[derive(Clone)]
pub struct ProtocolDeadline {
    stop: Arc<AtomicBool>,
    process_stop: Arc<AtomicBool>,
    deadline: Arc<Mutex<Instant>>,
}
impl ProtocolDeadline {
    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Acquire) || self.process_stop.load(Ordering::Acquire)
    }

    // A poisoned fixed-Ubuntu protocol must never dispatch again, but keep
    // the owned pipes open for the verified CDP close. Explicit process stop
    // and physical supervisor cleanup still interrupt the pipes immediately.
    fn hold_pipe_for_browser_close(&self) {
        if !Arc::ptr_eq(&self.stop, &self.process_stop) {
            while !self.process_stop.load(Ordering::Acquire) {
                thread::sleep(POLL);
            }
        }
    }

    /// Set once before each serialized exchange, never to resume a stopped pipe.
    pub fn set(&self, deadline: Instant) -> io::Result<()> {
        if self.stopped() {
            return Err(io::Error::new(ErrorKind::BrokenPipe, "protocol stopped"));
        }
        *self.deadline.lock().unwrap_or_else(|e| e.into_inner()) = deadline;
        Ok(())
    }
    fn check(&self) -> io::Result<Duration> {
        if self.stopped() {
            return Err(io::Error::new(ErrorKind::BrokenPipe, "protocol stopped"));
        }
        let remaining = self
            .deadline
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            self.stop.store(true, Ordering::Release);
            return Err(io::Error::new(ErrorKind::TimedOut, "protocol deadline"));
        }
        Ok(remaining.min(POLL))
    }
    fn receive<T>(&self, rx: &Receiver<T>) -> io::Result<T> {
        loop {
            match rx.recv_timeout(self.check()?) {
                Ok(value) => {
                    self.check()?;
                    return Ok(value);
                }
                Err(RecvTimeoutError::Timeout) => (),
                Err(RecvTimeoutError::Disconnected) => {
                    self.stop.store(true, Ordering::Release);
                    return Err(io::Error::new(
                        ErrorKind::BrokenPipe,
                        "protocol pipe closed",
                    ));
                }
            }
        }
    }
}
pub struct ProtocolReader {
    control: ProtocolDeadline,
    rx: Receiver<io::Result<Vec<u8>>>,
    buffer: std::io::Cursor<Vec<u8>>,
}
impl Read for ProtocolReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.control.check()?;
        if buf.is_empty() {
            return Ok(0);
        }
        let count = self.buffer.read(buf)?;
        if count != 0 {
            return Ok(count);
        }
        match self.control.receive(&self.rx)? {
            Ok(bytes) if !bytes.is_empty() => self.buffer = std::io::Cursor::new(bytes),
            Ok(_) => {
                self.control.stop.store(true, Ordering::Release);
                return Ok(0);
            }
            Err(error) => {
                self.control.stop.store(true, Ordering::Release);
                return Err(error);
            }
        }
        self.buffer.read(buf)
    }
}
impl Drop for ProtocolReader {
    fn drop(&mut self) {
        self.control.stop.store(true, Ordering::Release);
    }
}
pub struct ProtocolWriter {
    control: ProtocolDeadline,
    tx: SyncSender<Vec<u8>>,
    rx: Receiver<io::Result<()>>,
}
impl Write for ProtocolWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.control.check()?;
        if buf.is_empty() {
            return Ok(0);
        }
        let n = buf.len().min(CHUNK);
        let mut bytes = buf[..n].to_vec();
        loop {
            self.control.check()?;
            match self.tx.try_send(bytes) {
                Ok(()) => break,
                Err(TrySendError::Full(value)) => {
                    bytes = value;
                    thread::sleep(POLL);
                }
                Err(TrySendError::Disconnected(_)) => {
                    self.control.stop.store(true, Ordering::Release);
                    return Err(io::Error::new(
                        ErrorKind::BrokenPipe,
                        "protocol writer closed",
                    ));
                }
            }
        }
        if let Err(error) = self.control.receive(&self.rx)? {
            self.control.stop.store(true, Ordering::Release);
            // Write::write_all retries Interrupted. Never do so after a
            // potentially partial write of a protocol request.
            let kind = if error.kind() == ErrorKind::Interrupted {
                ErrorKind::Other
            } else {
                error.kind()
            };
            return Err(io::Error::new(kind, error));
        }
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.control.check().map(|_| ())
    }
}
impl Drop for ProtocolWriter {
    fn drop(&mut self) {
        self.control.stop.store(true, Ordering::Release);
    }
}
#[derive(Clone)]
pub(crate) struct ProtocolDiagnostics(Arc<Mutex<Vec<u8>>>);
impl ProtocolDiagnostics {
    pub(crate) fn excerpt(&self) -> Vec<u8> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}
pub struct ProtocolIo {
    pub reader: ProtocolReader,
    pub writer: ProtocolWriter,
    pub deadline: ProtocolDeadline,
    diagnostics: ProtocolDiagnostics,
}
impl ProtocolIo {
    /// Bounded, local-only raw stderr. Callers must not publish it as a safe receipt.
    pub fn stderr_excerpt(&self) -> Vec<u8> {
        self.diagnostics.excerpt()
    }
    pub(crate) fn diagnostics(&self) -> ProtocolDiagnostics {
        self.diagnostics.clone()
    }
}
pub(crate) struct ProtocolWorkers {
    stop: Arc<AtomicBool>,
    process_stop: Arc<AtomicBool>,
    workers: Vec<JoinHandle<()>>,
}

#[cfg(unix)]
pub(crate) fn nonblocking<T: std::os::fd::AsRawFd>(pipe: &T) -> io::Result<()> {
    let fd = pipe.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn send<T>(tx: &SyncSender<T>, mut value: T, control: &ProtocolDeadline) {
    while !control.stopped() {
        match tx.try_send(value) {
            Ok(()) | Err(TrySendError::Disconnected(_)) => break,
            Err(TrySendError::Full(v)) => {
                value = v;
                thread::sleep(POLL);
            }
        }
    }
}
fn read_chunk(
    reader: &mut impl Read,
    bytes: &mut [u8],
    control: &ProtocolDeadline,
) -> io::Result<usize> {
    loop {
        if control.stopped() {
            return Err(io::Error::new(ErrorKind::Interrupted, "protocol stopped"));
        }
        match reader.read(bytes) {
            Err(e) if e.kind() == ErrorKind::Interrupted => (),
            Err(e) if e.kind() == ErrorKind::WouldBlock => thread::sleep(POLL),
            other => return other,
        }
    }
}
fn write_chunk(
    writer: &mut impl Write,
    mut bytes: &[u8],
    control: &ProtocolDeadline,
) -> io::Result<()> {
    while !bytes.is_empty() {
        if control.stopped() {
            return Err(io::Error::new(ErrorKind::Interrupted, "protocol stopped"));
        }
        match writer.write(bytes) {
            Ok(0) => {
                return Err(io::Error::new(
                    ErrorKind::WriteZero,
                    "protocol write failed",
                ))
            }
            Ok(n) => bytes = &bytes[n..],
            Err(e) if e.kind() == ErrorKind::Interrupted => (),
            Err(e) if e.kind() == ErrorKind::WouldBlock => thread::sleep(POLL),
            Err(e) => return Err(e),
        }
    }
    // The parent writes directly to an unbuffered OS pipe.
    Ok(())
}
impl ProtocolWorkers {
    pub(crate) fn new(process_stop: Arc<AtomicBool>, browser_close_first: bool) -> Self {
        let stop = if browser_close_first {
            Arc::new(AtomicBool::new(false))
        } else {
            Arc::clone(&process_stop)
        };
        Self {
            stop,
            process_stop,
            workers: Vec::new(),
        }
    }

    // The caller retains partially attached workers on error, allowing
    // independent cleanup confirmation before releasing process ownership.
    pub(crate) fn attach(
        &mut self,
        mut stdin: impl Write + Send + 'static,
        mut stdout: impl Read + Send + 'static,
        mut stderr: impl Read + Send + 'static,
        deadline: Instant,
    ) -> io::Result<ProtocolIo> {
        let control = ProtocolDeadline {
            stop: Arc::clone(&self.stop),
            process_stop: Arc::clone(&self.process_stop),
            deadline: Arc::new(Mutex::new(deadline)),
        };
        let (out_tx, out_rx) = sync_channel(4);
        let (in_tx, in_rx) = sync_channel::<Vec<u8>>(1);
        let (ack_tx, ack_rx) = sync_channel(1);
        let worker_control = control.clone();
        self.workers.push(
            thread::Builder::new()
                .name("rca-protocol-stdout".into())
                .spawn(move || {
                    let mut buf = vec![0; CHUNK];
                    while !worker_control.stopped() {
                        match read_chunk(&mut stdout, &mut buf, &worker_control) {
                            Ok(0) => {
                                send(&out_tx, Ok(Vec::new()), &worker_control);
                                break;
                            }
                            Ok(n) => send(&out_tx, Ok(buf[..n].to_vec()), &worker_control),
                            Err(e) => {
                                send(&out_tx, Err(e), &worker_control);
                                break;
                            }
                        }
                    }
                    worker_control.hold_pipe_for_browser_close();
                    drop(stdout);
                })?,
        );
        let worker_control = control.clone();
        self.workers.push(
            thread::Builder::new()
                .name("rca-protocol-stdin".into())
                .spawn(move || {
                    while !worker_control.stopped() {
                        match in_rx.recv_timeout(POLL) {
                            Ok(bytes) => {
                                let result = write_chunk(&mut stdin, &bytes, &worker_control);
                                let failed = result.is_err();
                                send(&ack_tx, result, &worker_control);
                                if failed {
                                    break;
                                }
                            }
                            Err(RecvTimeoutError::Timeout) => (),
                            Err(RecvTimeoutError::Disconnected) => break,
                        }
                    }
                    worker_control.hold_pipe_for_browser_close();
                    drop(stdin);
                })?,
        );
        let worker_control = control.clone();
        let diagnostics = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&diagnostics);
        self.workers.push(
            thread::Builder::new()
                .name("rca-protocol-stderr".into())
                .spawn(move || {
                    // Keep a bounded launch diagnostic excerpt and keep draining.
                    // Never mix diagnostics into JSON-RPC stdout or public Shell pages.
                    let mut buf = [0; CHUNK];
                    while let Ok(n) = read_chunk(&mut stderr, &mut buf, &worker_control) {
                        if n == 0 {
                            break;
                        }
                        let mut bytes = captured.lock().unwrap_or_else(|e| e.into_inner());
                        let take = CHUNK.saturating_sub(bytes.len()).min(n);
                        bytes.extend_from_slice(&buf[..take]);
                    }
                    worker_control.hold_pipe_for_browser_close();
                    drop(stderr);
                })?,
        );
        Ok(ProtocolIo {
            reader: ProtocolReader {
                control: control.clone(),
                rx: out_rx,
                buffer: std::io::Cursor::new(Vec::new()),
            },
            writer: ProtocolWriter {
                control: control.clone(),
                tx: in_tx,
                rx: ack_rx,
            },
            deadline: control,
            diagnostics: ProtocolDiagnostics(diagnostics),
        })
    }
    pub(crate) fn finish(&mut self) -> bool {
        self.stop.store(true, Ordering::Release);
        self.process_stop.store(true, Ordering::Release);
        let deadline = Instant::now() + Duration::from_millis(900);
        while self.workers.iter().any(|w| !w.is_finished()) && Instant::now() < deadline {
            #[cfg(windows)]
            {
                use std::os::windows::io::AsRawHandle;
                for w in &self.workers {
                    if !w.is_finished() {
                        unsafe {
                            windows_sys::Win32::System::IO::CancelSynchronousIo(w.as_raw_handle())
                        };
                    }
                }
            }
            thread::sleep(POLL);
        }
        let mut confirmed = true;
        for w in self.workers.drain(..) {
            if w.is_finished() {
                confirmed &= w.join().is_ok();
            } else {
                confirmed = false;
            }
        }
        confirmed
    }
}
impl Drop for ProtocolWorkers {
    fn drop(&mut self) {
        if !self.workers.is_empty() {
            self.finish();
        }
    }
}
