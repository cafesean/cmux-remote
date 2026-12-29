// RD-2 wiring (HMX-216 p57 § 6.3.1, RD2-b / RD2-c): the helper side of "Fit to this device" and the restore
// pass the Bridge watchdog runs. Pure: the WindowServer sits behind the seams in VirtualDisplayFit.swift.
import Foundation

/// The `fit` object of a start op: the viewing device's points and scale, its display serial, the journal path
/// (Bridge state dir) and the size limits. Sent by the Bridge only when the device pref fitToDevice is on.
/// The limits (minShortEdgePt, maxLongEdgePt, refreshHz) have one home, the Bridge's config/limits.js screenFit;
/// a fit object without them is refused (no fit), never filled from a Swift default.
public struct FitRequest: Equatable {
  public var ptsW: Double, ptsH: Double, scale: Double
  public var serial: UInt32
  public var journalPath: String
  public var minShortEdgePt: Int, maxLongEdgePt: Int
  public var refreshHz: Double

  public init(ptsW: Double, ptsH: Double, scale: Double, serial: UInt32, journalPath: String,
              minShortEdgePt: Int, maxLongEdgePt: Int, refreshHz: Double) {
    self.ptsW = ptsW; self.ptsH = ptsH; self.scale = scale; self.serial = serial; self.journalPath = journalPath
    self.minShortEdgePt = minShortEdgePt; self.maxLongEdgePt = maxLongEdgePt; self.refreshHz = refreshHz
  }

  public static func from(_ fields: [String: Any]) -> FitRequest? {
    guard let f = fields["fit"] as? [String: Any],
          let w = (f["ptsW"] as? NSNumber)?.doubleValue, let h = (f["ptsH"] as? NSNumber)?.doubleValue,
          let path = f["journal"] as? String, path.hasPrefix("/") else { return nil }
    let scale = (f["scale"] as? NSNumber)?.doubleValue ?? 1
    let serialN = (f["serial"] as? NSNumber)?.doubleValue ?? 1
    guard serialN >= 1, serialN <= Double(UInt32.max) else { return nil }
    guard let minS = (f["minShortEdgePt"] as? NSNumber)?.doubleValue, let maxL = (f["maxLongEdgePt"] as? NSNumber)?.doubleValue,
          let hz = (f["refreshHz"] as? NSNumber)?.doubleValue,
          minS.isFinite, maxL.isFinite, hz.isFinite, minS > 0, maxL > 0, hz > 0, minS <= maxL,
          maxL <= Double(Int32.max) else { return nil }
    return FitRequest(ptsW: w, ptsH: h, scale: scale, serial: UInt32(serialN), journalPath: path,
                      minShortEdgePt: Int(minS), maxLongEdgePt: Int(maxL), refreshHz: hz)
  }
}

/// Fit lock gate, fail closed (HMX-216 Q6): no session dictionary (missing / unreadable) = locked = no fit.
/// A readable dictionary without CGSSessionScreenIsLocked = unlocked (macOS sets the key only while locked).
public func fitLocked(_ session: [String: Any]?) -> Bool {
  guard let d = session else { return true }
  guard let v = d["CGSSessionScreenIsLocked"] else { return false }
  if let b = v as? Bool { return b }
  if let n = v as? NSNumber { return n.boolValue }
  return true   // present but not a bool: cannot tell, treat as locked
}

/// The journal file in the Bridge state dir. Written atomically; read distinguishes absent (nil) from unreadable (throws).
public struct FileJournalStore: JournalStore {
  public let path: String
  public init(path: String) { self.path = path }
  public func write(_ j: LayoutJournal) throws {
    let d = try JSONEncoder().encode(j)
    try d.write(to: URL(fileURLWithPath: path), options: [.atomic])
  }
  public func read() throws -> LayoutJournal? {
    guard FileManager.default.fileExists(atPath: path) else { return nil }
    let d = try Data(contentsOf: URL(fileURLWithPath: path))
    return try JSONDecoder().decode(LayoutJournal.self, from: d)
  }
  public func delete() { try? FileManager.default.removeItem(atPath: path) }
}

/// Owns at most one FitSession for the helper. Every capture start asks it which display to capture; every stop path
/// (viewer gone = stop op / stdin EOF, a start without fit, SIGTERM) calls `end`. `log` gets the lines the proofs grep.
public final class FitDriver {
  public typealias SessionMaker = (_ store: JournalStore) -> FitSession
  let make: SessionMaker
  let storeFor: (String) -> JournalStore
  let log: (String) -> Void
  public private(set) var session: FitSession?
  public private(set) var active: (size: FitSize, serial: UInt32, path: String)?

  public init(make: @escaping SessionMaker, storeFor: @escaping (String) -> JournalStore = { FileJournalStore(path: $0) },
              log: @escaping (String) -> Void) {
    self.make = make; self.storeFor = storeFor; self.log = log
  }

  /// Start op -> the display id to capture: the virtual one when a fit runs, else nil (capture what was asked).
  /// The same size + serial on a new gen keeps the display (a gen restart is not a layout change).
  /// Start-op fields -> begin. A `fit` key that does not parse (limits missing, bad journal, ...) logs
  /// `rd2 fit refused reason=bad_fit` and runs no fit (a running one ends).
  /// RD2-g (p57 § 6.3.2, D2 decided by the owner): the one placement is .mirrorPhysical, so the Mac's own screens show
  /// the fitted desktop (the virtual display is main, the physical ones mirror it) and nothing moves to a hidden screen.
  public static let placement: FitPlacement = .mirrorPhysical

  public func begin(fields: [String: Any], locked: Bool) -> UInt32? {
    let req = FitRequest.from(fields)
    if req == nil, let f = fields["fit"], !(f is NSNull) {
      end(reason: "bad_fit"); log("rd2 fit refused reason=bad_fit"); return nil
    }
    return begin(req, locked: locked)
  }

  public func begin(_ req: FitRequest?, locked: Bool) -> UInt32? {
    guard let req else { end(reason: "no_fit"); return nil }
    guard let size = FitSize.compute(clientPtsW: req.ptsW, clientPtsH: req.ptsH, clientScale: req.scale,
                                     minShort: req.minShortEdgePt, maxLong: req.maxLongEdgePt, refreshHz: req.refreshHz) else {
      end(reason: "bad_size"); log("rd2 fit refused reason=bad_size"); return nil
    }
    if let a = active, a.size == size, a.serial == req.serial, a.path == req.journalPath, let id = session?.handle?.displayId {
      return id
    }
    end(reason: "resize")
    if locked { log("rd2 fit refused reason=locked"); return nil }   // never start a fit on a locked Mac
    let s = make(storeFor(req.journalPath))
    switch s.start(size: size, placement: Self.placement, serial: req.serial, locked: locked) {
    case .success(let id):
      session = s; active = (size, req.serial, req.journalPath)
      log("rd2 fit start id=\(id) \(size.ptsW)x\(size.ptsH) hidpi=\(size.hiDPI ? 1 : 0)")
      return id
    case .failure(let e):
      log("rd2 fit refused reason=\(e)")
      return nil
    }
  }

  /// Close the display, replay the journal, delete it. No-op without a fit.
  @discardableResult
  public func end(reason: String) -> Bool {
    guard let s = session else { return true }
    session = nil; active = nil
    let ok = s.stop()
    log(ok ? "rd2 restore ok reason=\(reason)" : "rd2 restore failed reason=\(reason) (journal kept for the watchdog)")
    return ok
  }
}

/// The watchdog pass (`hm-screen-stream --fit-restore <journal>`), run by the Bridge on helper exit and at Bridge
/// start. Returns the decision taken and whether the layout is back (or nothing needed doing).
public enum FitRestore {
  public enum Outcome: Equatable { case none, wait, restored, restoreFailed, discarded }

  public static func run(store: JournalStore, config: DisplayConfigurator, helperAlive: (Int32) -> Bool,
                         log: (String) -> Void) -> Outcome {
    var unreadable = false
    var j: LayoutJournal?
    do { j = try store.read() } catch { unreadable = true }
    let online = config.online().map(\.displayId)
    switch RestoreDecision.decide(journal: j, journalUnreadable: unreadable, helperAlive: helperAlive, online: online) {
    case .none: return .none
    case .wait: log("rd2 watchdog wait pid=\(j?.helperPid ?? 0)"); return .wait
    case .discard:
      store.delete(); log("rd2 journal discarded (unreadable or wrong version), layout unchanged"); return .discarded
    case .restore(let ops):
      guard config.commit(ops, scope: .session) else { log("rd2 restore failed (journal kept)"); return .restoreFailed }
      store.delete(); log("rd2 restore ok reason=watchdog"); return .restored
    }
  }
}
