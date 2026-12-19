use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::content::{OpenUrlRequest, OPEN_URL_EVENT};

pub const SCHEME: &str = "buckyos";

/// Links that arrived before the local page was ready.
#[derive(Default)]
pub struct PendingLinks(std::sync::Mutex<PendingState>);

#[derive(Default)]
struct PendingState {
    ready: bool,
    links: Vec<String>,
}

fn accepts(url: &str) -> bool {
    if url.len() > 8192 {
        return false;
    }
    if url.starts_with("buckyos://") {
        return true;
    }
    url.strip_prefix("https://jump.buckyos.org/go/")
        .and_then(|rest| rest.split_once('#'))
        .is_some_and(|(action, params)| matches!(action, "app.install" | "file.saveas") && !params.is_empty())
}

pub fn open<R: Runtime>(app: &AppHandle<R>, url: &str) {
    #[cfg(target_os = "ios")]
    if url == crate::content::mobile::share::RECEIVED {
        return crate::content::mobile::share::look();
    }
    if !accepts(url) {
        log::info!("[deeplink] ignored a link");
        return;
    }
    if let Some(pending) = app.try_state::<PendingLinks>() {
        let mut state = pending.0.lock().expect("links poisoned");
        if !state.ready {
            state.links.push(url.to_string());
            return;
        }
    }
    emit(app, url.to_string());
}

fn emit<R: Runtime>(app: &AppHandle<R>, url: String) {
    let _ = app.emit_to("main", OPEN_URL_EVENT, OpenUrlRequest { url, from: None, zone: None });
}

/// The links on a process's command line (Windows and Linux start a second process with them).
#[cfg(desktop)]
pub fn open_arguments<R: Runtime>(app: &AppHandle<R>, arguments: &[String]) -> bool {
    let links: Vec<&String> = arguments.iter().filter(|argument| accepts(argument)).collect();
    for link in &links {
        open(app, link);
    }
    !links.is_empty()
}

/// The local page listens now; it gets the links that came before.
#[tauri::command]
pub fn deeplink_ready(app: AppHandle) {
    let links = {
        let pending = app.state::<PendingLinks>();
        let mut state = pending.0.lock().expect("links poisoned");
        state.ready = true;
        std::mem::take(&mut state.links)
    };
    for link in links {
        emit(&app, link);
    }
    #[cfg(target_os = "android")]
    crate::content::mobile::page_ready(&app);
    #[cfg(mobile)]
    crate::content::mobile::share::page_ready(&app);
}

#[test]
fn public_app_links_are_scoped_and_bounded() {
    assert!(accepts("https://jump.buckyos.org/go/app.install#v=1&identifier=a"));
    assert!(!accepts("https://jump.buckyos.org/go/owner.reset#v=1"));
    assert!(!accepts("https://jump.buckyos.org.evil/go/file.saveas#v=1"));
    assert!(!accepts("https://jump.buckyos.org/"));
    let limit = format!("buckyos://{}", "x".repeat(8182));
    assert!(accepts(&limit));
    assert!(!accepts(&(limit + "x")));
}
