import AppKit

/// p57 H6: the Setup Problems window content (mockups/health-lines.html `.win`): one row per problem with its
/// button (Install / Show Steps), then Copy Diagnostics at the bottom right. Lives in BridgeCore so a test can
/// render it offscreen; main.swift only puts it in a window and wires the actions.
public final class SetupProblemsView: NSView {
  public static let width: CGFloat = 420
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

  /// Rebuilds the rows (the window re-reads /api/health on open and after a fix).
  public func update(_ problems: [HealthCheck]) {
    self.problems = problems
    stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
    labels = []; buttons = []
    for (i, p) in problems.enumerated() {
      let label = NSTextField(wrappingLabelWithString: SetupProblems.lineText(p))
      label.font = .systemFont(ofSize: 13)
      labels.append(label)
      var views: [NSView] = [label]
      if let t = SetupProblems.buttonTitle(fix: p.fix, id: p.id) {
        let b = NSButton(title: t, target: self, action: #selector(fixTapped(_:)))
        b.bezelStyle = .rounded
        b.tag = i
        b.widthAnchor.constraint(greaterThanOrEqualToConstant: 84).isActive = true
        buttons.append(b)
        views.append(b)
      }
      let row = NSStackView(views: views)
      row.orientation = .horizontal
      row.alignment = .centerY
      row.spacing = 10
      row.edgeInsets = NSEdgeInsets(top: 10, left: 16, bottom: 10, right: 16)
      label.setContentHuggingPriority(.defaultLow, for: .horizontal)
      label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
      stack.addArrangedSubview(row)
      row.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
      let line = Self.hairline()
      stack.addArrangedSubview(line)
      line.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
    }
    let copy = NSButton(title: SetupProblems.copyTitle, target: self, action: #selector(copyTapped))
    copy.bezelStyle = .rounded
    buttons.append(copy)
    let spacer = NSView()
    spacer.setContentHuggingPriority(.init(1), for: .horizontal)
    let foot = NSStackView(views: [spacer, copy])
    foot.orientation = .horizontal
    foot.edgeInsets = NSEdgeInsets(top: 10, left: 16, bottom: 10, right: 16)
    stack.addArrangedSubview(foot)
    foot.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
  }

  private static func hairline() -> NSView {
    let b = NSBox()
    b.boxType = .separator
    b.translatesAutoresizingMaskIntoConstraints = false
    return b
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

  /// PNG of the view drawn offscreen (NSView.cacheDisplay), window background behind it. No screen capture.
  public func pngData(dark: Bool = false) -> Data? {
    let look = NSAppearance(named: dark ? .darkAqua : .aqua)!
    appearance = look
    wantsLayer = true
    look.performAsCurrentDrawingAppearance { layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor }
    layoutSubtreeIfNeeded()
    guard let rep = bitmapImageRepForCachingDisplay(in: bounds) else { return nil }
    look.performAsCurrentDrawingAppearance { cacheDisplay(in: bounds, to: rep) }
    return rep.representation(using: .png, properties: [:])
  }
}
