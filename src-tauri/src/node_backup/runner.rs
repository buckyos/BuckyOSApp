//! Runs `node_updater` for one operation: its progress lines come back one by one, `cancel` goes to
//! its standard input, and its `--result` file is the answer. One operation at a time.

use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// How often the end of the process is looked for while it prints nothing.
const POLL: Duration = Duration::from_millis(200);
/// How long, once it ended, what it printed last may take to arrive.
const LAST_WORDS: Duration = Duration::from_millis(500);
/// What of its error output a failure keeps.
const DETAIL_BYTES: usize = 2048;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Op {
    Status,
    PlanExport,
    Export,
    Inspect,
    Import,
    Reset,
    Verify,
}

impl Op {
    pub fn subcommand(self) -> &'static str {
        match self {
            Op::Status => "status",
            Op::PlanExport | Op::Export => "export",
            Op::Inspect => "inspect",
            Op::Import => "import",
            Op::Reset => "reset",
            Op::Verify => "verify",
        }
    }

    /// Stops or changes the local BuckyOS: the tray shows maintenance and quitting asks first.
    pub fn maintains(self) -> bool {
        matches!(self, Op::Export | Op::Import | Op::Reset)
    }

    /// Reads all of the root or writes it; on Linux that is root's (§3.13 of the TODO).
    pub fn needs_root(self) -> bool {
        matches!(self, Op::PlanExport | Op::Export | Op::Import | Op::Reset)
    }
}

/// What an operation came to. `Done` carries node_updater's result JSON as it is.
#[derive(Debug, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Outcome {
    Done { exit_code: Option<i32>, result: Value },
    /// This client runs another operation.
    Busy { op: Op },
    /// No BuckyOS on this computer: its root does not exist.
    NotInstalled { root: String },
    /// The BuckyOS here has no node_updater, or one without these subcommands: a build from before
    /// the first official release, whose data no release reads.
    UpgradeRequired { detail: String },
    /// Linux: this user cannot write the root; the command to run in a terminal instead.
    NeedsSudo { command: String },
    /// node_updater ended without a result: killed, crashed, or it could not write it.
    Vanished { exit_code: Option<i32>, detail: String },
}

#[derive(Default)]
pub struct Slot(Mutex<Option<Running>>);

struct Running {
    op: Op,
    stdin: Option<ChildStdin>,
}

/// The slot is this operation's until the ticket goes.
pub struct Ticket {
    slot: Arc<Slot>,
    op: Op,
}

impl Slot {
    pub fn claim(self: &Arc<Self>, op: Op) -> Result<Ticket, Op> {
        let mut running = self.0.lock().expect("node backup slot poisoned");
        if let Some(other) = running.as_ref() {
            return Err(other.op);
        }
        *running = Some(Running { op, stdin: None });
        Ok(Ticket { slot: self.clone(), op })
    }

    pub fn running(&self) -> Option<Op> {
        self.0.lock().expect("node backup slot poisoned").as_ref().map(|running| running.op)
    }

    /// Asks the running node_updater to stop; false when nothing runs that could be asked.
    pub fn cancel(&self) -> bool {
        let mut running = self.0.lock().expect("node backup slot poisoned");
        let Some(stdin) = running.as_mut().and_then(|running| running.stdin.as_mut()) else {
            return false;
        };
        stdin.write_all(b"cancel\n").and_then(|()| stdin.flush()).is_ok()
    }
}

impl Ticket {
    pub fn op(&self) -> Op {
        self.op
    }

    fn attach(&self, stdin: Option<ChildStdin>) {
        if let Some(running) = self.slot.0.lock().expect("node backup slot poisoned").as_mut() {
            running.stdin = stdin;
        }
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        *self.slot.0.lock().expect("node backup slot poisoned") = None;
    }
}

/// Runs `exe args --result <result>`; `progress` gets every JSON object it prints on a line.
pub fn run(ticket: &Ticket, exe: &Path, args: &[OsString], result: &Path, mut progress: impl FnMut(Value)) -> Outcome {
    let _ = std::fs::remove_file(result);
    let mut command = Command::new(exe);
    command
        .args(args)
        .arg("--result")
        .arg(result)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_console(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return Outcome::Vanished { exit_code: None, detail: format!("starting {} failed: {error}", exe.display()) };
        }
    };
    ticket.attach(child.stdin.take());

    // A program it starts may keep the pipes open after it ends: the readers are not waited for.
    let errors = Arc::new(Mutex::new(Vec::new()));
    let (errors_end, errors_ended) = mpsc::channel::<()>();
    if let Some(mut stderr) = child.stderr.take() {
        let errors = errors.clone();
        std::thread::spawn(move || {
            let mut chunk = [0u8; 1024];
            while let Ok(read) = stderr.read(&mut chunk) {
                if read == 0 {
                    break;
                }
                let mut kept = errors.lock().expect("stderr buffer poisoned");
                kept.extend_from_slice(&chunk[..read]);
                let extra = kept.len().saturating_sub(DETAIL_BYTES * 4);
                kept.drain(..extra);
            }
            drop(errors_end);
        });
    } else {
        drop(errors_end);
    }
    let (lines, received) = mpsc::channel::<Value>();
    if let Some(stdout) = child.stdout.take() {
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                if let Ok(value @ Value::Object(_)) = serde_json::from_str::<Value>(line.trim()) {
                    if lines.send(value).is_err() {
                        break;
                    }
                }
            }
        });
    } else {
        drop(lines);
    }

    let status = loop {
        match received.recv_timeout(POLL) {
            Ok(value) => progress(value),
            Err(RecvTimeoutError::Timeout) => {
                if let Ok(Some(status)) = child.try_wait() {
                    break Some(status);
                }
            }
            Err(RecvTimeoutError::Disconnected) => break child.wait().ok(),
        }
    };
    let deadline = std::time::Instant::now() + LAST_WORDS;
    while let Ok(value) = received.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())) {
        progress(value);
    }
    let _ = errors_ended.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now()));
    ticket.attach(None);
    let stderr = String::from_utf8_lossy(&errors.lock().expect("stderr buffer poisoned")).into_owned();
    finish(result, status.and_then(|status| status.code()), &stderr)
}

/// The result file is the answer; without one, an argument parser's complaint means a node_updater
/// from before the first official release.
pub fn finish(result: &Path, exit_code: Option<i32>, stderr: &str) -> Outcome {
    let written = std::fs::read(result).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    let _ = std::fs::remove_file(result);
    if let Some(value) = written.filter(|value| value.get("status").is_some_and(Value::is_string)) {
        return Outcome::Done { exit_code, result: value };
    }
    let detail = tail(stderr);
    let unknown = stderr.contains("unrecognized subcommand") || stderr.contains("unexpected argument");
    if exit_code == Some(2) && unknown {
        Outcome::UpgradeRequired { detail }
    } else {
        Outcome::Vanished { exit_code, detail }
    }
}

fn tail(text: &str) -> String {
    let text = text.trim();
    let mut start = text.len().saturating_sub(DETAIL_BYTES);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}

/// The same as node_control's: a child gets no console window of its own on Windows.
fn hide_console(command: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    /// A stand-in for node_updater: a shell script in its own directory.
    struct Fake {
        dir: PathBuf,
        exe: PathBuf,
    }

    impl Fake {
        fn new(script: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("buckyos-node-backup-test-{}", ulid::Ulid::new()));
            std::fs::create_dir_all(&dir).unwrap();
            let exe = dir.join("node_updater");
            std::fs::write(&exe, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
            Self { dir, exe }
        }

        fn run(&self, slot: &Arc<Slot>, op: Op, seen: &mut Vec<Value>) -> Outcome {
            let ticket = slot.claim(op).unwrap();
            let args: Vec<OsString> = vec![op.subcommand().into(), "--root".into(), "/opt/buckyos".into()];
            run(&ticket, &self.exe, &args, &self.dir.join("result.json"), |value| seen.push(value))
        }
    }

    impl Drop for Fake {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// The value after `--result` among the script's arguments.
    const RESULT: &str = r#"while [ "$1" != "--result" ]; do shift; done; out="$2""#;

    #[test]
    fn progress_lines_come_through_and_the_result_file_is_the_answer() {
        let fake = Fake::new(&format!(
            r#"{RESULT}
echo '{{"phase":"scan","files_done":0,"files_total":2}}'
echo 'not json'
echo '{{"phase":"copy","area":"data/","files_done":2,"files_total":2}}'
echo '{{"status":"success","phase":"finalize","recovery":"committed","backup":{{"path":"/b"}}}}' > "$out"
exit 0"#
        ));
        let slot = Arc::new(Slot::default());
        let mut seen = Vec::new();
        let outcome = fake.run(&slot, Op::Export, &mut seen);
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[1]["area"], "data/");
        let Outcome::Done { exit_code, result } = outcome else { panic!("{outcome:?}") };
        assert_eq!(exit_code, Some(0));
        assert_eq!(result["backup"]["path"], "/b");
        assert!(!fake.dir.join("result.json").exists());
        assert_eq!(slot.running(), None);
    }

    #[test]
    fn a_failure_is_its_result_too() {
        let fake = Fake::new(&format!(
            r#"{RESULT}
echo '{{"status":"io_failed","recovery":"unchanged","area":"data/home","reason":"permission denied"}}' > "$out"
exit 1"#
        ));
        let outcome = fake.run(&Arc::new(Slot::default()), Op::Import, &mut Vec::new());
        let Outcome::Done { exit_code, result } = outcome else { panic!("{outcome:?}") };
        assert_eq!(exit_code, Some(1));
        assert_eq!(result["status"], "io_failed");
    }

    #[test]
    fn cancel_goes_to_its_standard_input() {
        let fake = Fake::new(&format!(
            r#"{RESULT}
echo '{{"phase":"copy","files_done":1,"files_total":9}}'
read line
if [ "$line" = "cancel" ]; then
  echo '{{"status":"cancelled","recovery":"unchanged"}}' > "$out"
  exit 1
fi
exit 3"#
        ));
        let slot = Arc::new(Slot::default());
        let canceller = slot.clone();
        let mut seen = Vec::new();
        let ticket = slot.claim(Op::Export).unwrap();
        assert!(!slot.cancel(), "nothing to ask before it started");
        let outcome = run(
            &ticket,
            &fake.exe,
            &["export".into()],
            &fake.dir.join("result.json"),
            |value| {
                seen.push(value);
                assert!(canceller.cancel());
            },
        );
        drop(ticket);
        assert_eq!(seen.len(), 1);
        let Outcome::Done { result, .. } = outcome else { panic!("{outcome:?}") };
        assert_eq!(result["status"], "cancelled");
        assert!(!slot.cancel());
    }

    #[test]
    fn a_process_that_vanishes_leaves_no_result() {
        let fake = Fake::new(
            r#"echo '{"phase":"copy","files_done":1,"files_total":9}'
echo 'something went wrong' >&2
kill -9 $$"#,
        );
        let mut seen = Vec::new();
        let outcome = fake.run(&Arc::new(Slot::default()), Op::Import, &mut seen);
        assert_eq!(seen.len(), 1);
        let Outcome::Vanished { exit_code, detail } = outcome else { panic!("{outcome:?}") };
        assert_eq!(exit_code, None);
        assert_eq!(detail, "something went wrong");
    }

    #[test]
    fn a_program_it_started_does_not_hold_the_answer_up() {
        let fake = Fake::new(&format!(
            r#"{RESULT}
sleep 15 &
echo '{{"status":"success"}}' > "$out"
exit 0"#
        ));
        let started = std::time::Instant::now();
        let outcome = fake.run(&Arc::new(Slot::default()), Op::Status, &mut Vec::new());
        assert!(matches!(outcome, Outcome::Done { .. }), "{outcome:?}");
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn a_node_updater_without_these_subcommands_is_a_pre_release_build() {
        let fake = Fake::new(
            r#"echo "error: unrecognized subcommand '$1'" >&2
echo '' >&2
echo 'Usage: node_updater <COMMAND>' >&2
exit 2"#,
        );
        let outcome = fake.run(&Arc::new(Slot::default()), Op::Status, &mut Vec::new());
        let Outcome::UpgradeRequired { detail } = outcome else { panic!("{outcome:?}") };
        assert!(detail.starts_with("error: unrecognized subcommand 'status'"), "{detail}");
    }

    #[test]
    fn one_operation_at_a_time() {
        let slot = Arc::new(Slot::default());
        let ticket = slot.claim(Op::Export).unwrap();
        assert_eq!(slot.claim(Op::Status).err(), Some(Op::Export));
        assert_eq!(slot.running(), Some(Op::Export));
        drop(ticket);
        assert!(slot.claim(Op::Status).is_ok());
    }

    #[test]
    fn outcomes_say_what_they_are() {
        assert_eq!(
            serde_json::to_value(Outcome::Busy { op: Op::PlanExport }).unwrap(),
            serde_json::json!({ "kind": "busy", "op": "plan_export" })
        );
        assert_eq!(
            serde_json::to_value(Outcome::NeedsSudo { command: "sudo x".into() }).unwrap(),
            serde_json::json!({ "kind": "needs_sudo", "command": "sudo x" })
        );
    }
}
