import XCTest
@testable import ScreenStreamCore

// RD-2 layout model. Mocks only: nothing here talks to the WindowServer.

final class FakeHandle: VirtualDisplayHandle {
  let displayId: UInt32
  var closed = 0
  init(_ id: UInt32) { displayId = id }
  func close() { closed += 1 }
}

final class FakeFactory: VirtualDisplayFactory {
  var isAvailable = true, refuse = false
  var made: [FakeHandle] = []
  var onCreate: (UInt32) -> Void = { _ in }
  func available() -> Bool { isAvailable }
  func create(name: String, serial: UInt32, size: FitSize) -> VirtualDisplayHandle? {
    if refuse { return nil }
    let h = FakeHandle(9_000); made.append(h); onCreate(h.displayId); return h
  }
}

final class FakeConfig: DisplayConfigurator {
  var displays: [SavedDisplay]
  var commits: [[ConfigOp]] = []
  var refuseCommit = false
  init(_ d: [SavedDisplay]) { displays = d }
  func online() -> [SavedDisplay] { displays }
  func commit(_ ops: [ConfigOp], scope: ConfigScope) -> Bool {
    XCTAssertEqual(scope, .appOnly)
    commits.append(ops)
    return !refuseCommit
  }
}

final class FakeStore: JournalStore {
  var saved: LayoutJournal?
  var writes: [LayoutJournal] = []
  var failWrite = false
  func write(_ j: LayoutJournal) throws { if failWrite { throw NSError(domain: "t", code: 1) }; saved = j; writes.append(j) }
  func read() throws -> LayoutJournal? { saved }
  func delete() { saved = nil }
}

final class VirtualDisplayFitTests: XCTestCase {
  // Built-in 1512x982 main + external 1920x1080 left of it, and a third display mirroring the built-in.
  let builtIn = SavedDisplay(displayId: 1, originX: 0, originY: 0, ptsW: 1512, ptsH: 982)
  let external = SavedDisplay(displayId: 2, originX: -1920, originY: -98, ptsW: 1920, ptsH: 1080)
  let mirror = SavedDisplay(displayId: 3, originX: 0, originY: 0, ptsW: 1512, ptsH: 982, mirrorOf: 1)
  let ipad = FitSize(ptsW: 1194, ptsH: 834, hiDPI: true, refreshHz: 60)
  // Example limits as the Bridge sends them (config/limits.js screenFit is the one home).
  func size(_ w: Double, _ h: Double, _ sc: Double, minShort: Int = 768, maxLong: Int = 3072, hz: Double = 60) -> FitSize? {
    FitSize.compute(clientPtsW: w, clientPtsH: h, clientScale: sc, minShort: minShort, maxLong: maxLong, refreshHz: hz)
  }

  // MARK: size

  func testIPadPointsKeptAndHiDPI() {
    XCTAssertEqual(size(1194, 834, 2), FitSize(ptsW: 1194, ptsH: 834, hiDPI: true, refreshHz: 60))
    XCTAssertEqual(ipad.pxW, 2388)
  }

  func testPhonePortraitScaledUpToMinShortEdgeAspectKept() {
    let s = size(393, 852, 3)!
    XCTAssertEqual(s.ptsW, 768)
    XCTAssertEqual(s.ptsH, 1664)   // 852 * 768/393 = 1665.0 -> even
    XCTAssertTrue(s.hiDPI)
  }

  func testHugeRequestCappedEvenSizes() {
    let s = size(7001, 3001, 1)!
    XCTAssertEqual(s.ptsW, 3072)
    XCTAssertEqual(s.ptsH % 2, 0)
    XCTAssertFalse(s.hiDPI)
  }

  func testBadRequestsRefused() {
    XCTAssertNil(size(0, 800, 2))
    XCTAssertNil(size(.nan, 800, 2))
    XCTAssertNil(size(800, -1, 2))
    XCTAssertNil(size(800, 600, 2, minShort: 2000, maxLong: 1000), "min short over max long")
    XCTAssertNil(size(800, 600, 2, hz: 0))
  }

  func testLimitsFromTheRequestShapeTheSize() {
    // Q3: the Bridge's numbers, not a Swift constant, decide the size and the refresh rate.
    let s = size(393, 852, 3, minShort: 600, maxLong: 1000, hz: 30)!
    XCTAssertEqual(s.ptsW, 460)    // 393 * 600/393 = 600 short -> 852*600/393 = 1300.8 long -> capped to 1000: 393*1000/852 = 461.3 -> even 460
    XCTAssertEqual(s.ptsH, 1000)
    XCTAssertEqual(s.refreshHz, 30)
  }

  // MARK: plans

  func testVirtualMainMovesPhysicalBlockRightKeepingArrangement() {
    let ops = FitPlan.apply(saved: [builtIn, external], virtualId: 9_000, virtual: ipad, placement: .virtualMain)
    XCTAssertEqual(ops, [
      .origin(9_000, x: 0, y: 0),
      .origin(1, x: 3114, y: 98),   // relative offset to external kept (1920 right, 98 down)
      .origin(2, x: 1194, y: 0),
    ])
  }

  func testMirrorPhysicalSkipsDisplaysAlreadyMirroring() {
    let ops = FitPlan.apply(saved: [builtIn, mirror], virtualId: 9_000, virtual: ipad, placement: .mirrorPhysical)
    XCTAssertEqual(ops, [.origin(9_000, x: 0, y: 0), .mirror(1, of: 9_000)])
  }

  func testRestorePutsMainBackAndMirrorsBack() {
    let ops = FitPlan.restore(saved: [builtIn, external, mirror], online: [1, 2, 3])
    XCTAssertEqual(ops, [
      .mirror(1, of: nil), .mirror(2, of: nil), .mirror(3, of: 1),
      .origin(1, x: 0, y: 0), .origin(2, x: -1920, y: -98),
    ])
  }

  func testRestoreSkipsDisplaysUnpluggedDuringSession() {
    let ops = FitPlan.restore(saved: [builtIn, external, mirror], online: [1, 3])
    XCTAssertEqual(ops, [.mirror(1, of: nil), .mirror(3, of: 1), .origin(1, x: 0, y: 0)])
  }

  func testApplyThenRestoreRoundTrip() {
    var layout: [UInt32: (Int32, Int32)] = [1: (0, 0), 2: (-1920, -98), 9_000: (0, 0)]
    func run(_ ops: [ConfigOp]) { for case let .origin(id, x, y) in ops { layout[id] = (x, y) } }
    run(FitPlan.apply(saved: [builtIn, external], virtualId: 9_000, virtual: ipad, placement: .virtualMain))
    XCTAssertEqual(layout[9_000]!.0, 0)
    XCTAssertNotEqual(layout[1]!.0, 0)
    run(FitPlan.restore(saved: [builtIn, external], online: [1, 2]))
    XCTAssertTrue(layout[1]! == (0, 0) && layout[2]! == (-1920, -98))
  }

  // MARK: session lifecycle

  func make(_ d: [SavedDisplay]) -> (FitSession, FakeFactory, FakeConfig, FakeStore) {
    let f = FakeFactory(), c = FakeConfig(d), s = FakeStore()
    return (FitSession(factory: f, config: c, store: s, pid: 4242, now: { 1_000 }), f, c, s)
  }

  func testJournalWrittenBeforeDisplayCreatedOrLayoutChanged() {
    let (sess, f, c, s) = make([builtIn, external])
    f.onCreate = { _ in
      XCTAssertEqual(s.writes.count, 1, "layout must be on disk before the display exists")
      XCTAssertTrue(c.commits.isEmpty)
    }
    XCTAssertEqual(sess.start(size: ipad, placement: .virtualMain, serial: 7, locked: false), .success(9_000))
    XCTAssertEqual(s.saved?.virtualId, 9_000)
    XCTAssertEqual(s.saved?.displays, [builtIn, external])
    XCTAssertEqual(c.commits.count, 1)
  }

  func testStopRestoresReleasesAndDeletesJournal() {
    let (sess, f, c, s) = make([builtIn, external])
    _ = sess.start(size: ipad, placement: .virtualMain, serial: 7, locked: false)
    c.displays.append(SavedDisplay(displayId: 9_000, originX: 0, originY: 0, ptsW: 1194, ptsH: 834))
    XCTAssertTrue(sess.stop())
    XCTAssertEqual(f.made[0].closed, 1)
    XCTAssertEqual(c.commits.last, FitPlan.restore(saved: [builtIn, external], online: [1, 2]))
    XCTAssertNil(s.saved)
    XCTAssertTrue(sess.stop(), "second stop is a no-op")
    XCTAssertEqual(f.made[0].closed, 1)
  }

  func testFailedRestoreKeepsJournalForWatchdog() {
    let (sess, _, c, s) = make([builtIn])
    _ = sess.start(size: ipad, placement: .virtualMain, serial: 7, locked: false)
    c.refuseCommit = true
    XCTAssertFalse(sess.stop())
    XCTAssertNotNil(s.saved)
  }

  func testLockedOrUnavailableChangesNothing() {
    let (sess, f, c, s) = make([builtIn])
    XCTAssertEqual(sess.start(size: ipad, placement: .virtualMain, serial: 7, locked: true), .failure(.locked))
    f.isAvailable = false
    XCTAssertEqual(sess.start(size: ipad, placement: .virtualMain, serial: 7, locked: false), .failure(.unavailable))
    XCTAssertTrue(f.made.isEmpty && c.commits.isEmpty && s.writes.isEmpty)
  }

  func testJournalWriteFailureCreatesNothing() {
    let (sess, f, _, s) = make([builtIn])
    s.failWrite = true
    XCTAssertEqual(sess.start(size: ipad, placement: .virtualMain, serial: 7, locked: false), .failure(.journalWrite))
    XCTAssertTrue(f.made.isEmpty)
  }

  func testRefusedPlacementReleasesDisplayAndRestores() {
    let (sess, f, c, s) = make([builtIn])
    c.refuseCommit = true
    XCTAssertEqual(sess.start(size: ipad, placement: .virtualMain, serial: 7, locked: false), .failure(.placeRefused))
    XCTAssertEqual(f.made[0].closed, 1)
    XCTAssertNil(sess.handle)
    XCTAssertNotNil(s.saved, "restore refused too: journal kept for the watchdog")
  }

  func testRefusedCreateDeletesJournal() {
    let (sess, f, _, s) = make([builtIn])
    f.refuse = true
    XCTAssertEqual(sess.start(size: ipad, placement: .virtualMain, serial: 7, locked: false), .failure(.createRefused))
    XCTAssertNil(s.saved)
  }

  // MARK: watchdog (helper killed mid-session, Bridge restart)

  func journal(pid: Int32 = 4242) -> LayoutJournal {
    LayoutJournal(displays: [builtIn, external], virtualId: 9_000, helperPid: pid, savedAtMs: 1)
  }

  func testWatchdogRestoresAfterHelperKilled() {
    // Helper SIGKILLed: pid gone, WindowServer already removed the virtual display.
    let d = RestoreDecision.decide(journal: journal(), journalUnreadable: false, helperAlive: { _ in false }, online: [1, 2])
    XCTAssertEqual(d, .restore(FitPlan.restore(saved: [builtIn, external], online: [1, 2])))
  }

  func testWatchdogWaitsWhileOwnerAlive() {
    let d = RestoreDecision.decide(journal: journal(), journalUnreadable: false, helperAlive: { $0 == 4242 }, online: [1, 2, 9_000])
    XCTAssertEqual(d, .wait)
  }

  func testWatchdogAtBridgeStartWithRecycledPidStillRestores() {
    // pid alive (reused by another process) but the virtual display is gone: not ours, restore.
    let d = RestoreDecision.decide(journal: journal(), journalUnreadable: false, helperAlive: { _ in true }, online: [1, 2])
    guard case .restore = d else { return XCTFail("expected restore, got \(d)") }
  }

  func testWatchdogUnreadableJournalChangesNothing() {
    XCTAssertEqual(RestoreDecision.decide(journal: nil, journalUnreadable: true, helperAlive: { _ in false }, online: [1]), .discard)
    var old = journal(); old.v = 0
    XCTAssertEqual(RestoreDecision.decide(journal: old, journalUnreadable: false, helperAlive: { _ in false }, online: [1]), .discard)
    XCTAssertEqual(RestoreDecision.decide(journal: nil, journalUnreadable: false, helperAlive: { _ in false }, online: [1]), .none)
  }

  func testJournalRoundTripsAsJSON() throws {
    let j = journal()
    let back = try JSONDecoder().decode(LayoutJournal.self, from: JSONEncoder().encode(j))
    XCTAssertEqual(back, j)
  }
}
