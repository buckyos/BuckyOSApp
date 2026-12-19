import UIKit
import WebKit

/// The local pages (the main WebView), transparent where a content view shows through. Touches that
/// begin there are left to the content view below.
final class MainHost: UIView {
  var pass: CGRect?
  var blocks: [CGRect] = []
  var modal = false
  let web: WKWebView

  init(web: WKWebView) {
    self.web = web
    super.init(frame: .zero)
    addSubview(web)
    web.autoresizingMask = []
  }

  required init?(coder: NSCoder) {
    fatalError("not from a nib")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if web.frame != bounds { web.frame = bounds }
  }

  private func passes(_ point: CGPoint) -> Bool {
    if modal { return false }
    guard let pass, pass.contains(point) else { return false }
    return !blocks.contains { $0.contains(point) }
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    passes(point) ? nil : super.hitTest(point, with: event)
  }
}

/// One piece of glass under a part of the local pages that floats over a content view (CSS px = points).
struct GlassShape {
  let id: String
  let frame: CGRect
  let radius: CGFloat
}

/// The ground of the local pages fading out towards the content view below: what scrolls under the title row
/// steps back behind its glass. The curve of `.sys-fade` (container.css), its gradient times its mask.
final class FadeView: UIView {
  private static let stops: [(at: Double, alpha: CGFloat)] = [
    (0, 1), (0.55, 0.78), (0.6, 0.69), (0.7, 0.39), (0.8, 0.17), (0.9, 0.04), (1, 0),
  ]

  override class var layerClass: AnyClass { CAGradientLayer.self }

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    alpha = 0
    (layer as? CAGradientLayer)?.locations = Self.stops.map { NSNumber(value: $0.at) }
    paint()
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: FadeView, _) in view.paint() }
  }

  required init?(coder: NSCoder) {
    fatalError("not from a nib")
  }

  private func paint() {
    let ground = UIColor.ground.resolvedColor(with: traitCollection)
    (layer as? CAGradientLayer)?.colors = Self.stops.map { ground.withAlphaComponent($0.alpha).cgColor }
  }
}

/// The glass of the local pages' floating title row and tab bar: a CSS `backdrop-filter` there cannot see the content view
/// below, so the blur is drawn here, between the two, and the page draws only the icons and text over it.
/// Liquid Glass from iOS 26, a thin material before. Below the glass, the fade of the title row. It takes no touches.
final class GlassHost: UIView {
  private var pieces: [String: UIVisualEffectView] = [:]
  private let fade = FadeView()
  private static let duration: TimeInterval = 0.2

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    addSubview(fade)
  }

  required init?(coder: NSCoder) {
    fatalError("not from a nib")
  }

  /// Where the fade is now; nil fades it out where it was.
  func fade(_ place: CGRect?) {
    if let place { fade.frame = place }
    let alpha: CGFloat = place == nil ? 0 : 1
    if fade.alpha != alpha { UIView.animate(withDuration: Self.duration) { self.fade.alpha = alpha } }
  }

  private func piece() -> UIVisualEffectView {
    let view: UIVisualEffectView
    if #available(iOS 26.0, *) {
      // Plain glass turns light or dark after what is below it, whatever the theme (`overrideUserInterfaceStyle`
      // does not stop it); the page draws on it in the theme's colours and cannot follow. The tint keeps it the theme's.
      let glass = UIGlassEffect(style: .regular)
      glass.tintColor = .glass
      view = UIVisualEffectView(effect: glass)
    } else {
      view = UIVisualEffectView(effect: UIBlurEffect(style: .systemThinMaterial))
      view.clipsToBounds = true
      view.layer.cornerCurve = .continuous
    }
    view.isUserInteractionEnabled = false
    return view
  }

  private func shape(_ view: UIVisualEffectView, _ shape: GlassShape) {
    view.frame = shape.frame
    let radius = min(shape.radius, shape.frame.height / 2, shape.frame.width / 2)
    if #available(iOS 26.0, *) {
      view.cornerConfiguration = .uniformCorners(radius: .fixed(radius))
    } else {
      view.layer.cornerRadius = radius
    }
  }

  /// The pieces now: one that stays moves to its new place, a new one fades in, one gone fades out.
  func show(_ shapes: [GlassShape]) {
    let ids = Set(shapes.map(\.id))
    for (id, view) in pieces where !ids.contains(id) {
      pieces.removeValue(forKey: id)
      UIView.animate(withDuration: Self.duration, animations: { view.alpha = 0 }, completion: { _ in view.removeFromSuperview() })
    }
    for item in shapes {
      if let view = pieces[item.id] {
        if view.frame != item.frame { UIView.animate(withDuration: Self.duration) { self.shape(view, item) } }
      } else {
        let view = piece()
        shape(view, item)
        view.alpha = 0
        addSubview(view)
        pieces[item.id] = view
        UIView.animate(withDuration: Self.duration) { view.alpha = 1 }
      }
    }
  }
}

/// Content views below, the local pages above, the glass of the pages' floating parts between them.
final class ContainerView: UIView {
  /// Back, by a screen reader's gesture.
  var escape: (() -> Void)?
  let contentHost = UIView()
  let glassHost = GlassHost()
  let mainHost: MainHost

  init(web: WKWebView, frame: CGRect) {
    mainHost = MainHost(web: web)
    super.init(frame: frame)
    autoresizingMask = [.flexibleWidth, .flexibleHeight]
    for host in [contentHost, glassHost, mainHost] {
      host.frame = bounds
      host.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      addSubview(host)
    }
  }

  required init?(coder: NSCoder) {
    fatalError("not from a nib")
  }

  override func accessibilityPerformEscape() -> Bool {
    escape?()
    return escape != nil
  }

  /// A screen reader gets what the touches get.
  func overlay(modal: Bool, blocks: [CGRect], glass: [GlassShape], fade: CGRect?) {
    mainHost.modal = modal
    mainHost.blocks = blocks
    contentHost.accessibilityElementsHidden = modal
    glassHost.show(glass)
    glassHost.fade(fade)
  }
}

extension UIView {
  var holdsFirstResponder: Bool {
    isFirstResponder || subviews.contains { $0.holdsFirstResponder }
  }
}

extension UIColor {
  /// The ground of the local pages (`--cp-bg`).
  static let ground = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x14 / 255, green: 0x14 / 255, blue: 0x15 / 255, alpha: 1)
      : UIColor(red: 0xf3 / 255, green: 0xf3 / 255, blue: 0xf2 / 255, alpha: 1)
  }

  /// The colour of the local pages' glass (`--cp-glass`).
  static let glass = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x2c / 255, green: 0x2c / 255, blue: 0x2f / 255, alpha: 0.68)
      : UIColor(red: 0xfd / 255, green: 0xfd / 255, blue: 0xfc / 255, alpha: 0.72)
  }

  /// `#rrggbb`.
  convenience init?(hex: String) {
    guard hex.hasPrefix("#"), hex.count == 7, let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
    self.init(
      red: CGFloat(value >> 16 & 0xff) / 255, green: CGFloat(value >> 8 & 0xff) / 255, blue: CGFloat(value & 0xff) / 255, alpha: 1)
  }
}
