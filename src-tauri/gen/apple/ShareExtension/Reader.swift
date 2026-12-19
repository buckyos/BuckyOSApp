import UIKit
import UniformTypeIdentifiers

/// Takes texts, links and files out of what the system hands over. Files go from disk to disk: an
/// extension has little memory. The limits are those of `Shares.kt`.
struct Reader {
  let folder: URL

  private static let maxItems = 20
  private static let maxText = 64 * 1024
  private static let maxName = 120
  private static let spareBytes: Int64 = 64 * 1024 * 1024

  private enum Kind {
    case link
    case text(UTType)
    /// `sure`: a file in its own right, and not another form of what else is shared.
    case file(UTType, sure: Bool)
  }

  func read(_ items: [NSExtensionItem]) async throws -> SharedContent {
    let parts = items.flatMap { $0.attachments ?? [] }.compactMap { provider in Self.kind(of: provider).map { (provider, $0) } }
    let linked = parts.contains { if case .link = $0.1 { true } else { false } }
    var content = SharedContent()
    var texts: [String] = []
    var links: [String] = []
    for (provider, kind) in parts {
      try Task.checkCancellation()
      switch kind {
      case .link:
        if let url = try await provider.loadItem(forTypeIdentifier: UTType.url.identifier) as? URL { links.append(url.absoluteString) }
      case .text(let type):
        if let text = Self.text(try await provider.loadItem(forTypeIdentifier: type.identifier)) { texts.append(text) }
      case .file(_, sure: false) where linked:
        // A place comes as a link, a contact card and the map's own format.
        break
      case .file(let type, _):
        if content.files.count >= Self.maxItems { throw Refusal.many }
        content.files.append(try await file(provider, type, content.files.count))
      }
    }
    // What the app says about it: a page's title, or the text itself.
    let said = items.compactMap { ($0.attributedContentText ?? $0.attributedTitle)?.string.trimmed }.first { !$0.isEmpty && !links.contains($0) }
    if texts.isEmpty && links.isEmpty && content.files.isEmpty { texts = [said].compactMap { $0 } } else if texts.isEmpty { content.title = said }
    let all = (texts + links.filter { link in !texts.contains { $0.contains(link) } }).joined(separator: "\n").trimmed
    if all.utf8.count > Self.maxText { throw Refusal.long }
    if !all.isEmpty { content.text = all }
    if all.isEmpty && content.files.isEmpty { throw Refusal.empty }
    return content
  }

  /// An app offers one thing in several types: a file as what it is and by its address, a page by its
  /// address and as a text. The first type is the one it holds to be the best.
  private static func kind(of provider: NSItemProvider) -> Kind? {
    let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
    func first(_ wanted: UTType...) -> UTType? { types.first { type in wanted.contains { type.conforms(to: $0) } } }
    let file = types.first { !$0.conforms(to: .url) && ($0.conforms(to: .data) || $0.conforms(to: .directory)) }
    if let address = first(.fileURL) { return .file(file ?? address, sure: true) }
    if let media = first(.image, .audiovisualContent, .pdf) { return .file(media, sure: true) }
    if first(.url) != nil { return .link }
    if let text = first(.plainText) { return .text(text) }
    return file.map { .file($0, sure: false) }
  }

  private static func text(_ item: NSSecureCoding) -> String? {
    let text = (item as? String) ?? (item as? NSAttributedString)?.string ?? (item as? Data).flatMap { String(data: $0, encoding: .utf8) }
    return text.map(\.trimmed).flatMap { $0.isEmpty ? nil : $0 }
  }

  // ---- files ----

  private func file(_ provider: NSItemProvider, _ type: UTType, _ index: Int) async throws -> SharedContent.File {
    let place = folder.appendingPathComponent(String(index))
    do {
      let room = try folder.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage
      if let room, room < Self.spareBytes { throw Refusal.space }
      var (name, zipped) = try await bring(provider, type, to: place)
      if zipped { name += ".zip" }
      let byName = UTType(filenameExtension: (name as NSString).pathExtension)
      let known = zipped ? UTType.zip : type.conforms(to: .url) ? byName : type
      let mime = (known?.preferredMIMEType ?? byName?.preferredMIMEType ?? "application/octet-stream").lowercased()
      let size = (try FileManager.default.attributesOfItem(atPath: place.path)[.size] as? NSNumber)?.int64Value ?? 0
      return SharedContent.File(name: Self.named(name, known, index), mime: mime, size: size)
    } catch {
      throw Self.outOfSpace(error) ? Refusal.space : error
    }
  }

  private func bring(_ provider: NSItemProvider, _ type: UTType, to place: URL) async throws -> (name: String, zipped: Bool) {
    if !type.conforms(to: .url) {
      do {
        return try await provider.file(type) { try Self.bring($0, to: place) }
      } catch where !Self.outOfSpace(error) && !(error is CancellationError) {
        // A picture that is in no file yet, like one just drawn on.
        NSLog("[BuckyOS] no file of %@: %@", type.identifier, "\(error)")
        try? FileManager.default.removeItem(at: place)
      }
    }
    let name = provider.suggestedName ?? ""
    switch try await provider.loadItem(forTypeIdentifier: type.identifier) {
    case let url as URL where url.isFileURL:
      let opened = url.startAccessingSecurityScopedResource()
      defer { if opened { url.stopAccessingSecurityScopedResource() } }
      return try Self.bring(url, to: place)
    case let data as Data:
      try data.write(to: place)
      return (name, false)
    case let image as UIImage:
      guard let data = image.pngData() else { throw Refusal.unreadable }
      try data.write(to: place)
      return ((name as NSString).deletingPathExtension + (name.isEmpty ? "" : ".png"), false)
    default:
      throw Refusal.unreadable
    }
  }

  /// A folder, and a document that is one, comes as an archive: the system makes it.
  private static func bring(_ url: URL, to place: URL) throws -> (name: String, zipped: Bool) {
    let folder = try url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true
    var refused: NSError?
    var result: Result<Void, Error> = .failure(Refusal.unreadable)
    NSFileCoordinator().coordinate(readingItemAt: url, options: folder ? .forUploading : .withoutChanges, error: &refused) { found in
      result = Result { try FileManager.default.copyItem(at: found, to: place) }
    }
    if let refused { throw refused }
    try result.get()
    return (url.lastPathComponent, folder)
  }

  private static func outOfSpace(_ error: Error) -> Bool {
    let error = error as NSError
    if error.domain == NSCocoaErrorDomain && error.code == NSFileWriteOutOfSpaceError { return true }
    if error.domain == NSPOSIXErrorDomain && error.code == Int(ENOSPC) { return true }
    return (error.userInfo[NSUnderlyingErrorKey] as? Error).map(outOfSpace) ?? false
  }

  // ---- names ----

  private static func named(_ name: String, _ type: UTType?, _ index: Int) -> String {
    let bad = CharacterSet(charactersIn: "\\/:*?\"<>|").union(.controlCharacters)
    var plain = name.components(separatedBy: bad).joined(separator: "_").trimmed
    while let last = plain.last, last == "." || last == " " { plain.removeLast() }
    plain = String(plain.drop { $0 == "." })
    if plain.isEmpty { plain = "file-\(index + 1)" }
    if !plain.contains("."), let known = type?.preferredFilenameExtension { plain += ".\(known)" }
    if plain.count <= maxName { return plain }
    let end = (plain as NSString).pathExtension
    let kept = (1...10).contains(end.count) ? ".\(end)" : ""
    return plain.prefix(maxName - kept.count) + kept
  }
}

extension String {
  var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}

extension NSItemProvider {
  /// The file is there only until `use` returns.
  fileprivate func file<T>(_ type: UTType, _ use: @escaping (URL) throws -> T) async throws -> T {
    let loading = Loading()
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { done in
        loading.progress = loadFileRepresentation(forTypeIdentifier: type.identifier) { url, error in
          done.resume(
            with: Result {
              guard let url else { throw error ?? Refusal.unreadable }
              return try use(url)
            })
        }
      }
    } onCancel: {
      loading.progress?.cancel()
    }
  }

  private final class Loading: @unchecked Sendable {
    var progress: Progress?
  }
}
