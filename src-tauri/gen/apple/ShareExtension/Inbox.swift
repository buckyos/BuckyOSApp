import Foundation

/// What was shared, as `share.json` says it to the client (`Shares.swift`). The files lie next to it,
/// named by their place in the list.
struct SharedContent: Encodable {
  struct File: Encodable {
    let name: String
    let mime: String
    let size: Int64
  }

  var title: String?
  var text: String?
  var files: [File] = []
}

/// The group's folder `share`: one folder per share, which counts once `share.json` is in it.
struct Inbox {
  static let address = URL(string: "buckyos://share.received")!
  static var group: URL? { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: "group.com.buckyos.buckyosapp") }

  private let root: URL

  init?() {
    guard let group = Self.group else { return nil }
    root = group.appendingPathComponent("share", isDirectory: true)
  }

  /// A new share takes the place of one the client has not seen.
  func open() throws -> URL {
    try? FileManager.default.removeItem(at: root)
    let id = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    let folder = root.appendingPathComponent(id, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    return folder
  }

  func finish(_ folder: URL, _ content: SharedContent) throws {
    try JSONEncoder().encode(content).write(to: folder.appendingPathComponent("share.json"), options: .atomic)
  }

  func remove(_ folder: URL) {
    try? FileManager.default.removeItem(at: folder)
  }
}
