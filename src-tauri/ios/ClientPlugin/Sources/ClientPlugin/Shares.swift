import QuickLookThumbnailing
import UIKit
import UniformTypeIdentifiers

/// What the user shares with the client from another app. The share extension
/// (`gen/apple/ShareExtension`) leaves it in the folder both of them reach; from there it moves to the
/// client's own. An app of a Zone reads the files under an address of its own page
/// (`/.buckyos/share/<share>/<n>`), in the one window the share was given to. WebKit lets nobody answer
/// for an `https:` address, so `fetch` is answered in the page: with the file itself, which stays on the
/// disk (`ContentView.hand`), or before iOS 18.4 piece by piece.
@MainActor
final class Shares {
  private struct Content: Decodable {
    struct File: Decodable {
      let name: String
      let mime: String
      let size: Int64
    }

    let title: String?
    let text: String?
    let files: [File]
  }

  private struct Share {
    let files: [(place: URL, size: Int64)]
    var view: String?
  }

  static let handler = "buckyShare"
  private static let group = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.buckyos.buckyosapp")
  private static let root = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("share", isDirectory: true)
  private static let work = DispatchQueue(label: "shares", qos: .userInitiated)
  /// In bytes; three of them are four characters on the way to the page.
  private static let piece = 3 * 512 * 1024
  private static let thumbnail: CGFloat = 160
  private var shares: [String: Share] = [:]

  /// What an earlier run still had is over.
  func start() {
    if Self.group == nil { warn("no folder to share with the extension") }
    try? FileManager.default.removeItem(at: Self.root)
    Labels.give(to: Self.group)
    take()
  }

  func labelsChanged() {
    Labels.give(to: Self.group)
  }

  // ---- taking it in ----

  func take() {
    guard let inbox = Self.group?.appendingPathComponent("share", isDirectory: true),
      let found = try? FileManager.default.contentsOfDirectory(at: inbox, includingPropertiesForKeys: nil)
    else { return }
    // One without it is still being written, or was given up.
    for folder in found where FileManager.default.fileExists(atPath: folder.appendingPathComponent("share.json").path) { take(folder) }
  }

  private func take(_ folder: URL) {
    let id = folder.lastPathComponent
    let place = Self.root.appendingPathComponent(id, isDirectory: true)
    do {
      try FileManager.default.createDirectory(at: Self.root, withIntermediateDirectories: true)
      try FileManager.default.moveItem(at: folder, to: place)
      let content = try JSONDecoder().decode(Content.self, from: Data(contentsOf: place.appendingPathComponent("share.json")))
      let files = content.files.enumerated().map { (place: place.appendingPathComponent(String($0)), size: $1.size) }
      shares[id] = Share(files: files)
      guard let first = content.files.first else { return tell(id, content, place, nil) }
      Native.event("share", ["id": id, "state": "reading"])
      Task {
        let picture = await Self.picture(of: files[0].place, first.mime)
        if shares[id] != nil { tell(id, content, place, picture) }
      }
    } catch {
      warn("a share was not taken in: \(error)")
      try? FileManager.default.removeItem(at: folder)
      try? FileManager.default.removeItem(at: place)
      Native.event("share", ["id": id, "state": "failed", "reason": "unreadable"])
    }
  }

  /// The system does not say which app it comes from.
  private func tell(_ id: String, _ content: Content, _ place: URL, _ picture: String?) {
    Native.event(
      "share",
      [
        "id": id, "state": "ready", "title": content.title ?? NSNull(), "text": content.text ?? NSNull(), "dir": place.path,
        "thumbnail": picture ?? NSNull(),
        "files": content.files.map { ["name": $0.name, "mime": $0.mime, "size": $0.size] as [String: Any] },
      ])
  }

  private static func picture(of file: URL, _ mime: String) async -> String? {
    // A page of text is only a white square at this size.
    guard let type = UTType(mimeType: mime), [.image, .movie, .pdf].contains(where: { type.conforms(to: $0) }) else { return nil }
    let side = CGSize(width: thumbnail, height: thumbnail)
    let request = QLThumbnailGenerator.Request(fileAt: file, size: side, scale: 1, representationTypes: .thumbnail)
    // Its name says nothing about what it is.
    request.contentType = type
    let found = try? await QLThumbnailGenerator.shared.generateBestRepresentation(for: request)
    return found?.uiImage.jpegData(compressionQuality: 0.8).map { "data:image/jpeg;base64,\($0.base64EncodedString())" }
  }

  // ---- handing it on ----

  /// From now on this window, and no other, reads the files.
  func give(_ id: String, to view: String) -> Bool {
    if shares[id] == nil { return false }
    shares[id]?.view = view
    return true
  }

  func drop(_ id: String) {
    guard shares.removeValue(forKey: id) != nil else { return }
    let place = Self.root.appendingPathComponent(id, isDirectory: true)
    Self.work.async { try? FileManager.default.removeItem(at: place) }
  }

  /// A file, or a piece of one, for the page in `view`, and nothing when it is not for this page.
  func read(_ view: ContentView, _ question: Any, _ answer: @escaping (Any?, String?) -> Void) {
    let question = question as? [String: Any]
    let parts = (question?["path"] as? String ?? "").split(separator: "/", omittingEmptySubsequences: false).map(String.init)
    guard parts.count == 2, let index = Int(parts[1]), let share = shares[parts[0]], share.view == view.id, share.files.indices.contains(index)
    else { return answer(NSNull(), nil) }
    let file = share.files[index]
    guard let from = (question?["from"] as? NSNumber)?.int64Value, from >= 0 else {
      return view.hand(file.place) { answer(["handed": $0], nil) }
    }
    Self.work.async {
      var data: Data?
      if let handle = try? FileHandle(forReadingFrom: file.place) {
        defer { try? handle.close() }
        if (try? handle.seek(toOffset: UInt64(from))) != nil { data = (try? handle.read(upToCount: Self.piece)) ?? Data() }
      }
      let piece: Any = data.map { ["size": file.size, "data": $0.base64EncodedString()] as [String: Any] } ?? NSNull()
      DispatchQueue.main.async { answer(piece, nil) }
    }
  }

  /// Runs in the pages of the Zone. The answers are those of `Shares.kt`.
  static func script(_ zoneHost: String) -> String {
    """
    (() => {
      const zone = \(literal(zoneHost));
      if (window.top !== window || location.protocol !== "https:" || (location.hostname !== zone && !location.hostname.endsWith("." + zone))) return;
      const PATH = "/.buckyos/share/";
      const handler = window.webkit.messageHandlers.\(handler);
      const ask = handler.postMessage.bind(handler);
      const load = window.fetch;
      const bytes = typeof Uint8Array.fromBase64 === "function"
        ? (text) => Uint8Array.fromBase64(text)
        : (text) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
      const type = "application/octet-stream";
      let input = null;
      // The client calls it, for only then may a file be chosen without a touch of the user.
      Object.defineProperty(window, "__buckyPick", { value: () => input?.click() });
      // The file as the page would get it from the user; undefined when there is none, null when it has to come in pieces.
      const take = (path) => new Promise((done) => {
        input = document.createElement("input");
        input.type = "file";
        input.onchange = (event) => done(event.target.files[0] ?? null);
        input.oncancel = () => done(null);
        ask({ path }).then((answer) => answer?.handed || done(answer ? null : undefined), () => done(null));
      });
      let before = Promise.resolve();
      const pieces = async (path, signal) => {
        const parts = [];
        let from = 0, size = 0;
        do {
          signal?.throwIfAborted();
          const piece = await ask({ path, from });
          if (!piece) return undefined;
          const data = bytes(piece.data);
          size = piece.size;
          if (!data.length && from < size) throw new TypeError("Load failed");
          from += data.length;
          // Out of the page's own memory, one by one.
          parts.push(new Blob([data]));
        } while (from < size);
        return new Blob(parts, { type });
      };
      const read = async (path, method, signal) => {
        let file;
        if (method === "GET") {
          // One at a time: the client cannot tell which input asks.
          const taken = before.then(() => take(path));
          before = taken;
          file = await taken;
          // One that cannot be read after all shows it at the first byte.
          if (file) await file.slice(0, 1).arrayBuffer().catch(() => { file = null; });
          if (file === null) file = await pieces(path, signal);
        }
        signal?.throwIfAborted();
        if (!file) return new Response("", { status: 404, statusText: "Not Found", headers: { "Cache-Control": "no-store" } });
        const response = new Response(file, {
          headers: { "Cache-Control": "no-store", "Content-Type": type, "Content-Length": String(file.size), "Content-Disposition": "attachment", "X-Content-Type-Options": "nosniff" },
        });
        // WebKit's own reads all of it into memory once more.
        Object.defineProperty(response, "blob", { value: async () => file.slice(0, file.size, type) });
        return response;
      };
      window.fetch = function fetch(input, init) {
        const request = input instanceof Request ? input : null;
        let url = null;
        try { url = new URL(request ? request.url : input, document.baseURI); } catch {}
        if (url?.origin !== location.origin || !url.pathname.startsWith(PATH)) return load.apply(this, arguments);
        return read(url.pathname.slice(PATH.length), (init?.method ?? request?.method ?? "GET").toUpperCase(), init?.signal ?? request?.signal);
      };
    })();
    """
  }
}
