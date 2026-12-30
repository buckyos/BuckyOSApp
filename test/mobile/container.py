"""What a Zone's pages may do in the content container, and what becomes of them.

BUCKYOS_SIM=<udid> python3 test/mobile/container.py [section …]
BUCKYOS_ADB=<serial> python3 test/mobile/container.py [section …]
"""
import hashlib, http.server, json, os, pathlib, shutil, socket, subprocess, sys, tempfile, threading, time, uuid
from client import APP, HOME, IOS, LOCAL, UDID, Client, adb, check, failed

c = Client()
ZONE = os.environ.get("BUCKYOS_TEST_ZONE_HOST", "test.buckyos.io")
FILES, EDITOR, WORKSPACE, MESSAGES = "app/files", f"text-editor.{ZONE}", f"{ZONE}/workspace", f"{ZONE}/messagehub"


def files():
    return c.open("文件", "files")["id"]


def section_frame():
    """The one title row and the floating tabs (buckyos proposals/mobile-app-frame T8)."""
    c.main("(location.hash = '#/main/home', true)")
    c.wait(lambda: c.js(HOME, "document.querySelector('[data-testid=desktop-pages]') !== null"), 30, "Home's desktop")
    check("Home is the Zone's desktop, under the client's row", c.main("document.querySelector('[data-testid=tab-header-desktop]') !== null")
          and c.js(HOME, "document.querySelector('[data-testid=mobile-home-header]') === null"))
    check("the desktop is told what covers it", c.js(HOME, "parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--buckyos-inset-top')) > 50"))
    check("the tabs float", c.main("getComputedStyle(document.querySelector('[data-testid=phone-nav]')).position") == "fixed")
    avatar = "[data-testid=tab-header-desktop] [data-testid=header-avatar]"
    check("Home's avatar shows the menu icon", c.main(f"document.querySelector('{avatar} svg')?.getBoundingClientRect().width > 0"))
    c.main(f"(document.querySelector('{avatar}').click(), true)")
    time.sleep(0.4)
    check("the avatar opens the system drawer", c.main("document.querySelector('[data-testid=system-drawer]').hasAttribute('data-open')"))
    check("the menu icon hides while the drawer is open", c.main(f"document.querySelector('{avatar} svg') === null"))
    c.main("(document.querySelector('.sys-drawer-scrim').click(), true)")
    files()
    top = c.js(FILES, "getComputedStyle(document.documentElement).getPropertyValue('--buckyos-inset-top')")
    check("a standard app starts below the row", top.strip() == "0px", top)
    check("an app's view runs to the bottom of the screen", c.main("document.querySelector('.container-foot') === null"))
    c.open("AI 工作区", "aiworkspace")
    check("an immersive app runs to the top of the screen", c.js(WORKSPACE, "parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--buckyos-inset-top')) > 50"))


def section_switching():
    for name, app in [("AI 工作区", "aiworkspace"), ("文本编辑器", "text-editor"), ("文件", "files")]: c.open(name, app)
    for page in (FILES, WORKSPACE, EDITOR): c.js(page, "(window.__mark = 1, true)")
    for name, app in [("AI 工作区", "aiworkspace"), ("文本编辑器", "text-editor"), ("文件", "files")]: c.open(name, app)
    check("switching does not load again", all(c.js(page, "window.__mark") == 1 for page in (FILES, WORKSPACE, EDITOR)))
    check("a hidden page is told so", c.js(FILES, "document.visibilityState") == "visible" and c.js(WORKSPACE, "document.visibilityState") == "hidden")
    c.open("MessageHub", "messagehub")
    check("tab and icon are one view", sum(v["app"] == "messagehub" for v in c.views().values()) == 1)
    for name, app in [("AI 中心", "ai-center"), ("用户与 Agent", "users-agents"), ("任务中心", "task-center"), ("工作流", "workflow")]: c.open(name, app)
    windows = [v for v in c.views().values() if v["presentation"] == "window"]
    check("five apps keep their page", sum(not v["discarded"] for v in windows) == 5)
    c.open("AI 工作区", "aiworkspace")
    check("one that lost it loads again", c.js(WORKSPACE, "window.__mark") is None)


def section_history():
    c.invoke("content_close", id=c.open("文本编辑器", "text-editor")["id"])
    view = c.open("文本编辑器", "text-editor")["id"]
    check("there is no way back behind the sign-in", c.invoke("content_back", id=view) is False)
    c.js(EDITOR, "(location.href = '/?one=1', true)", gesture=True); time.sleep(1.5)
    c.js(EDITOR, "(history.pushState({}, '', '/?two=2'), true)", gesture=True); time.sleep(0.6)
    check("a page's own addresses are followed", c.views()[view]["path"] == "/?two=2")
    for path in ("/?one=1", "/"):
        moved = c.invoke("content_back", id=view); time.sleep(1.2)
        check(f"back to {path}", moved and c.views()[view]["path"] == path, c.views()[view]["path"])
    check("and no further", c.invoke("content_back", id=view) is False)


def section_session():
    view, before = files(), c.cookies(FILES)
    check("the refresh token is kept from scripts", before["buckyos_refresh_token"]["httpOnly"] and before["buckyos_refresh_token"]["sameSite"] == "Lax")
    for name in before: c.delete_cookie(FILES, name, ZONE)
    c.js(FILES, "(location.href = '/app/files?path=%2Fhome', true)")
    c.wait(lambda: c.cookies(FILES).get("buckyos_refresh_token", {}).get("value") not in (None, before["buckyos_refresh_token"]["value"]), 20, "a new session")
    check("a lost session is made again", c.views()[view]["status"] in ("ready", "loading"))
    c.wait(lambda: c.views()[view]["status"] == "ready")
    check("without a way back to the round trip", c.invoke("content_back", id=view) is False)


def section_crash():
    view = files()
    hang = "(setTimeout(() => { const t = Date.now(); while (Date.now() - t < 15000) {} }, 100), true)"
    c.js(FILES, hang); time.sleep(1.5)
    start = time.time(); c.main("1")
    check("the local page answers while an app hangs", time.time() - start < 1)
    c.open("AI 工作区", "aiworkspace")
    c.tap("文件"); time.sleep(0.5)
    c.kill_busiest_page()
    c.wait(lambda: c.views()[view]["status"] == "ready" and not c.views()[view]["discarded"], 20, "back by itself")
    check("the one in front comes back by itself", True)
    c.open("文本编辑器", "text-editor"); files()
    time.sleep(1); c.js(FILES, hang); time.sleep(2); c.kill_busiest_page(); time.sleep(2)
    check("twice in a minute is an error to the user", c.views()[view]["status"] == "error")
    c.main("(document.querySelector('[data-testid=content-status] button').click(), true)")
    c.wait(lambda: c.views()[view]["status"] == "ready")


def section_local_crash():
    """iOS ends the local pages' process in the background when memory runs short; Android ends the whole client with it."""
    if not IOS: return
    files()
    before = set(c.views())
    hang = "(setTimeout(() => { const t = Date.now(); while (Date.now() - t < 15000) {} }, 100), true)"
    c.main(hang); time.sleep(1.5)
    c.kill_busiest_page()
    c.inspector = None
    c.wait(lambda: c.main("document.readyState") == "complete" and c.main("typeof window.__TAURI_INTERNALS__") == "object", 20, "the local pages again")
    check("the local pages load again by themselves", True)
    check("the views stay", set(c.views()) == before, f"{before} → {set(c.views())}")
    # Their pages said hello to the local pages before these and do not repeat it: Home could ask for nothing any more.
    c.wait(lambda: c.main("document.querySelector('[data-testid=tab-header-desktop] [data-testid=header-search-button]') !== null"), 10, "Home's search button")
    check("Home has its search button again", True)
    c.wait(lambda: c.js(HOME, "parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--buckyos-inset-top')) > 50"), 5, "what covers Home")
    check("and knows what covers it", True)
    files()
    check("and its icons open apps", True)


def section_windows():
    files()
    c.js(FILES, f"(() => {{ const a = document.createElement('a'); a.href = 'https://{EDITOR}/?via=blank'; a.target = '_blank'; document.body.append(a); a.click(); a.remove(); return true }})()", gesture=True)
    c.wait(lambda: any(v["focused"] and v["path"] == "/?via=blank" for v in c.views().values()), 15, "target=_blank")
    files()
    c.js(FILES, f"window.open('https://{EDITOR}/?via=open') === null", gesture=True)
    c.wait(lambda: any(v["focused"] and v["path"] == "/?via=open" for v in c.views().values()), 15, "window.open")
    check("new windows open as apps", True)
    time.sleep(1)
    check("and leave nothing behind", sum(EDITOR in url for url in c.urls()) == 1, c.urls())
    files(); count = len(c.views())
    for url in ("about:blank", "javascript:alert(1)", "data:text/html,x"): c.js(FILES, f"(window.open({json.dumps(url)}), true)", gesture=True)
    time.sleep(1)
    check("nothing opens for about:, javascript:, data:", len(c.views()) == count)
    c.open("AI 工作区", "aiworkspace")
    try: check("a hidden page gets no dialog", c.js(FILES, "[confirm('?'), prompt('?')]", 5) == [False, None])
    except TimeoutError:
        check("a hidden page gets no dialog", False, "there is one")
        c.dismiss()
    files(); c.open("AI 工作区", "aiworkspace")
    sign = "BuckyApi.signJsonWithActiveDid([{ hello: 'world' }])"
    try: check("a hidden page gets no signature dialog", c.js(FILES, sign, 5)["code"] == 7)
    except TimeoutError:
        check("a hidden page gets no signature dialog", False, "there is one")
        c.dismiss()
    view = files()
    c.js(FILES, f"(window.__answer = null, {sign}.then((answer) => window.__answer = answer), true)"); time.sleep(2)
    check("the one in front does", c.js(FILES, "window.__answer") is None, c.js(FILES, "window.__answer"))
    c.invoke("content_close", id=view); time.sleep(1)


def section_downloads():
    files(); before = c.downloads()
    for href in ("URL.createObjectURL(new Blob(['x']))", "'data:text/plain,x'", "'/favicon.ico'"):
        c.js(FILES, f"(() => {{ const a = document.createElement('a'); a.href = {href}; a.download = '../test file'; document.body.append(a); a.click(); a.remove(); return true }})()", gesture=True)
        time.sleep(2)
    made = c.downloads() - before
    check("files a page offers are saved, under a clean name", len(made) == 3 and all("/" not in name and not name.startswith(".") for name in made), made)
    for name in made: c.remove_download(name)


# What a document gets when it calls the client past the page's own script.
ASK = """const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.buckyPort;
const ask = (text) => handler.postMessage(text);""" if IOS else """const port = window.__buckyPort;
const ask = (text) => Promise.race([new Promise((r) => { port.onmessage = (e) => r(e.data); port.postMessage(text) }), new Promise((r) => setTimeout(() => r('nothing'), 2000))]);"""
PROBE = """
const out = { api: typeof window.BuckyApi };
""" + ASK + """
for (const name of ['getPublicKey', 'audio.record.list']) {
  try { out[name] = await ask(JSON.stringify({ id: 1, name, payload: {} })) } catch (error) { out[name] = 'threw ' + error }
}
"""


def refused(out):
    no = lambda answer: "not_allowed" in answer or answer.startswith("threw")
    return out is not None and out["api"] == "undefined" and no(out["getPublicKey"]) and no(out["audio.record.list"])


def section_security():
    view = files()
    check("the page itself may call", '"ok":true' in c.js(FILES, f"(async () => {{{PROBE} return out}})()")["getPublicKey"])
    for name, make in [("about:blank", "f.src = 'about:blank'"), ("srcdoc", "f.srcdoc = '<p>x'"), ("same-origin", "f.src = '/favicon.ico'")]:
        out = c.js(FILES, f"""(async () => {{ const f = document.createElement('iframe'); {make}; await new Promise((r) => {{ f.onload = r; document.body.append(f) }});
          try {{ return await new f.contentWindow.Function(`return (async () => {{{PROBE} return out}})()`)() }} finally {{ f.remove() }} }})()""")
        check(f"a frame ({name}) is refused", refused(out), out)
    for name, make in [("data:", "f.src = 'data:text/html,' + encodeURIComponent(code)"), ("sandboxed", "f.sandbox = 'allow-scripts'; f.srcdoc = code")]:
        out = c.js(FILES, f"""(async () => {{ const code = '<script>' + `(async () => {{{PROBE} parent.postMessage(JSON.stringify(out), '*')}})()` + '<' + '/script>';
          const f = document.createElement('iframe'); {make};
          const got = new Promise((r) => addEventListener('message', (e) => {{ if (e.source === f.contentWindow) r(JSON.parse(e.data)) }}));
          document.body.append(f); const out = await Promise.race([got, new Promise((r) => setTimeout(() => r(null), 4000))]); f.remove(); return out }})()""")
        check(f"a frame ({name}) is refused", refused(out), out)

    def go(url, seconds=1.5):
        c.js(FILES, f"(setTimeout(() => {{ location.href = {json.dumps(url)} }}, 50), true)"); time.sleep(seconds)
        return c.urls()

    go("data:text/html,<h1>x")
    check("no top-level data: page", any(FILES in url for url in c.urls()))
    blank = next((url for url in go("about:blank") if url.startswith("about:")), None)
    check("a top-level about:blank is the app's own or has no bridge", blank is None or c.js(blank, "origin") == f"https://{ZONE}" or refused(c.js(blank, f"(async () => {{{PROBE} return out}})()")))
    c.invoke("content_retry", id=view); time.sleep(3)
    for url in (f"https://{ZONE}/sso_callback?nonce=1", f"https://{EDITOR}/sso_callback?nonce=1", f"http://{ZONE}/", "file:///etc/passwd", f"{LOCAL}/"):
        urls = go(url)
        check(f"not gone to: {url}", any(FILES in found for found in urls) and sum(LOCAL in found for found in urls) == 1, urls)
    c.foreground()
    seen = c.js(FILES, "JSON.stringify([performance.getEntries().map((e) => e.name), document.referrer, location.href])")
    check("nothing of the one-time address is to be seen", "nonce" not in seen and "sso_callback" not in seen)
    c.js(FILES, "(setTimeout(() => { location.href = '/login' }, 50), true)")
    end, shown = time.time() + 4, set()
    while time.time() < end: shown.update(c.urls()); time.sleep(0.1)
    check("the sign-in page is never shown", not any("/login" in url for url in shown), shown)
    c.wait(lambda: c.views()[view]["status"] == "ready")
    check("another app opens as itself", any(EDITOR in url for url in go(f"https://{EDITOR}/", 3)) and any(FILES in url for url in c.urls()))
    files()
    out = c.js(FILES, """(async () => { const out = [typeof window.ipc, typeof window.__TAURI_INTERNALS__];
      for (const url of ['ipc://localhost/zone_list', 'tauri://localhost/index.html', 'zonemedia://localhost/x', 'http://ipc.localhost/zone_list']) { try { out.push((await fetch(url, { method: 'POST' })).status) } catch { out.push('threw') } } return out })()""")
    check("no way to the client's commands", out == ["undefined", "undefined", "threw", "threw", "threw", "threw"], out)
    out = c.js(FILES, """(async () => { const out = []; for (const what of [{ video: true }, { video: true, audio: true }]) { try { await navigator.mediaDevices.getUserMedia(what); out.push('granted') } catch (e) { out.push(e.name) } }
      out.push(await new Promise((r) => navigator.geolocation.getCurrentPosition(() => r('granted'), (e) => r(e.code)))); return out })()""")
    check("no camera, no place", out[:2] == ["NotAllowedError"] * 2 and out[2] == 1, out)


def section_leaks():
    c.restart()
    download = "(() => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['x'])); a.download = 'leak'; document.body.append(a); a.click(); return true })()"
    for name, act in [
        ("plain", lambda: None),
        ("an unanswered call", lambda: c.js(FILES, "(BuckyApi.getCurrentUser(), true)")),
        ("a dialog", lambda: (c.js(FILES, "(setTimeout(() => confirm('?'), 50), true)"), time.sleep(1.2))),
        ("a refused camera", lambda: c.js(FILES, "navigator.mediaDevices.getUserMedia({ video: true }).catch((e) => e.name)")),
        ("a download", lambda: (c.js(FILES, download, gesture=True), time.sleep(1.5))),
        ("a location from a new frame", lambda: c.js(FILES, "(() => { const f = document.createElement('iframe'); document.body.append(f); f.contentWindow.navigator.geolocation.getCurrentPosition(() => 1, () => 1); return true })()")),
    ]:
        view = files(); act(); c.invoke("content_close", id=view); time.sleep(3)
        # Home stays.
        left = [url for url in c.urls() if not url.startswith(LOCAL) and url != f"https://{ZONE}/"]
        check(f"a closed view is gone ({name})", left == [], left)
        if left: c.restart()


def section_activation():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        probe.connect(("192.0.2.1", 9)); address = probe.getsockname()[0]
    folder = tempfile.mkdtemp()
    open(f"{folder}/index.html", "w").write("<script>window.out = [typeof BuckyApi, BuckyApi.env.zone, BuckyApi.env.capabilities.length, document.cookie, localStorage.getItem('seen')]; localStorage.setItem('seen', 1); document.cookie = 'seen=1; Max-Age=999'</script>")
    handler = lambda *args: http.server.SimpleHTTPRequestHandler(*args, directory=folder)
    http.server.SimpleHTTPRequestHandler.log_message = lambda *args: None
    server = http.server.ThreadingHTTPServer(("0.0.0.0", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f"{address}:{server.server_port}"
    for turn in ("first", "second"):
        opened = c.invoke("activation_open", url=f"http://{origin}/", title="Device"); time.sleep(1.5)
        check(f"the {turn} activation page begins with nothing", c.js(origin, "window.out") == ["object", "", 0, "", None], c.js(origin, "window.out"))
    check("the one before is closed", sum(origin in url for url in c.urls()) == 1)
    names = ["frame.post", "audio.record.list", "app.open", "zone_list"]
    check("only wallet methods", c.js(origin, f"Promise.all({json.dumps(names)}.map((name) => BuckyApi.call(name, {{}}).then(() => 'ok', (e) => e.code)))") == ["unsupported"] * 4)
    check("which answer", c.js(origin, "BuckyApi.getPublicKey()")["code"] == 0)
    c.invoke("activation_close", id=opened["id"]); time.sleep(1.5)
    check("closed", not any(origin in url for url in c.urls()))


def share_ios(panel, targets, pick):
    """As the share extension does it: the folder of the group, then its address."""
    def share(text=None, title=None, files=(), open=True):
        group = subprocess.check_output(["xcrun", "simctl", "get_app_container", UDID, APP, "groups"], text=True).split()[1]
        shutil.rmtree(f"{group}/share", ignore_errors=True)
        share, folder = uuid.uuid4().hex, f"{group}/share/new"
        os.makedirs(folder)
        for n, (_, _, data) in enumerate(files): pathlib.Path(folder, str(n)).write_bytes(data)
        given = {"title": title, "text": text, "files": [{"name": name, "mime": mime, "size": len(data)} for name, mime, data in files]}
        pathlib.Path(folder, "share.json").write_text(json.dumps({key: value for key, value in given.items() if value is not None}))
        os.rename(folder, f"{group}/share/{share}")
        if open: subprocess.run(["xcrun", "simctl", "openurl", UDID, "buckyos://share.received"], check=True)
        return share
    data = subprocess.check_output(["xcrun", "simctl", "get_app_container", UDID, APP, "data"], text=True).strip()
    own = lambda share: os.path.exists(data + "/Library/Caches/share/" + share)
    def back(share):
        c.main("(document.querySelector('[data-testid=share-panel]').parentElement.click(), true)")
        c.wait(lambda: panel() is None, 5, "the panel closed")
        c.wait(lambda: not own(share), 5, "its copy gone")
    link = share("https://maps.app.goo.gl/abc123", "Machu Picchu")
    c.wait(targets, 20, "the targets")
    check("a place is known by its link", "Machu Picchu" in panel(), panel())
    check("a message and a post take it", {"system#share-message", "system#share-post"} <= set(targets()), targets())
    back(link)
    own_link = share(f"https://{ZONE}/workspace")
    c.wait(targets, 20, "the targets")
    check("an address of the Zone opens as well", c.main("document.querySelector('[data-testid=share-open-link]') !== null"))
    back(own_link)
    # More than one piece, and one that ends where a piece does.
    files = [("a.bin", "application/octet-stream", os.urandom(4_000_001)), ("b.txt", "text/plain", b"hello"), ("c.bin", "application/octet-stream", os.urandom(3 * 512 * 1024)), ("d.bin", "application/octet-stream", b"")]
    given = share(files=files)
    c.wait(targets, 20, "the targets")
    check("files can be kept as well", "system#share-save" in targets(), targets())
    pick("system#share-message")
    c.wait(lambda: panel() is None, 30, "the app")
    view = next(v for v in c.views().values() if v["app"] == "messagehub")
    read = lambda path, page=MESSAGES: c.js(page, f"fetch('/.buckyos/share/{path}').then(async (r) => [r.status, r.ok ? [...new Uint8Array(await crypto.subtle.digest('SHA-256', await r.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('') : ''])")
    got = [c.wait(lambda: read(f"{given}/{n}"), 20, "a file") for n in range(len(files))]
    check("the page reads the files as they are", got == [[200, hashlib.sha256(data).hexdigest()] for _, _, data in files], got)
    check("and no others", [read(path)[0] for path in (f"{given}/4", f"{given}/-1", f"{given}/0/0", f"{given}/share.json", "0" * 32 + "/0")] == [404] * 5)
    check("other addresses load as before", c.js(MESSAGES, "fetch(location.href).then((r) => r.status)") == 200)
    files_page = c.open("文件", "files")["id"]
    check("another window does not read them", read(f"{given}/1", FILES)[0] == 404)
    c.invoke("content_close", id=view["id"])
    c.wait(lambda: not own(given), 10, "the copies gone")
    check("they are gone with the window", True)
    c.wait(lambda: not any(MESSAGES in url and not url.startswith(LOCAL) for url in c.urls()), 10, "the page gone")
    check("and so is its page", True)
    c.invoke("content_close", id=files_page)
    # Opened by hand, the client finds what the extension could not bring it to.
    subprocess.run(["xcrun", "simctl", "terminate", UDID, APP], capture_output=True)
    last = share("found at the start", open=False)
    c.restart()
    c.wait(lambda: "found at the start" in (panel() or ""), 30, "the share")
    check("a share waits for the client to start", True)
    back(last)
    subprocess.run(["xcrun", "simctl", "launch", UDID, "com.apple.Preferences"], capture_output=True, check=True); time.sleep(2)
    last = share("found on the way back", open=False)
    subprocess.run(["xcrun", "simctl", "launch", UDID, APP], capture_output=True, check=True)
    c.wait(lambda: "found on the way back" in (panel() or ""), 20, "the share")
    check("and for the client to come back", True)
    back(last)


def section_share():
    """What other apps share with the client (buckyos notepads/share-target-todo.md)."""
    panel = lambda: c.main("document.querySelector('[data-testid=share-panel]')?.innerText ?? null")
    targets = lambda: c.main("[...document.querySelectorAll('[data-testid=share-targets] [data-target]')].map((b) => b.dataset.target)")
    pick = lambda key: c.main(f"(document.querySelector('[data-testid=share-targets] [data-target=\"{key}\"]').click(), true)", gesture=True)
    if IOS: return share_ios(panel, targets, pick)
    def share(what, flags=""):
        adb("shell", f"am start {flags} -n {APP}/.MainActivity -a android.intent.action.SEND {what}")
    text = lambda value: f"-t text/plain --es android.intent.extra.TEXT '{value}'"
    def back():
        adb("shell", "input keyevent 4")
        c.wait(lambda: panel() is None, 5, "the panel closed")
    share(text("Machu Picchu\nAguas Calientes, Peru\nhttps://maps.app.goo.gl/abc123"))
    c.wait(targets, 20, "the targets")
    check("a place is known by its link", "Machu Picchu" in panel() and "Aguas Calientes, Peru" in panel(), panel())
    check("a message and a post take it", {"system#share-message", "system#share-post"} <= set(targets()), targets())
    back()
    check("leaving it goes back to the app before", "buckyosapp" not in adb("shell", "dumpsys activity activities | grep topResumedActivity"))
    share(text("again"), "-f 0x10100000"); time.sleep(3)
    check("the recent apps do not share it again", panel() is None, panel())
    share("-t image/png --eu android.intent.extra.STREAM content://media/external/images/media/1"); time.sleep(3)
    check("what cannot be read is said so", targets() == [] and c.main("document.querySelector('[data-testid=share-refused]') !== null"), panel())
    back()
    share(text(f"https://{ZONE}/workspace"))
    c.wait(targets, 20, "the targets")
    check("an address of the Zone opens as well", c.main("document.querySelector('[data-testid=share-open-link]') !== null"))
    back()
    share(text("hello"))
    c.wait(targets, 20, "the targets")
    pick("system#share-message")
    c.wait(lambda: "hello" in c.js(MESSAGES, "document.body.innerText"), 30, "the page with what was shared")
    check("a page has only the files of its own share", c.js(MESSAGES, "fetch('/.buckyos/share/00000000000000000000000000000000/0').then((r) => r.status)") == 404)


SECTIONS = {name[8:]: work for name, work in list(globals().items()) if name.startswith("section_")}
if __name__ == "__main__":
    c.ready()
    for name in sys.argv[1:] or SECTIONS:
        print(f"-- {name}")
        try: SECTIONS[name]()
        except Exception as error: check(f"{name} runs through", False, repr(error)[:300])
    print("failed:", failed or "none")
    sys.exit(bool(failed))
