//! A file a page downloads. As in a browser that asks where to save, it is loaded into a folder of the client's own
//! while the user chooses, and moved to the chosen place when both are done: a WebView wants the place at once, on the
//! main thread, where no dialog can be waited for.

use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::{fs, io};
use tauri::{AppHandle, Emitter, Manager, Runtime, Url, Webview};
use tauri_plugin_dialog::DialogExt;

const NOTICE_EVENT: &str = "content://download";
const FOLDER: &str = "saving";

enum Place {
    Asking,
    /// The user closed the dialog. The WebView cannot be told to stop, so what it loads is removed at the end.
    Dropped,
    Chosen(PathBuf),
}

struct Saving {
    id: String,
    /// The window of the page.
    label: String,
    url: String,
    name: String,
    /// Alone in a folder of its own.
    file: PathBuf,
    place: Place,
    /// How one of the downloads of `url` ended, not necessarily this one (`List::end`).
    told: Option<bool>,
    ended: Option<bool>,
}

impl Saving {
    fn is_done(&self) -> bool {
        self.ended.is_some() && !matches!(self.place, Place::Asking)
    }

    fn size(&self) -> Option<u64> {
        fs::metadata(&self.file).ok().map(|file| file.len())
    }

    fn discard(&self) {
        if let Some(folder) = self.file.parent() {
            let _ = fs::remove_dir_all(folder);
        }
    }
}

#[derive(Default)]
struct List(Vec<Saving>);

impl List {
    /// WebKit on macOS does not tell the file that ended, and no system tells one that failed. While one address is
    /// loaded several times the endings are only counted, until all of them ended; the whole files are then the
    /// largest ones.
    fn end(&mut self, url: &str, file: Option<&Path>, success: bool) {
        let mut told = Some(success);
        if let Some(file) = file {
            // Its folder, not the path: a system may write that differently. One already gone was told before: WebKitGTK
            // tells every window of a profile.
            let id = file.parent().and_then(Path::file_name);
            let Some(saving) = self.0.iter_mut().find(|saving| id == Some(saving.id.as_ref())) else { return };
            saving.ended = Some(success);
            told = saving.told.take();
        }
        let mut same: Vec<_> = self.0.iter_mut().filter(|saving| saving.url == url && saving.ended.is_none()).collect();
        if let (Some(told), Some(saving)) = (told, same.iter_mut().find(|saving| saving.told.is_none())) {
            saving.told = Some(told);
        }
        if same.iter().any(|saving| saving.told.is_none()) {
            return;
        }
        let all = same.iter().all(|saving| saving.told == Some(true));
        let any = same.iter().any(|saving| saving.told == Some(true));
        let whole = same.iter().filter_map(|saving| saving.size()).max();
        for saving in same {
            saving.ended = Some(all || (any && whole.is_some() && saving.size() == whole));
        }
    }

    fn answer(&mut self, id: &str, place: Option<PathBuf>) {
        if let Some(saving) = self.0.iter_mut().find(|saving| saving.id == id) {
            saving.place = place.map_or(Place::Dropped, Place::Chosen);
        }
    }

    fn take(&mut self, wanted: impl Fn(&Saving) -> bool) -> Vec<Saving> {
        let (taken, kept) = std::mem::take(&mut self.0).into_iter().partition(wanted);
        self.0 = kept;
        taken
    }
}

#[derive(Default)]
pub struct Savings(Mutex<List>);

impl Savings {
    /// Changes the list and returns what is done after it.
    fn change(&self, change: impl FnOnce(&mut List)) -> Vec<Saving> {
        let mut list = self.0.lock().expect("savings poisoned");
        change(&mut list);
        list.take(Saving::is_done)
    }
}

fn folder<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    Some(app.path().app_cache_dir().ok()?.join(FOLDER))
}

/// Removes what was left when the client was ended.
pub fn clean<R: Runtime>(app: &AppHandle<R>) {
    if let Some(folder) = folder(app) {
        let _ = fs::remove_dir_all(folder);
    }
}

/// A page wants to download: tells the WebView where to, and asks the user. False when it cannot be.
pub fn begin<R: Runtime>(webview: &Webview<R>, url: &Url, destination: &mut PathBuf) -> bool {
    let app = webview.app_handle();
    let name = name_of(url, destination);
    let id = ulid::Ulid::new().to_string();
    let own = folder(app).map(|folder| folder.join(&id));
    let Some(own) = own.filter(|own| fs::create_dir_all(own).inspect_err(|error| log::warn!("[saving] {error}")).is_ok()) else {
        tell(app, &name, None);
        return false;
    };
    // Not the page's name: Windows limits the length of the whole path.
    let mut file = own.join("file");
    if let Some(extension) = Path::new(&name).extension() {
        file.set_extension(extension);
    }
    destination.clone_from(&file);
    let label = webview.label().to_string();
    app.state::<Savings>().change(|list| {
        list.0.push(Saving {
            id: id.clone(),
            label: label.clone(),
            url: url.to_string(),
            name: name.clone(),
            file,
            place: Place::Asking,
            told: None,
            ended: None,
        })
    });
    let app = app.clone();
    tauri::async_runtime::spawn(async move { ask(&app, id, &label, &name) });
    true
}

fn ask<R: Runtime>(app: &AppHandle<R>, id: String, label: &str, name: &str) {
    let mut dialog = app.dialog().file().set_file_name(name);
    if let Ok(folder) = app.path().download_dir() {
        dialog = dialog.set_directory(folder);
    }
    if let Some(window) = app.get_webview_window(label) {
        dialog = dialog.set_parent(&window);
    }
    let app = app.clone();
    dialog.save_file(move |place| {
        let place = place.and_then(|place| place.into_path().ok());
        finish(&app, app.state::<Savings>().change(|list| list.answer(&id, place)));
    });
}

pub fn ended<R: Runtime>(app: &AppHandle<R>, url: &Url, file: Option<&Path>, success: bool) {
    finish(app, app.state::<Savings>().change(|list| list.end(url.as_str(), file, success)));
}

/// The window is closed: nothing tells any more how its downloads end.
pub fn closed<R: Runtime>(app: &AppHandle<R>, label: &str) {
    let lost = app.state::<Savings>().0.lock().expect("savings poisoned").take(|saving| saving.label == label);
    for saving in lost {
        saving.discard();
        if matches!(saving.place, Place::Chosen(_)) {
            tell(app, &saving.name, None);
        }
    }
}

fn finish<R: Runtime>(app: &AppHandle<R>, done: Vec<Saving>) {
    for saving in done {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            match &saving.place {
                Place::Chosen(place) if saving.ended == Some(true) => match put(&saving.file, place) {
                    Ok(()) => tell(&app, &saving.name, Some(place)),
                    Err(error) => {
                        log::warn!("[saving] writing the chosen file: {error}");
                        tell(&app, &saving.name, None);
                    }
                },
                Place::Chosen(_) => tell(&app, &saving.name, None),
                Place::Asking | Place::Dropped => {}
            }
            saving.discard();
        });
    }
}

/// Moves `file` to where the user wants it; the dialog has asked about replacing what is there.
fn put(file: &Path, place: &Path) -> io::Result<()> {
    if fs::rename(file, place).is_ok() {
        return Ok(());
    }
    // Another disk. What is there stays until the copy is whole.
    let part = place.with_file_name(format!(".{}.part", ulid::Ulid::new()));
    let copied = fs::copy(file, &part).and_then(|_| fs::rename(&part, place));
    if copied.is_err() {
        let _ = fs::remove_file(&part);
    }
    copied
}

/// The main window shows how it ended: `place` when the file is there.
fn tell<R: Runtime>(app: &AppHandle<R>, name: &str, place: Option<&Path>) {
    let saved = place.and_then(Path::file_name).map(|name| name.to_string_lossy().into_owned());
    let _ = app.emit_to(
        "main",
        NOTICE_EVENT,
        json!({ "name": saved.unwrap_or_else(|| name.to_string()), "path": place, "success": place.is_some() }),
    );
}

/// The name the WebView suggests, or the last part of the address.
fn name_of(url: &Url, suggested: &Path) -> String {
    let suggested = suggested.file_name().map(|name| name.to_string_lossy().into_owned());
    let last = || url.path_segments().and_then(|mut parts| parts.next_back()).map(str::to_string);
    suggested
        .filter(|name| !name.is_empty())
        .or_else(last)
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "download".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    const URL: &str = "https://a.b/c";

    struct Folder(PathBuf);

    impl Folder {
        fn new() -> Self {
            let folder = std::env::temp_dir().join(format!("buckyosapp-saving-{}", ulid::Ulid::new()));
            fs::create_dir_all(&folder).unwrap();
            Self(folder)
        }

        fn saving(&self, id: &str, loaded: &str) -> Saving {
            let file = self.0.join(id).join("file");
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, loaded).unwrap();
            let (id, label, name) = (id.to_string(), "window".to_string(), "c".to_string());
            Saving { id, label, url: URL.into(), name, file, place: Place::Asking, told: None, ended: None }
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn endings(list: &List) -> Vec<Option<bool>> {
        list.0.iter().map(|saving| saving.ended).collect()
    }

    #[test]
    fn it_is_done_when_the_file_is_there_and_the_place_is_known() {
        let folder = Folder::new();
        let savings = Savings::default();
        assert!(savings.change(|list| list.0.push(folder.saving("1", "abc"))).is_empty());
        assert!(savings.change(|list| list.end(URL, None, true)).is_empty());
        let done = savings.change(|list| list.answer("1", Some("/x/y".into())));
        assert!(matches!(&done[..], [Saving { ended: Some(true), place: Place::Chosen(_), .. }]));

        savings.change(|list| list.0.push(folder.saving("2", "abc")));
        assert!(savings.change(|list| list.answer("2", None)).is_empty());
        let done = savings.change(|list| list.end(URL, None, false));
        assert!(matches!(&done[..], [Saving { ended: Some(false), place: Place::Dropped, .. }]));
        assert!(savings.0.lock().unwrap().0.is_empty());
    }

    #[test]
    fn an_ending_of_another_address_is_not_taken() {
        let folder = Folder::new();
        let mut list = List(vec![folder.saving("1", "abc")]);
        list.end("https://a.b/other", None, true);
        assert_eq!(endings(&list), [None]);
    }

    #[test]
    fn one_address_loaded_twice_waits_for_both() {
        let folder = Folder::new();
        let mut list = List(vec![folder.saving("1", "ab"), folder.saving("2", "abc")]);
        list.end(URL, None, true);
        assert_eq!(endings(&list), [None, None]);
        list.end(URL, None, false);
        assert_eq!(endings(&list), [Some(false), Some(true)]);
    }

    #[test]
    fn a_named_file_ends_at_once() {
        let folder = Folder::new();
        let mut list = List(vec![folder.saving("1", "abc"), folder.saving("2", "ab")]);
        let first = list.0[0].file.clone();
        list.end(URL, None, false);
        assert_eq!(endings(&list), [None, None]);
        list.end(URL, Some(&first), true);
        assert_eq!(endings(&list), [Some(true), Some(false)]);
    }

    #[test]
    fn a_file_told_twice_does_not_end_another() {
        let folder = Folder::new();
        let mut list = List(vec![folder.saving("2", "a")]);
        list.end(URL, Some(&folder.0.join("1").join("file")), true);
        assert_eq!(endings(&list), [None]);
    }

    #[test]
    fn the_file_replaces_what_the_user_agreed_to_replace() {
        let folder = Folder::new();
        let saving = folder.saving("1", "new");
        let place = folder.0.join("a.txt");
        fs::write(&place, "old").unwrap();
        put(&saving.file, &place).unwrap();
        assert_eq!(fs::read_to_string(&place).unwrap(), "new");
        saving.discard();
        assert!(!folder.0.join("1").exists());
    }

    #[test]
    fn a_file_that_cannot_be_written_leaves_nothing() {
        let folder = Folder::new();
        let saving = folder.saving("1", "new");
        assert!(put(&saving.file, &folder.0.join("gone").join("a.txt")).is_err());
        let place = folder.0.join("taken");
        fs::create_dir_all(place.join("inside")).unwrap();
        assert!(put(&saving.file, &place).is_err());
        assert!(place.join("inside").exists());
        assert_eq!(fs::read_dir(&folder.0).unwrap().count(), 2);
    }

    #[test]
    fn the_name_is_the_suggested_one() {
        let url = Url::parse("https://a.b/c/d.txt?e=f").unwrap();
        assert_eq!(name_of(&url, Path::new("/x/报告 (1).pdf")), "报告 (1).pdf");
        assert_eq!(name_of(&url, Path::new("")), "d.txt");
        assert_eq!(name_of(&Url::parse("https://a.b").unwrap(), Path::new("")), "download");
    }
}
