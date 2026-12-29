//! Backup, restore and reset of the BuckyOS on this computer (desktop only). node_updater does the
//! work; this module finds it, runs it one operation at a time, passes its progress on as
//! `buckyos://node-backup-progress`, and signs the owner's consent to a restore. The command line
//! is the contract of notepads/buckyos-app-backup-restore-todo.md (§3.4) in the buckyos repository.

mod proof;
mod runner;

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use buckyos_node_control as node_control;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_store::StoreExt;

use crate::error::{CommandErrors, CommandResult};

pub use runner::{Op, Outcome};

pub const PROGRESS_EVENT: &str = "buckyos://node-backup-progress";
const STORE_FILE: &str = "node_backup.json";

#[derive(Default)]
pub struct NodeBackup {
    slot: Arc<runner::Slot>,
}

/// An operation that stops or changes the local BuckyOS is running: quitting asks first.
pub fn maintaining<R: tauri::Runtime>(app: &AppHandle<R>) -> bool {
    app.try_state::<NodeBackup>()
        .and_then(|state| state.slot.running())
        .is_some_and(Op::maintains)
}

/// The last backup of this computer an account made with this client.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct LastBackup {
    /// The folder the user chose.
    pub dest: String,
    /// The backup folder made in it.
    pub path: String,
    /// Seconds since the epoch.
    pub at: u64,
}

#[derive(Debug, Serialize)]
pub struct StatusOutcome {
    #[serde(flatten)]
    pub outcome: Outcome,
    pub last_backup: Option<LastBackup>,
}

#[derive(Clone, Debug, Serialize)]
struct Progress<'a> {
    op: Op,
    progress: &'a Value,
}

fn executable(root: &Path) -> PathBuf {
    let dir = root.join("bin").join("node-updater");
    if cfg!(target_os = "windows") {
        dir.join("node_updater.exe")
    } else {
        dir.join("node_updater")
    }
}

fn os(value: impl AsRef<std::ffi::OsStr>) -> OsString {
    value.as_ref().to_os_string()
}

pub fn status_args(root: &Path) -> Vec<OsString> {
    vec![os("status"), os("--root"), os(root)]
}

pub fn export_args(root: &Path, dest: &str, dry_run: bool, leave_stopped: bool, exported_by: Option<&str>) -> Vec<OsString> {
    let mut args = vec![os("export"), os("--root"), os(root), os("--dest"), os(dest)];
    if dry_run {
        args.push(os("--dry-run"));
        return args;
    }
    args.push(os("--stop"));
    if leave_stopped {
        args.push(os("--leave-stopped"));
    }
    if let Some(did) = exported_by {
        args.extend([os("--exported-by"), os(did)]);
    }
    args
}

pub fn inspect_args(root: &Path, backup: &str, deep: bool) -> Vec<OsString> {
    let mut args = vec![os("inspect"), os("--backup"), os(backup), os("--root"), os(root)];
    if deep {
        args.push(os("--deep"));
    }
    args
}

pub fn import_args(root: &Path, backup: &str, proof: &Path, device_doc: Option<&Path>) -> Vec<OsString> {
    let mut args = vec![
        os("import"),
        os("--root"),
        os(root),
        os("--backup"),
        os(backup),
        os("--owner-proof"),
        os(proof),
    ];
    if let Some(doc) = device_doc {
        args.extend([os("--device-doc"), os(doc)]);
    }
    args.extend([os("--stop"), os("--start-after"), os("--mode"), os("silent")]);
    args
}

pub fn reset_args(root: &Path, identity_backup: Option<&str>) -> Vec<OsString> {
    let mut args = vec![os("reset"), os("--root"), os(root)];
    if let Some(dir) = identity_backup {
        args.extend([os("--identity-backup"), os(dir)]);
    }
    args.extend([os("--stop"), os("--mode"), os("silent"), os("--yes")]);
    args
}

pub fn verify_args(root: &Path, backup: &str, via: Via) -> Vec<OsString> {
    let via = match via {
        Via::Local => "local",
        Via::Public => "public",
    };
    vec![os("verify"), os("--backup"), os(backup), os("--via"), os(via), os("--root"), os(root)]
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Via {
    Local,
    Public,
}

/// What to type in a terminal (§3.13): the same command under sudo.
pub fn sudo_command(exe: &Path, args: &[OsString], op: Op) -> String {
    let result = format!("/tmp/node_updater-{}.json", op.subcommand());
    std::iter::once("sudo".to_string())
        .chain(std::iter::once(quote(&exe.to_string_lossy())))
        .chain(args.iter().map(|arg| quote(&arg.to_string_lossy())))
        .chain(["--result".to_string(), result])
        .collect::<Vec<_>>()
        .join(" ")
}

fn quote(word: &str) -> String {
    let plain = !word.is_empty()
        && word.chars().all(|c| c.is_ascii_alphanumeric() || "-_./:=@+,%".contains(c));
    if plain {
        word.to_string()
    } else {
        format!("'{}'", word.replace('\'', r"'\''"))
    }
}

/// Linux: a root this user cannot write is root's; node_updater runs there under sudo.
#[cfg(target_os = "linux")]
fn writable(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: a valid C string; access() only reads it.
    unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
}

#[cfg(not(target_os = "linux"))]
fn writable(_path: &Path) -> bool {
    true
}

/// Where node_updater is, or why it cannot run here.
fn locate(root: &Path, op: Op, args: &[OsString]) -> Result<PathBuf, Outcome> {
    if !root.is_dir() {
        return Err(Outcome::NotInstalled { root: root.to_string_lossy().into_owned() });
    }
    let exe = executable(root);
    if !exe.is_file() {
        return Err(Outcome::UpgradeRequired { detail: format!("{} not found", exe.display()) });
    }
    if op.needs_root() && !writable(root) {
        return Err(Outcome::NeedsSudo { command: sudo_command(&exe, args, op) });
    }
    Ok(exe)
}

/// Runs one operation to its end. The arguments are made from the root once it is known.
async fn execute(app: &AppHandle, op: Op, args: impl FnOnce(&Path) -> Vec<OsString>) -> CommandResult<Outcome> {
    let root = node_control::resolve_buckyos_root();
    let args = args(&root);
    let exe = match locate(&root, op, &args) {
        Ok(exe) => exe,
        Err(outcome) => return Ok(outcome),
    };
    let slot = app.state::<NodeBackup>().slot.clone();
    let ticket = match slot.claim(op) {
        Ok(ticket) => ticket,
        Err(other) => return Ok(Outcome::Busy { op: other }),
    };
    if op.maintains() {
        crate::tray::set_maintenance(app, true);
    }
    let result = std::env::temp_dir().join(format!("buckyos-node-updater-{}.json", ulid::Ulid::new()));
    let emitter = app.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        runner::run(&ticket, &exe, &args, &result, |progress| {
            let _ = emitter.emit_to("main", PROGRESS_EVENT, Progress { op: ticket.op(), progress: &progress });
        })
    })
    .await
    .map_err(|error| CommandErrors::internal(format!("node_updater task failed: {error}")));
    if op.maintains() {
        crate::tray::set_maintenance(app, false);
    }
    outcome
}

fn succeeded(outcome: &Outcome) -> Option<&Value> {
    match outcome {
        Outcome::Done { result, .. } if result.get("status").and_then(Value::as_str) == Some("success") => Some(result),
        _ => None,
    }
}

fn remember(app: &AppHandle, account: &str, last: &LastBackup) {
    let Ok(store) = app.store(STORE_FILE) else { return };
    store.set(account, json!(last));
    if let Err(error) = store.save() {
        log::warn!("[node_backup] remembering the backup failed: {error}");
    }
}

fn last_backup(app: &AppHandle) -> Option<LastBackup> {
    let account = crate::did::active_account(app)?;
    let store = app.store(STORE_FILE).ok()?;
    serde_json::from_value(store.get(&account)?).ok()
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_secs()).unwrap_or(0)
}

/// The local node (who owns it, whether something was left unfinished) and the last backup the
/// active account made of it.
#[tauri::command]
pub async fn node_backup_status(app: AppHandle) -> CommandResult<StatusOutcome> {
    let outcome = execute(&app, Op::Status, status_args).await?;
    Ok(StatusOutcome { outcome, last_backup: last_backup(&app) })
}

/// `export --dry-run`: size, room and names, while BuckyOS still runs.
#[tauri::command]
pub async fn node_backup_plan_export(app: AppHandle, dest: String) -> CommandResult<Outcome> {
    execute(&app, Op::PlanExport, |root| export_args(root, &dest, true, false, None)).await
}

#[tauri::command]
pub async fn node_backup_export(app: AppHandle, dest: String, leave_stopped: bool) -> CommandResult<Outcome> {
    let account = crate::did::active_account(&app).filter(|account| account.starts_with("did:"));
    let outcome = execute(&app, Op::Export, |root| export_args(root, &dest, false, leave_stopped, account.as_deref())).await?;
    if let (Some(account), Some(result)) = (account.as_deref(), succeeded(&outcome)) {
        if let Some(path) = result.pointer("/backup/path").and_then(Value::as_str) {
            remember(&app, account, &LastBackup { dest: dest.clone(), path: path.to_string(), at: now() });
        }
    }
    Ok(outcome)
}

#[tauri::command]
pub async fn node_backup_inspect(app: AppHandle, backup: String, deep: bool) -> CommandResult<Outcome> {
    execute(&app, Op::Inspect, |root| inspect_args(root, &backup, deep)).await
}

/// What the owner proof of a restore names: the backup `inspect` read.
#[derive(Debug, Deserialize)]
pub struct ImportRequest {
    pub backup: String,
    pub backup_id: String,
    pub zone_did: String,
    pub owner_did: String,
    /// `inspect`'s `device_doc`: the device document to sign again for this node's edition.
    #[serde(default)]
    pub device_doc: Option<serde_json::Value>,
}

/// Signs the owner proof with the active identity, then restores. Under sudo (Linux) the proof is
/// kept for the command the user runs; it is valid for ten minutes.
#[tauri::command]
pub async fn node_backup_import(app: AppHandle, request: ImportRequest, password: String) -> CommandResult<Outcome> {
    if crate::did::active_account(&app).as_deref() != Some(request.owner_did.as_str()) {
        return Err(CommandErrors::Unsupported("owner_mismatch".into()));
    }
    let device_doc = request.device_doc.as_ref().filter(|doc| doc.is_object());
    let (proof, document) = proof::write_with_device_doc(
        &app,
        password,
        &request.backup_id,
        &request.zone_did,
        &request.owner_did,
        device_doc,
    )?;
    let outcome = execute(&app, Op::Import, |root| {
        import_args(root, &request.backup, proof.path(), document.as_ref().map(|d| d.path()))
    })
    .await?;
    if matches!(outcome, Outcome::NeedsSudo { .. }) {
        proof.keep();
        if let Some(document) = document {
            document.keep();
        }
    }
    Ok(outcome)
}

/// Back to a node that was never activated; the identity files go to `identity_backup` first.
#[tauri::command]
pub async fn node_backup_reset(app: AppHandle, identity_backup: Option<String>) -> CommandResult<Outcome> {
    execute(&app, Op::Reset, |root| reset_args(root, identity_backup.as_deref())).await
}

/// The addresses the Zone had published, after a restore: `local` (this computer) or `public`.
#[tauri::command]
pub async fn node_backup_verify(app: AppHandle, backup: String, via: Via) -> CommandResult<Outcome> {
    execute(&app, Op::Verify, |root| verify_args(root, &backup, via)).await
}

/// Asks the running operation to stop; node_updater decides whether it still can.
#[tauri::command]
pub fn node_backup_cancel(app: AppHandle) -> bool {
    app.state::<NodeBackup>().slot.cancel()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(args: Vec<OsString>) -> Vec<String> {
        args.into_iter().map(|arg| arg.to_string_lossy().into_owned()).collect()
    }

    #[test]
    fn the_command_lines_follow_the_contract() {
        let root = Path::new("/opt/buckyos");
        assert_eq!(strings(status_args(root)), ["status", "--root", "/opt/buckyos"]);
        assert_eq!(
            strings(export_args(root, "/media/disk", true, true, Some("did:bns:alice"))),
            ["export", "--root", "/opt/buckyos", "--dest", "/media/disk", "--dry-run"]
        );
        assert_eq!(
            strings(export_args(root, "/media/disk", false, true, Some("did:bns:alice"))),
            ["export", "--root", "/opt/buckyos", "--dest", "/media/disk", "--stop", "--leave-stopped", "--exported-by", "did:bns:alice"]
        );
        assert_eq!(
            strings(export_args(root, "/media/disk", false, false, None)),
            ["export", "--root", "/opt/buckyos", "--dest", "/media/disk", "--stop"]
        );
        assert_eq!(
            strings(inspect_args(root, "/b", true)),
            ["inspect", "--backup", "/b", "--root", "/opt/buckyos", "--deep"]
        );
        assert_eq!(
            strings(import_args(root, "/b", Path::new("/tmp/p.jwt"), None)),
            [
                "import", "--root", "/opt/buckyos", "--backup", "/b", "--owner-proof", "/tmp/p.jwt", "--stop", "--start-after",
                "--mode", "silent"
            ]
        );
        assert_eq!(
            strings(import_args(root, "/b", Path::new("/tmp/p.jwt"), Some(Path::new("/tmp/d.jwt"))))[5..9],
            ["--owner-proof", "/tmp/p.jwt", "--device-doc", "/tmp/d.jwt"]
        );
        assert_eq!(
            strings(reset_args(root, Some("/home/a/buckyos_backup"))),
            ["reset", "--root", "/opt/buckyos", "--identity-backup", "/home/a/buckyos_backup", "--stop", "--mode", "silent", "--yes"]
        );
        assert_eq!(
            strings(verify_args(root, "/b", Via::Public)),
            ["verify", "--backup", "/b", "--via", "public", "--root", "/opt/buckyos"]
        );
        // the client never skips the owner check
        for args in [import_args(root, "/b", Path::new("/p"), Some(Path::new("/d"))), reset_args(root, None)] {
            assert!(!strings(args).iter().any(|arg| arg == "--skip-owner-check"));
        }
    }

    #[test]
    fn the_sudo_command_can_be_pasted() {
        let exe = Path::new("/opt/buckyos/bin/node-updater/node_updater");
        let args = export_args(Path::new("/opt/buckyos"), "/media/My Disk/it's", true, false, None);
        assert_eq!(
            sudo_command(exe, &args, Op::PlanExport),
            "sudo /opt/buckyos/bin/node-updater/node_updater export --root /opt/buckyos --dest '/media/My Disk/it'\\''s' --dry-run --result /tmp/node_updater-export.json"
        );
    }

    #[test]
    fn status_carries_the_last_backup_beside_the_outcome() {
        let status = StatusOutcome {
            outcome: Outcome::NotInstalled { root: "/opt/buckyos".into() },
            last_backup: Some(LastBackup { dest: "/d".into(), path: "/d/BuckyOS-Backup-x".into(), at: 5 }),
        };
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            json!({ "kind": "not_installed", "root": "/opt/buckyos", "last_backup": { "dest": "/d", "path": "/d/BuckyOS-Backup-x", "at": 5 } })
        );
    }

    #[test]
    fn only_a_successful_export_is_remembered() {
        let done = |status: &str| Outcome::Done { exit_code: Some(0), result: json!({ "status": status, "backup": { "path": "/p" } }) };
        assert!(succeeded(&done("success")).is_some());
        assert!(succeeded(&done("source_changed")).is_none());
        assert!(succeeded(&Outcome::Vanished { exit_code: None, detail: String::new() }).is_none());
    }
}
