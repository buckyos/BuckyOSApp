import UIKit
import UniformTypeIdentifiers

/// Folders of the Files app the user chose to download into (`download/ios.rs`), known by their bookmarks.
@MainActor
final class Folders: NSObject, UIDocumentPickerDelegate {
  private var waiting: ((URL?) -> Void)?
  /// Those the client has access to now.
  private var open: [String: URL] = [:]

  func choose(on presenter: UIViewController, _ done: @escaping (URL?) -> Void) {
    answer(nil)
    waiting = done
    let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder])
    picker.delegate = self
    presenter.present(picker, animated: true)
  }

  private func answer(_ url: URL?) {
    let done = waiting
    waiting = nil
    done?(url)
  }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    answer(urls.first)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    answer(nil)
  }

  /// What the Files app calls "On My iPhone" has a name on the disk that says nothing to the user.
  static func name(_ url: URL) -> String {
    url.lastPathComponent == "File Provider Storage" ? UIDevice.current.localizedModel : url.lastPathComponent
  }

  static func bookmark(_ url: URL) throws -> String {
    let given = url.startAccessingSecurityScopedResource()
    defer { if given { url.stopAccessingSecurityScopedResource() } }
    return try url.bookmarkData().base64EncodedString()
  }

  func enter(_ bookmark: String) throws -> URL {
    if let url = open[bookmark] { return url }
    guard let data = Data(base64Encoded: bookmark) else { throw CocoaError(.fileReadCorruptFile) }
    var stale = false
    let url = try URL(resolvingBookmarkData: data, bookmarkDataIsStale: &stale)
    guard url.startAccessingSecurityScopedResource() else { throw CocoaError(.fileReadNoPermission) }
    open[bookmark] = url
    return url
  }

  func leave(_ bookmark: String) {
    open.removeValue(forKey: bookmark)?.stopAccessingSecurityScopedResource()
  }
}
