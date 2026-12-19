import AppKit

/// p57 H6: the Setup Problems window content (mockups/health-lines.html `.win`): one row per problem with its
/// button (labels: SetupProblems.buttonTitle), then Copy Diagnostics at the bottom right. Lead ruling: the approved
/// mockup wins over native defaults, so sizes and colours are the mockup's CSS (MockStyle). Lives in BridgeCore so
/// a test can render it offscreen; main.swift only puts it in a window and wires the actions.
public final class SetupProblemsView: NSView {
  public static let width: CGFloat = MockStyle.windowWidth
  private let stack = NSStackView()
  private var labels: [NSTextField] = []
  private var buttons: [NSButton] = []
  private var problems: [HealthCheck] = []
  private let onFix: (HealthCheck) -> Void
  private let onCopy: () -> Void

  public init(problems: [HealthCheck], onFix: @escaping (HealthCheck) -> Void, onCopy: @escaping () -> Void) {
    self.onFix = onFix
    self.onCopy = onCopy
    super.init(frame: NSRect(x: 0, y: 0, width: Self.width, height: 160))
    wantsLayer = true
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 0
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: trailingAnchor),
      stack.topAnchor.constraint(equalTo: topAnchor),
      stack.bottomAnchor.constraint(equalTo: bottomAnchor),
      widthAnchor.constraint(equalToConstant: Self.width),
    ])
    update(problems)
  }

  required init?(coder: NSCoder) { fatalError("not used") }

  public override var wantsUpdateLayer: Bool { true }
  public override func updateLayer() { layer?.backgroundColor = MockStyle.card.cgColor }

  /// Rebuilds the rows (the window re-reads /api/health on open and after a fix).
  public func update(_ problems: [HealthCheck]) {
    self.problems = problems
    stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
    labels = []; buttons = []
    for (i, p) in problems.enumerated() {
      let label = NSTextField(wrappingLabelWithString: SetupProblems.lineText(p))
      label.font = .systemFont(ofSize: MockStyle.fontSize)
      label.textColor = MockStyle.fg
      labels.append(label)
      var views: [NSView] = [label]
      if let t = SetupProblems.buttonTitle(fix: p.fix, id: p.id) {
        let b = OutlineButton(title: t, target: self, action: #selector(fixTapped(_:)))
        b.tag = i
        buttons.append(b)
        views.append(b)
      }
      let row = Self.row(views, minHeight: MockStyle.rowHeight)
      label.setContentHuggingPriority(.defaultLow, for: .horizontal)
      label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
      stack.addArrangedSubview(row)
      row.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
      let line = Hairline()
      stack.addArrangedSubview(line)
      line.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
    }
    let copy = OutlineButton(title: SetupProblems.copyTitle, target: self, action: #selector(copyTapped))
    buttons.append(copy)
    let spacer = NSView()
    spacer.setContentHuggingPriority(.init(1), for: .horizontal)
    let foot = Self.row([spacer, copy], minHeight: MockStyle.rowHeight)
    stack.addArrangedSubview(foot)
    foot.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
  }

  /// `.win .problem` / `.win .foot`: padding 10 16, gap 10, centred.
  private static func row(_ views: [NSView], minHeight: CGFloat) -> NSStackView {
    let row = NSStackView(views: views)
    row.orientation = .horizontal
    row.alignment = .centerY
    row.spacing = MockStyle.gap
    row.edgeInsets = NSEdgeInsets(top: MockStyle.rowPadV, left: MockStyle.rowPadH, bottom: MockStyle.rowPadV, right: MockStyle.rowPadH)
    row.heightAnchor.constraint(greaterThanOrEqualToConstant: minHeight).isActive = true
    return row
  }

  @objc private func fixTapped(_ sender: NSButton) {
    guard sender.tag >= 0, sender.tag < problems.count else { return }
    onFix(problems[sender.tag])
  }

  @objc private func copyTapped() { onCopy() }

  // MARK: test / offscreen render helpers

  public func allButtons() -> [NSButton] { buttons }
  public func allLabels() -> [String] { labels.map(\.stringValue) }

  /// Sizes the view to its fitting height (no window needed).
  public func layoutForRender() {
    layoutSubtreeIfNeeded()
    let h = max(fittingSize.height, 60)
    setFrameSize(NSSize(width: Self.width, height: h))
    layoutSubtreeIfNeeded()
  }

  /// PNG of the view drawn offscreen (NSView.cacheDisplay). No screen capture.
  public func pngData(dark: Bool = false) -> Data? {
    let look = NSAppearance(named: dark ? .darkAqua : .aqua)!
    appearance = look
    layoutSubtreeIfNeeded()
    guard let rep = bitmapImageRepForCachingDisplay(in: bounds) else { return nil }
    look.performAsCurrentDrawingAppearance { cacheDisplay(in: bounds, to: rep) }
    // sRGB-tagged bytes, so the PNG compares 1:1 with a browser render of the mockup.
    return (rep.converting(to: .sRGB, renderingIntent: .default) ?? rep).representation(using: .png, properties: [:])
  }
}

/// The mockup's CSS values (health-lines.html :root and `.win`, `.btn`), one place.
public enum MockStyle {
  public static let windowWidth: CGFloat = 420
  public static let fontSize: CGFloat = 13
  /// 13 px × line-height 1.4.
  public static let lineHeight: CGFloat = 18.2
  public static let rowPadV: CGFloat = 10
  public static let rowPadH: CGFloat = 16
  public static let gap: CGFloat = 10
  /// `.btn`: padding 3 12, border 1, min-width 84. A <button> is border-box, so min-width holds padding and border:
  /// Install draws 84 wide, Show Steps its text + 26 (measured in Chrome: 84 and about 99), 26.2 tall.
  public static let buttonPadH: CGFloat = 12
  public static let buttonPadV: CGFloat = 3
  public static let buttonMinContent: CGFloat = 84
  public static let buttonRadius: CGFloat = 6
  public static var buttonHeight: CGFloat { lineHeight + buttonPadV * 2 + 2 }
  /// padding 10 + button + padding 10 (the 1 px border-bottom is the Hairline below the row).
  public static var rowHeight: CGFloat { rowPadV * 2 + buttonHeight }

  static func dynamic(light: UInt32, dark: UInt32) -> NSColor {
    NSColor(name: nil) { a in
      let v = a.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
      return NSColor(srgbRed: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255,
                     blue: CGFloat(v & 0xff) / 255, alpha: 1)
    }
  }
  public static let card = dynamic(light: 0xffffff, dark: 0x2c2c2e)
  public static let fg = dynamic(light: 0x1d1d1f, dark: 0xf5f5f7)
  public static let hair = dynamic(light: 0xd2d2d7, dark: 0x3a3a3c)
}

/// `.win .problem { border-bottom: 1px solid var(--hair) }`.
final class Hairline: NSView {
  override init(frame: NSRect) {
    super.init(frame: frame)
    wantsLayer = true
    translatesAutoresizingMaskIntoConstraints = false
    heightAnchor.constraint(equalToConstant: 1).isActive = true
  }
  required init?(coder: NSCoder) { fatalError("not used") }
  override var wantsUpdateLayer: Bool { true }
  override func updateLayer() { layer?.backgroundColor = MockStyle.hair.cgColor }
}

/// `.btn`: hairline border, card fill, radius 6, medium 13 pt text, min width 84 including padding and border
/// (border-box, as the mockup's <button> draws). One button style everywhere an action appears.
public final class OutlineButton: NSButton {
  public convenience init(title: String, target: AnyObject?, action: Selector?) {
    self.init(frame: .zero)
    self.title = title
    self.target = target
    self.action = action
    isBordered = false
    wantsLayer = true
    font = .systemFont(ofSize: MockStyle.fontSize, weight: .medium)
    translatesAutoresizingMaskIntoConstraints = false
    setContentHuggingPriority(.required, for: .horizontal)
    setContentCompressionResistancePriority(.required, for: .horizontal)
    refreshTitle()
  }

  private func refreshTitle() {
    let p = NSMutableParagraphStyle()
    p.alignment = .center
    attributedTitle = NSAttributedString(string: title, attributes: [
      .font: NSFont.systemFont(ofSize: MockStyle.fontSize, weight: .medium), .foregroundColor: MockStyle.fg, .paragraphStyle: p])
  }

  public override var intrinsicContentSize: NSSize {
    let text = (title as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: MockStyle.fontSize, weight: .medium)]).width
    let w = max(MockStyle.buttonMinContent, ((text + MockStyle.buttonPadH * 2 + 2) * 2).rounded() / 2)
    return NSSize(width: w, height: MockStyle.buttonHeight)
  }

  public override var wantsUpdateLayer: Bool { true }
  public override func updateLayer() {
    guard let l = layer else { return }
    l.cornerRadius = MockStyle.buttonRadius
    l.borderWidth = 1
    l.borderColor = MockStyle.hair.cgColor
    l.backgroundColor = MockStyle.card.cgColor
  }

  public override func viewDidChangeEffectiveAppearance() {
    super.viewDidChangeEffectiveAppearance()
    refreshTitle()
    needsDisplay = true
  }
}
