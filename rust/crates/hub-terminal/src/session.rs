//! One shell in a pseudo terminal, with a thread each for reading, writing and waiting for its end.

use std::io::{Read, Write};
use std::process::Command;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::thread;
use std::time::{Duration, Instant};

use egui::Context;
use portable_pty::{ChildKiller, MasterPty, PtySize, native_pty_system};

use crate::env::ShellCommand;

const CHUNK_BYTES: usize = 8 * 1024;
/// A program that writes faster than the window draws waits after this many chunks (256 KiB).
const WAITING_CHUNKS: usize = 32;
/// Input is dropped after this many writes that a program does not read.
const WAITING_WRITES: usize = 256;
/// The last output can arrive after the end of the shell.
const LAST_OUTPUT: Duration = Duration::from_millis(100);
/// How long a shell has to end by itself when its terminal is closed, on systems where it can ignore that.
const HANG_UP_TIME: Duration = Duration::from_secs(2);

pub struct Session {
    output: Receiver<Vec<u8>>,
    input: SyncSender<Vec<u8>>,
    exits: Receiver<String>,
    exit: Option<(String, Instant)>,
    pid: Option<u32>,
    /// None only in tests. Closing the terminal ends the programs that are attached to it.
    terminal: Option<(
        Box<dyn MasterPty + Send>,
        Box<dyn ChildKiller + Send + Sync>,
    )>,
}

/// The other end of a session in tests.
#[cfg(test)]
pub struct FakeShell {
    pub typed: Receiver<Vec<u8>>,
    pub printed: SyncSender<Vec<u8>>,
    pub exited: mpsc::Sender<String>,
}

fn pty_size((rows, cols): (u16, u16)) -> PtySize {
    PtySize {
        rows,
        cols,
        ..PtySize::default()
    }
}

impl Session {
    pub fn start(shell: &ShellCommand, size: (u16, u16), ctx: &Context) -> Result<Self, String> {
        // The library panics on a Windows without pseudo terminals.
        std::panic::catch_unwind(|| native_pty_system().openpty(pty_size(size)))
            .map_err(|_| "This Windows version has no pseudo terminals.".to_owned())
            .and_then(|opened| {
                let pair = opened.map_err(|error| error.to_string())?;
                let reader = pair.master.try_clone_reader();
                let reader = reader.map_err(|error| error.to_string())?;
                let writer = pair.master.take_writer();
                let writer = writer.map_err(|error| error.to_string())?;
                let mut child = pair
                    .slave
                    .spawn_command(shell.to_builder())
                    .map_err(|error| error.to_string())?;
                let (exited, exits) = mpsc::channel();
                let terminal = Some((pair.master, child.clone_killer()));
                let pid = child.process_id();
                let repaint = ctx.clone();
                thread::spawn(move || {
                    let message = match child.wait() {
                        Ok(status) => format!("The shell ended with code {}.", status.exit_code()),
                        Err(error) => format!("The shell ended: {error}."),
                    };
                    // Nobody listens any more when the terminal was closed.
                    let _ = exited.send(message);
                    repaint.request_repaint();
                });
                Ok(Self {
                    output: read_in_background(reader, ctx.clone()),
                    input: write_in_background(writer),
                    exits,
                    exit: None,
                    pid,
                    terminal,
                })
            })
            .map_err(|error| format!("Could not open a terminal: {error}"))
    }

    pub fn resize(&self, size: (u16, u16)) {
        if let Some((master, _)) = &self.terminal {
            // The program keeps drawing for the old size when this fails.
            let _ = master.resize(pty_size(size));
        }
    }

    /// Never waits for the program: what it does not read in time is dropped.
    pub fn write(&self, bytes: Vec<u8>) {
        if !bytes.is_empty() {
            let _ = self.input.try_send(bytes);
        }
    }

    pub fn read(&self) -> Option<Vec<u8>> {
        self.output.try_recv().ok()
    }

    /// How the shell ended, once its last output had time to arrive.
    pub fn ended(&mut self, ctx: &Context) -> Option<String> {
        if self.exit.is_none() {
            self.exit = Some((self.exits.try_recv().ok()?, Instant::now()));
        }
        let (message, at) = self.exit.as_ref()?;
        if at.elapsed() < LAST_OUTPUT {
            ctx.request_repaint_after(LAST_OUTPUT);
            return None;
        }
        Some(message.clone())
    }

    /// A session without a program: what is typed, what the program writes, and how it ends.
    #[cfg(test)]
    pub fn fake() -> (Self, FakeShell) {
        let (input, typed) = mpsc::sync_channel(WAITING_WRITES);
        let (printed, output) = mpsc::sync_channel(WAITING_CHUNKS);
        let (exited, exits) = mpsc::channel();
        let session = Self {
            output,
            input,
            exits,
            exit: None,
            pid: None,
            terminal: None,
        };
        let shell = FakeShell {
            typed,
            printed,
            exited,
        };
        (session, shell)
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if let Some((terminal, mut killer)) = self.terminal.take() {
            // The number of a shell that ended may belong to another program by now.
            if self.exit.is_none() && self.exits.try_recv().is_err() {
                // On Windows this also reports a success as an error.
                let _ = killer.kill();
            }
            // Before Windows 11 24H2, closing a terminal waits until its last output is read.
            let output = std::mem::replace(&mut self.output, mpsc::channel().1);
            thread::spawn(move || output.into_iter().for_each(drop));
            let exits = std::mem::replace(&mut self.exits, mpsc::channel().1);
            let pid = self.pid;
            thread::spawn(move || {
                drop(terminal);
                // Outside Windows a shell can ignore that. Its number stays its own until its end was noticed.
                if cfg!(unix)
                    && let Some(pid) = pid
                    && exits.recv_timeout(HANG_UP_TIME) == Err(RecvTimeoutError::Timeout)
                {
                    let _ = Command::new("/bin/sh")
                        .args(["-c", "kill -KILL \"$1\"", "sh", &pid.to_string()])
                        .status();
                }
            });
        }
    }
}

fn read_in_background(mut reader: Box<dyn Read + Send>, ctx: Context) -> Receiver<Vec<u8>> {
    let (sender, receiver) = mpsc::sync_channel(WAITING_CHUNKS);
    thread::spawn(move || {
        let mut buffer = vec![0; CHUNK_BYTES];
        while let Ok(count @ 1..) = reader.read(&mut buffer) {
            if sender.send(buffer[..count].to_vec()).is_err() {
                break;
            }
            ctx.request_repaint();
        }
    });
    receiver
}

/// On its own thread, because a write waits while the program does not read.
fn write_in_background(mut writer: Box<dyn Write + Send>) -> SyncSender<Vec<u8>> {
    let (sender, receiver) = mpsc::sync_channel::<Vec<u8>>(WAITING_WRITES);
    thread::spawn(move || {
        for bytes in receiver {
            if writer
                .write_all(&bytes)
                .and_then(|()| writer.flush())
                .is_err()
            {
                break;
            }
        }
    });
    sender
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn wait_until(mut condition: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(20);
        while !condition() {
            if Instant::now() >= deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(5));
        }
        true
    }

    #[test]
    fn a_flood_of_output_waits_for_the_window() {
        struct Flood(Arc<AtomicUsize>);
        impl Read for Flood {
            fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
                self.0.fetch_add(1, Ordering::SeqCst);
                buffer.fill(b'x');
                Ok(buffer.len())
            }
        }
        let reads = Arc::new(AtomicUsize::new(0));
        let output = read_in_background(Box::new(Flood(reads.clone())), Context::default());
        // One chunk more than fits: the reader holds it while it waits.
        assert!(wait_until(
            || reads.load(Ordering::SeqCst) == WAITING_CHUNKS + 1
        ));
        thread::sleep(Duration::from_millis(50));
        assert_eq!(reads.load(Ordering::SeqCst), WAITING_CHUNKS + 1);
        assert_eq!(
            output.recv().map(|chunk| chunk.len()),
            Ok(CHUNK_BYTES),
            "reading goes on afterwards"
        );
        assert!(wait_until(
            || reads.load(Ordering::SeqCst) == WAITING_CHUNKS + 2
        ));
    }

    #[test]
    fn a_program_that_reads_nothing_never_blocks_the_window() {
        struct Stuck;
        impl Write for Stuck {
            fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
                thread::sleep(Duration::from_secs(3600));
                Ok(0)
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let (mut session, _shell) = Session::fake();
        session.input = write_in_background(Box::new(Stuck));
        let started = Instant::now();
        for _ in 0..WAITING_WRITES * 4 {
            session.write(vec![b'x'; 1000]);
        }
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn a_shell_that_ignores_the_end_of_its_terminal_is_stopped() {
        if !cfg!(unix) {
            return;
        }
        let mut shell = crate::env::default_shell(std::env::temp_dir());
        shell.program = "/bin/sh".into();
        let script = "trap '' HUP; echo ready; while :; do sleep 1; done";
        shell.args = vec!["-c".into(), script.into()];
        let session = Session::start(&shell, (24, 80), &Context::default()).expect("it starts");
        let pid = session.pid.expect("a process number").to_string();
        assert!(wait_until(|| session.read().is_some()), "it is ready");
        drop(session);
        let is_gone = || {
            let check = Command::new("/bin/sh")
                .args(["-c", "kill -0 \"$1\" 2>/dev/null", "sh", &pid])
                .status();
            !check.expect("sh runs").success()
        };
        assert!(wait_until(is_gone));
    }

    #[test]
    fn a_real_shell_answers_and_ends_with_its_session() {
        // Not PowerShell: it would add the line to the user's real command history.
        let mut shell = crate::env::default_shell(std::env::temp_dir());
        let (line, flood) = if cfg!(windows) {
            shell.program = std::path::Path::new(&shell.program)
                .ancestors()
                .find(|folder| folder.ends_with("System32"))
                .expect("a folder of Windows")
                .join("cmd.exe")
                .into();
            shell.args.clear();
            ("set /a 123456+1\r", "for /l %i in (1,0,2) do @echo flood\r")
        } else {
            shell.program = "/bin/sh".into();
            ("echo $((123456+1))\r", "while :; do echo flood; done\r")
        };
        let ctx = Context::default();
        let mut session = Session::start(&shell, (24, 80), &ctx).expect("a shell should start");
        let mut screen = vt100::Parser::new(
            24.try_into().expect("not zero"),
            80.try_into().expect("not zero"),
            0,
        );
        // The sum shows that the shell ran the line and that this is not only its echo.
        session.write(line.into());
        let answered = wait_until(|| {
            while let Some(chunk) = session.read() {
                if chunk.windows(4).any(|part| part == b"\x1b[6n") {
                    session.write(b"\x1b[1;1R".to_vec());
                }
                screen.process(&chunk);
            }
            screen.screen().contents().contains("123457")
        });
        assert!(answered, "screen: {}", screen.screen().contents());

        // Closed while a program floods it and the window has stopped reading.
        session.write(flood.into());
        assert!(wait_until(|| session.read().is_some()), "the flood started");
        thread::sleep(Duration::from_millis(300));
        let exits = std::mem::replace(&mut session.exits, mpsc::channel().1);
        let started = Instant::now();
        drop(session);
        assert!(started.elapsed() < Duration::from_secs(1));
        assert!(exits.recv_timeout(Duration::from_secs(20)).is_ok());
    }

    #[test]
    fn dropping_several_sessions_does_not_add_up_their_times() {
        let mut shell = crate::env::default_shell(std::env::temp_dir());
        let flood = if cfg!(windows) {
            shell.program = std::path::Path::new(&shell.program)
                .ancestors()
                .find(|folder| folder.ends_with("System32"))
                .expect("a folder of Windows")
                .join("cmd.exe")
                .into();
            shell.args.clear();
            "for /l %i in (1,0,2) do @echo flood\r"
        } else {
            shell.program = "/bin/sh".into();
            "while :; do echo flood; done\r"
        };
        let ctx = Context::default();
        let mut sessions = Vec::new();
        let mut exits = Vec::new();
        for _ in 0..3 {
            let mut session = Session::start(&shell, (24, 80), &ctx).expect("a shell should start");
            session.write(flood.into());
            assert!(wait_until(|| session.read().is_some()), "the flood started");
            exits.push(std::mem::replace(&mut session.exits, mpsc::channel().1));
            sessions.push(session);
        }
        let started = Instant::now();
        drop(sessions);
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "closing waited for the shells one after another"
        );
        for exit in exits {
            assert!(exit.recv_timeout(Duration::from_secs(20)).is_ok());
        }
    }
}
