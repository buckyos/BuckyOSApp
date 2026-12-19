import UIKit
import UniformTypeIdentifiers

/// BuckyOS in the system's share sheet. What the user shares is copied into the group's folder, where
/// the client finds it (`Shares.swift`); the client asks where it goes. Nothing is sent from here.
final class ShareViewController: UIViewController {
  private let inbox = Inbox()
  private let labels = Labels()
  private let status = UILabel()
  private let spinner = UIActivityIndicatorView(style: .medium)
  private let button = UIButton(type: .system)
  private var work: Task<Void, Never>?

  override func viewDidLoad() {
    super.viewDidLoad()
    draw()
    let items = (extensionContext?.inputItems ?? []).compactMap { $0 as? NSExtensionItem }
    work = Task { await take(items) }
  }

  private func take(_ items: [NSExtensionItem]) async {
    do {
      guard let inbox else { throw Refusal.unreadable }
      let folder = try inbox.open()
      do {
        let content = try await Reader(folder: folder).read(items)
        try Task.checkCancellation()
        try inbox.finish(folder, content)
      } catch {
        inbox.remove(folder)
        throw error
      }
      if await openClient() { return finish() }
      tell(labels.received)
    } catch is CancellationError {
      return
    } catch {
      NSLog("[BuckyOS] a share was not taken in: %@", "\(error)")
      tell(labels.refused(error as? Refusal ?? .unreadable))
    }
  }

  // ---- what the user sees ----

  private func draw() {
    view.backgroundColor = .clear
    let card = UIView()
    card.backgroundColor = .secondarySystemGroupedBackground
    card.layer.cornerRadius = 22
    card.layer.cornerCurve = .continuous
    let name = UILabel()
    name.text = "BuckyOS"
    name.font = .preferredFont(forTextStyle: .headline)
    name.textAlignment = .center
    status.text = labels.reading
    status.font = .preferredFont(forTextStyle: .subheadline)
    status.textColor = .secondaryLabel
    status.textAlignment = .center
    status.numberOfLines = 0
    spinner.startAnimating()
    button.setTitle(labels.cancel, for: .normal)
    button.titleLabel?.font = .preferredFont(forTextStyle: .body)
    button.addTarget(self, action: #selector(leave), for: .touchUpInside)
    for label in [name, status, button.titleLabel] { label?.adjustsFontForContentSizeCategory = true }
    let stack = UIStackView(arrangedSubviews: [name, spinner, status, button])
    stack.axis = .vertical
    stack.spacing = 14
    stack.translatesAutoresizingMaskIntoConstraints = false
    card.translatesAutoresizingMaskIntoConstraints = false
    card.addSubview(stack)
    view.addSubview(card)
    NSLayoutConstraint.activate([
      card.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      card.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      card.widthAnchor.constraint(equalToConstant: 280),
      stack.topAnchor.constraint(equalTo: card.topAnchor, constant: 22),
      stack.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -14),
      stack.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 22),
      stack.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -22),
      button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
    ])
  }

  private func tell(_ text: String) {
    spinner.stopAnimating()
    status.text = text
    button.setTitle(labels.ok, for: .normal)
    UIAccessibility.post(notification: .screenChanged, argument: status)
  }

  @objc private func leave() {
    work?.cancel()
    finish()
  }

  private func finish() {
    extensionContext?.completeRequest(returningItems: nil)
  }

  /// There is no public way for a share extension to open its app: the application object that other
  /// apps' extensions find up the responder chain takes the address. Should a system refuse it, the
  /// user is told to open the client, which finds the share all the same.
  private func openClient() async -> Bool {
    var responder: UIResponder? = self
    while let current = responder {
      if let application = current as? UIApplication { return await application.open(Inbox.address) }
      responder = current.next
    }
    return false
  }
}

/// Why something is not taken in, by the names the client's texts have for it (`ShareRefusal`).
enum Refusal: String, Error {
  case space, many, long, empty, unreadable
}

/// The texts the client left in the group's folder, in the language the user chose there.
private struct Labels {
  private let values: [String: String]

  init() {
    let file = Inbox.group?.appendingPathComponent("labels.json")
    values = file.flatMap { try? Data(contentsOf: $0) }.flatMap { try? JSONDecoder().decode([String: String].self, from: $0) } ?? [:]
  }

  private func text(_ key: String, _ fallback: String) -> String {
    values[key].flatMap { $0.isEmpty ? nil : $0 } ?? fallback
  }

  var reading: String { text("shareReading", "Receiving what you shared…") }
  var received: String { text("shareReceived", "Received. Open BuckyOS to go on.") }
  var cancel: String { text("cancel", "Cancel") }
  var ok: String { text("shareOk", "OK") }

  func refused(_ refusal: Refusal) -> String {
    switch refusal {
    case .space: text("shareSpace", "There is not enough space left on the phone.")
    case .many: text("shareMany", "You can share 20 items at most.")
    case .long: text("shareLong", "The text is too long to share.")
    case .empty: text("shareEmpty", "There is nothing in it that can be shared.")
    case .unreadable: text("shareUnreadable", "It could not be read. Share it again from the app it came from.")
    }
  }
}
