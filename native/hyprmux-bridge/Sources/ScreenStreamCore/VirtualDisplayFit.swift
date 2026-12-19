// RD-2 "Fit to this device" (HMX-216 p57 § 6.3): a virtual display sized to the viewing device, made
// main while a viewer is connected, and the Mac's own layout restored on every end path.
//
// This file is pure: no CoreGraphics, no WindowServer. The real display work sits behind two protocols
// (VirtualDisplayFactory, DisplayConfigurator) so tests drive mocks and never change a real layout.
//
// Restore has two lines of defence:
//  1. The helper commits its layout change with kCGConfigureForAppOnly (`ConfigScope.appOnly`): the
//     system reverts it when the helper process exits, crash included (CGDisplayConfiguration.h), and
//     the WindowServer removes a CGVirtualDisplay when the process that owns it dies.
//  2. A journal (the saved layout) is written BEFORE any change. The Bridge watchdog reads it when the
//     helper exits and at Bridge start; a journal whose virtual display is gone is replayed and deleted.

/// One online display as the layout model sees it. Origin is CG global points (top-left of main = 0,0).
public struct SavedDisplay: Codable, Equatable {
  public var displayId: UInt32
  public var originX: Int32, originY: Int32
  public var ptsW: Int32, ptsH: Int32
  /// Display this one mirrors (CGDisplayMirrorsDisplay), nil when it does not mirror.
  public var mirrorOf: UInt32?
  public init(displayId: UInt32, originX: Int32, originY: Int32, ptsW: Int32, ptsH: Int32, mirrorOf: UInt32? = nil) {
    self.displayId = displayId; self.originX = originX; self.originY = originY
    self.ptsW = ptsW; self.ptsH = ptsH; self.mirrorOf = mirrorOf
  }
  /// CG rule: the main display is the one at global origin (0,0).
  public var isMain: Bool { originX == 0 && originY == 0 && mirrorOf == nil }
}

/// The layout saved before a fit, written to disk as the restore journal.
public struct LayoutJournal: Codable, Equatable {
  public static let version = 1
  public var v: Int
  public var displays: [SavedDisplay]
  /// The virtual display this fit created (filled once created; 0 = not created yet).
  public var virtualId: UInt32
  /// pid of the helper that owns the virtual display.
  public var helperPid: Int32
  public var savedAtMs: UInt64
  public init(displays: [SavedDisplay], virtualId: UInt32 = 0, helperPid: Int32, savedAtMs: UInt64) {
    self.v = LayoutJournal.version; self.displays = displays; self.virtualId = virtualId
    self.helperPid = helperPid; self.savedAtMs = savedAtMs
  }
}

/// One step of a display configuration transaction.
public enum ConfigOp: Equatable {
  case origin(UInt32, x: Int32, y: Int32)          // CGConfigureDisplayOrigin
  case mirror(UInt32, of: UInt32?)                 // CGConfigureDisplayMirrorOfDisplay (nil = kCGNullDirectDisplay)
}

public enum ConfigScope: Equatable { case appOnly, session }

/// How the virtual display joins the layout.
public enum FitPlacement: Equatable {
  /// Virtual display is main (and the capture target); physical displays moved to its right.
  case virtualMain
  /// Physical displays mirror the virtual one (the Mac's own screen shows the device-sized desktop too).
  case mirrorPhysical
}

public enum FitLimits {
  /// Shorter edge of the virtual display, points. A phone's exact points (393 pt wide) leaves no room for the menu bar.
  public static let minShortEdgePt = 768
  /// Longer edge cap, points (pixels = 2x when HiDPI). Keeps the encoder inside its size.
  public static let maxLongEdgePt = 3072
  /// The virtual display's refresh rate.
  public static let refreshHz = 60.0
}

public struct FitSize: Equatable {
  public var ptsW: Int, ptsH: Int
  public var hiDPI: Bool
  public var pxW: Int { hiDPI ? ptsW * 2 : ptsW }
  public var pxH: Int { hiDPI ? ptsH * 2 : ptsH }

  /// Client points (as the device reports its view) -> virtual display size. Aspect kept; scaled up so the
  /// shorter edge reaches minShortEdgePt, then down so the longer edge stays within maxLongEdgePt; even sizes.
  /// nil for an unusable request (non-finite, zero, negative).
  public static func compute(clientPtsW: Double, clientPtsH: Double, clientScale: Double,
                             minShort: Int = FitLimits.minShortEdgePt, maxLong: Int = FitLimits.maxLongEdgePt) -> FitSize? {
    guard clientPtsW.isFinite, clientPtsH.isFinite, clientPtsW >= 1, clientPtsH >= 1 else { return nil }
    var w = clientPtsW, h = clientPtsH
    let short = min(w, h)
    if short < Double(minShort) { let k = Double(minShort) / short; w *= k; h *= k }
    let long = max(w, h)
    if long > Double(maxLong) { let k = Double(maxLong) / long; w *= k; h *= k }
    let ew = max(Int(w.rounded()) & ~1, 2), eh = max(Int(h.rounded()) & ~1, 2)
    return FitSize(ptsW: ew, ptsH: eh, hiDPI: clientScale.isFinite && clientScale >= 2)
  }
}

public enum FitPlan {
  /// Ops that put the virtual display into the saved layout. Physical displays keep their relative arrangement,
  /// shifted as one block to the right of the virtual display; displays that were mirroring keep mirroring.
  public static func apply(saved: [SavedDisplay], virtualId: UInt32, virtual: FitSize, placement: FitPlacement) -> [ConfigOp] {
    let physical = saved.filter { $0.displayId != virtualId }
    switch placement {
    case .virtualMain:
      var ops: [ConfigOp] = [.origin(virtualId, x: 0, y: 0)]
      let heads = physical.filter { $0.mirrorOf == nil }
      guard let minX = heads.map(\.originX).min(), let minY = heads.map(\.originY).min() else { return ops }
      let dx = Int32(virtual.ptsW) - minX, dy = -minY
      for d in heads { ops.append(.origin(d.displayId, x: d.originX + dx, y: d.originY + dy)) }
      return ops
    case .mirrorPhysical:
      return [.origin(virtualId, x: 0, y: 0)] + physical.filter { $0.mirrorOf == nil }.map { .mirror($0.displayId, of: virtualId) }
    }
  }

  /// Ops that put the saved layout back, for the displays still online. Un-mirror first, then origins, the
  /// saved main (origin 0,0) included, so main returns to the display it was before the fit.
  public static func restore(saved: [SavedDisplay], online: [UInt32]) -> [ConfigOp] {
    let present = saved.filter { online.contains($0.displayId) }
    let unmirror = present.map { ConfigOp.mirror($0.displayId, of: $0.mirrorOf.flatMap { online.contains($0) ? $0 : nil }) }
    let origins = present.filter { $0.mirrorOf == nil }.map { ConfigOp.origin($0.displayId, x: $0.originX, y: $0.originY) }
    return unmirror + origins
  }
}

/// What the Bridge watchdog does with a journal it finds (helper exit or Bridge start).
public enum RestoreDecision: Equatable {
  case none                 // no journal
  case wait                 // owning helper still alive: it restores itself on stop
  case restore([ConfigOp])  // owner gone: replay, then delete the journal
  case discard              // unreadable or wrong version: delete it, log once, change nothing

  public static func decide(journal: LayoutJournal?, journalUnreadable: Bool, helperAlive: (Int32) -> Bool,
                            online: [UInt32]) -> RestoreDecision {
    if journalUnreadable { return .discard }
    guard let j = journal else { return .none }
    guard j.v == LayoutJournal.version else { return .discard }
    if j.helperPid > 0, helperAlive(j.helperPid), j.virtualId != 0, online.contains(j.virtualId) { return .wait }
    return .restore(FitPlan.restore(saved: j.displays, online: online.filter { $0 != j.virtualId }))
  }
}

// MARK: - Seams (real implementations live in the helper; tests use mocks)

public protocol VirtualDisplayHandle: AnyObject {
  var displayId: UInt32 { get }
  /// Releases the display. Idempotent. The WindowServer also removes it when the owning process dies.
  func close()
}

public protocol VirtualDisplayFactory {
  /// True when the private classes and selectors this build expects exist on this macOS.
  func available() -> Bool
  /// Creates a display with exactly one mode (size), never changed afterwards. nil when refused.
  func create(name: String, serial: UInt32, size: FitSize) -> VirtualDisplayHandle?
}

public protocol DisplayConfigurator {
  func online() -> [SavedDisplay]
  /// One transaction: begin, ops, complete(scope). False when any step fails (the transaction is cancelled).
  func commit(_ ops: [ConfigOp], scope: ConfigScope) -> Bool
}

public protocol JournalStore {
  func write(_ j: LayoutJournal) throws
  /// nil = no journal; throws = unreadable (unknown, never "empty").
  func read() throws -> LayoutJournal?
  func delete()
}

/// The helper-side lifecycle: save, create, place; stop restores. The helper never changes a layout before the
/// journal is on disk, and every stop path (viewer gone, gen restart, SIGTERM) goes through `stop()`.
public final class FitSession {
  public enum StartError: Error, Equatable { case unavailable, locked, journalWrite, createRefused, placeRefused }

  let factory: VirtualDisplayFactory
  let config: DisplayConfigurator
  let store: JournalStore
  let pid: Int32
  let now: () -> UInt64
  public private(set) var handle: VirtualDisplayHandle?
  public private(set) var journal: LayoutJournal?

  public init(factory: VirtualDisplayFactory, config: DisplayConfigurator, store: JournalStore, pid: Int32, now: @escaping () -> UInt64) {
    self.factory = factory; self.config = config; self.store = store; self.pid = pid; self.now = now
  }

  /// Returns the virtual display id to capture.
  public func start(size: FitSize, placement: FitPlacement, serial: UInt32, locked: Bool) -> Result<UInt32, StartError> {
    guard factory.available() else { return .failure(.unavailable) }
    guard !locked else { return .failure(.locked) }
    var j = LayoutJournal(displays: config.online(), helperPid: pid, savedAtMs: now())
    do { try store.write(j) } catch { return .failure(.journalWrite) }
    guard let h = factory.create(name: "HyprMux", serial: serial, size: size) else { store.delete(); return .failure(.createRefused) }
    handle = h; j.virtualId = h.displayId; journal = j
    do { try store.write(j) } catch { stop(); return .failure(.journalWrite) }
    guard config.commit(FitPlan.apply(saved: j.displays, virtualId: h.displayId, virtual: size, placement: placement), scope: .appOnly) else {
      stop(); return .failure(.placeRefused)
    }
    return .success(h.displayId)
  }

  /// Restore the saved layout, release the display, delete the journal. Safe to call more than once.
  @discardableResult
  public func stop() -> Bool {
    let h = handle, j = journal
    handle = nil; journal = nil
    h?.close()
    guard let j else { return true }
    let online = config.online().map(\.displayId).filter { $0 != j.virtualId }
    let ok = config.commit(FitPlan.restore(saved: j.displays, online: online), scope: .appOnly)
    if ok { store.delete() }   // a failed restore keeps the journal for the watchdog
    return ok
  }
}
