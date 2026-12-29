import XCTest
@testable import ScreenStreamCore

// RD2-b / RD2-c wiring. Mocks only (FakeFactory / FakeConfig / FakeStore from VirtualDisplayFitTests): no WindowServer.

final class AnyScopeConfig: DisplayConfigurator {
  var displays: [SavedDisplay]
  var commits: [([ConfigOp], ConfigScope)] = []
  var refuse = false
  init(_ d: [SavedDisplay]) { displays = d }
  func online() -> [SavedDisplay] { displays }
  func commit(_ ops: [ConfigOp], scope: ConfigScope) -> Bool { commits.append((ops, scope)); return !refuse }
}

final class FitDriverTests: XCTestCase {
  let builtIn = SavedDisplay(displayId: 1, originX: 0, originY: 0, ptsW: 1512, ptsH: 982)
  let path = "/example/state/rd2-journal.json"

  func req(_ w: Double = 1194, _ h: Double = 834, scale: Double = 2, serial: UInt32 = 7) -> FitRequest {
    FitRequest(ptsW: w, ptsH: h, scale: scale, serial: serial, journalPath: path,
               minShortEdgePt: 768, maxLongEdgePt: 3072, refreshHz: 60)
  }
  // Example limits as the Bridge sends them in the fit object (config/limits.js screenFit).
  let lim: [String: Any] = ["minShortEdgePt": 768, "maxLongEdgePt": 3072, "refreshHz": 60]
  func fit(_ f: [String: Any]) -> [String: Any] { ["fit": f.merging(lim) { a, _ in a }] }

  func makeDriver(factory: FakeFactory, config: FakeConfig, store: FakeStore, lines: @escaping (String) -> Void) -> FitDriver {
    FitDriver(make: { s in FitSession(factory: factory, config: config, store: s, pid: 42, now: { 1 }) },
              storeFor: { _ in store }, log: lines)
  }

  func testFitRequestParse() {
    let ok = FitRequest.from(fit(["ptsW": 1194, "ptsH": 834, "scale": 2, "serial": 3, "journal": "/x/j.json"]))
    XCTAssertEqual(ok, FitRequest(ptsW: 1194, ptsH: 834, scale: 2, serial: 3, journalPath: "/x/j.json",
                                  minShortEdgePt: 768, maxLongEdgePt: 3072, refreshHz: 60))
    XCTAssertNil(FitRequest.from([:]))
    XCTAssertNil(FitRequest.from(fit(["ptsW": 1194, "ptsH": 834, "journal": "relative.json"])))
    XCTAssertNil(FitRequest.from(fit(["ptsW": 1194, "ptsH": 834, "journal": "/x", "serial": 0])))
    XCTAssertEqual(FitRequest.from(fit(["ptsW": 10, "ptsH": 20, "journal": "/x"]))?.scale, 1)
  }

  func testFitWithoutLimitsRefused() {
    // Q3: the limits have one home (Bridge config/limits.js); a fit object missing any of them is no fit.
    let base: [String: Any] = ["ptsW": 1194, "ptsH": 834, "scale": 2, "serial": 3, "journal": "/x/j.json"]
    XCTAssertNil(FitRequest.from(["fit": base]))
    for k in ["minShortEdgePt", "maxLongEdgePt", "refreshHz"] {
      var l = lim; l.removeValue(forKey: k)
      XCTAssertNil(FitRequest.from(["fit": base.merging(l) { a, _ in a }]), "missing \(k)")
    }
    XCTAssertNil(FitRequest.from(["fit": base.merging(["minShortEdgePt": 4000, "maxLongEdgePt": 3072, "refreshHz": 60]) { a, _ in a }]))
    XCTAssertNil(FitRequest.from(["fit": base.merging(["minShortEdgePt": 768, "maxLongEdgePt": 3072, "refreshHz": 0]) { a, _ in a }]))
  }

  func testBeginFieldsBadFitLogsAndRunsNoFit() {
    let f = FakeFactory(), c = FakeConfig([builtIn]), s = FakeStore()
    var lines: [String] = []
    let d = makeDriver(factory: f, config: c, store: s) { lines.append($0) }
    XCTAssertNil(d.begin(fields: ["fit": ["ptsW": 1194, "ptsH": 834, "scale": 2, "serial": 3, "journal": path]], locked: false))
    XCTAssertTrue(f.made.isEmpty); XCTAssertTrue(s.writes.isEmpty)
    XCTAssertEqual(lines, ["rd2 fit refused reason=bad_fit"])
    lines = []
    XCTAssertNil(d.begin(fields: [:], locked: false), "no fit key = no fit, nothing logged")
    XCTAssertEqual(lines, [])
    XCTAssertEqual(d.begin(fields: fit(["ptsW": 1194, "ptsH": 834, "scale": 2, "serial": 3, "journal": path]), locked: false), 9_000)
    XCTAssertEqual(lines, ["rd2 fit start id=9000 1194x834 hidpi=1"])
    XCTAssertEqual(f.made.count, 1)
  }

  func testFitLockedFailsClosed() {
    XCTAssertTrue(fitLocked(nil), "no session dictionary = locked")
    XCTAssertFalse(fitLocked([:]), "key absent = unlocked")
    XCTAssertTrue(fitLocked(["CGSSessionScreenIsLocked": true]))
    XCTAssertTrue(fitLocked(["CGSSessionScreenIsLocked": NSNumber(value: 1)]))
    XCTAssertFalse(fitLocked(["CGSSessionScreenIsLocked": false]))
    XCTAssertTrue(fitLocked(["CGSSessionScreenIsLocked": "garbage"]), "unreadable value = locked")
  }

  func testBeginStartsFitAndLogs() {
    let f = FakeFactory(), c = FakeConfig([builtIn]), s = FakeStore()
    var lines: [String] = []
    let d = makeDriver(factory: f, config: c, store: s) { lines.append($0) }
    XCTAssertEqual(d.begin(req(), locked: false), 9_000)
    XCTAssertEqual(lines, ["rd2 fit start id=9000 1194x834 hidpi=1"])
    XCTAssertEqual(s.writes.first?.virtualId, 0, "journal written before the display exists")
    XCTAssertEqual(c.commits.count, 1)
  }

  func testBeginMirrorsThePhysicalDisplaysOntoTheVirtualOneAndEndUnmirrors() {
    // RD2-g (owner, D2 = mirrorPhysical): the Mac's own screens show the fitted desktop. The virtual display is main
    // (0,0) and every physical display mirrors it, so nothing moves to a hidden screen; end un-mirrors, main back at 0,0.
    let external = SavedDisplay(displayId: 2, originX: -1920, originY: -98, ptsW: 1920, ptsH: 1080)
    let f = FakeFactory(), c = FakeConfig([builtIn, external]), s = FakeStore()
    let d = makeDriver(factory: f, config: c, store: s) { _ in }
    XCTAssertEqual(d.begin(fields: fit(["ptsW": 1194, "ptsH": 834, "scale": 2, "serial": 3, "journal": path]), locked: false), 9_000)
    XCTAssertEqual(c.commits.first, [.origin(9_000, x: 0, y: 0), .mirror(1, of: 9_000), .mirror(2, of: 9_000)])
    XCTAssertTrue(d.end(reason: "stop"))
    XCTAssertEqual(c.commits.last, [.mirror(1, of: nil), .mirror(2, of: nil), .origin(1, x: 0, y: 0), .origin(2, x: -1920, y: -98)])
  }

  func testLockedNeverStarts() {
    let f = FakeFactory(), c = FakeConfig([builtIn]), s = FakeStore()
    var lines: [String] = []
    let d = makeDriver(factory: f, config: c, store: s) { lines.append($0) }
    XCTAssertNil(d.begin(req(), locked: true))
    XCTAssertTrue(f.made.isEmpty); XCTAssertTrue(s.writes.isEmpty); XCTAssertTrue(c.commits.isEmpty)
    XCTAssertEqual(lines, ["rd2 fit refused reason=locked"])
  }

  func testSameSizeNewGenKeepsDisplay() {
    let f = FakeFactory(), c = FakeConfig([builtIn]), s = FakeStore()
    let d = makeDriver(factory: f, config: c, store: s) { _ in }
    _ = d.begin(req(), locked: false)
    XCTAssertEqual(d.begin(req(), locked: true), 9_000, "a gen restart (even once locked) keeps the running display")
    XCTAssertEqual(f.made.count, 1)
  }

  func testResizeRestoresThenRecreates() {
    let f = FakeFactory(), c = FakeConfig([builtIn]), s = FakeStore()
    var lines: [String] = []
    let d = makeDriver(factory: f, config: c, store: s) { lines.append($0) }
    _ = d.begin(req(), locked: false)
    _ = d.begin(req(834, 1194), locked: false)
    XCTAssertEqual(f.made.count, 2); XCTAssertEqual(f.made[0].closed, 1)
    XCTAssertEqual(lines[1], "rd2 restore ok reason=resize")
  }

  func testStartWithoutFitEndsRunningFit() {
    let f = FakeFactory(), c = FakeConfig([builtIn]), s = FakeStore()
    var lines: [String] = []
    let d = makeDriver(factory: f, config: c, store: s) { lines.append($0) }
    _ = d.begin(req(), locked: false)
    XCTAssertNil(d.begin(nil, locked: false))
    XCTAssertEqual(lines.last, "rd2 restore ok reason=no_fit")
    XCTAssertNil(s.saved, "journal deleted after a good restore")
  }

  func testEndStopsCleanlyAndIsIdempotent() {
    let f = FakeFactory(), c = FakeConfig([builtIn]), s = FakeStore()
    var lines: [String] = []
    let d = makeDriver(factory: f, config: c, store: s) { lines.append($0) }
    _ = d.begin(req(), locked: false)
    XCTAssertTrue(d.end(reason: "sigterm"))
    XCTAssertTrue(d.end(reason: "eof"))
    XCTAssertEqual(lines.filter { $0.hasPrefix("rd2 restore") }, ["rd2 restore ok reason=sigterm"])
    XCTAssertEqual(f.made[0].closed, 1)
  }

  func testFailedRestoreKeepsJournal() {
    let f = FakeFactory(), c = FakeConfig([builtIn]), s = FakeStore()
    var lines: [String] = []
    let d = makeDriver(factory: f, config: c, store: s) { lines.append($0) }
    _ = d.begin(req(), locked: false)
    c.refuseCommit = true
    XCTAssertFalse(d.end(reason: "stop"))
    XCTAssertNotNil(s.saved)
    XCTAssertTrue(lines.last!.hasPrefix("rd2 restore failed"))
  }

  func testBadSizeRefused() {
    let f = FakeFactory(), c = FakeConfig([builtIn]), s = FakeStore()
    var lines: [String] = []
    let d = makeDriver(factory: f, config: c, store: s) { lines.append($0) }
    XCTAssertNil(d.begin(req(0, 834), locked: false))
    XCTAssertEqual(lines, ["rd2 fit refused reason=bad_size"])
  }

  // MARK: watchdog pass

  func journal(pid: Int32 = 42, virtualId: UInt32 = 9_000) -> LayoutJournal {
    LayoutJournal(displays: [builtIn], virtualId: virtualId, helperPid: pid, savedAtMs: 1)
  }

  func testWatchdogNoJournal() {
    XCTAssertEqual(FitRestore.run(store: FakeStore(), config: AnyScopeConfig([builtIn]), helperAlive: { _ in false }, log: { _ in }), .none)
  }

  func testWatchdogWaitsForLiveOwner() {
    let s = FakeStore(); s.saved = journal()
    var v = builtIn; v.displayId = 9_000
    let c = AnyScopeConfig([builtIn, v])
    XCTAssertEqual(FitRestore.run(store: s, config: c, helperAlive: { $0 == 42 }, log: { _ in }), .wait)
    XCTAssertNotNil(s.saved); XCTAssertTrue(c.commits.isEmpty)
  }

  func testWatchdogRestoresWhenOwnerGone() {
    let s = FakeStore(); s.saved = journal()
    var moved = builtIn; moved.originX = 1194
    let c = AnyScopeConfig([moved])
    var lines: [String] = []
    XCTAssertEqual(FitRestore.run(store: s, config: c, helperAlive: { _ in false }, log: { lines.append($0) }), .restored)
    XCTAssertNil(s.saved)
    XCTAssertEqual(c.commits.first?.0, [.mirror(1, of: nil), .origin(1, x: 0, y: 0)])
    XCTAssertEqual(lines, ["rd2 restore ok reason=watchdog"])
  }

  func testWatchdogRestoreFailedKeepsJournal() {
    let s = FakeStore(); s.saved = journal()
    let c = AnyScopeConfig([builtIn]); c.refuse = true
    XCTAssertEqual(FitRestore.run(store: s, config: c, helperAlive: { _ in false }, log: { _ in }), .restoreFailed)
    XCTAssertNotNil(s.saved)
  }

  func testWatchdogDiscardsUnreadable() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("rd2-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let p = dir.appendingPathComponent("j.json").path
    try Data("not json".utf8).write(to: URL(fileURLWithPath: p))
    let c = AnyScopeConfig([builtIn])
    var lines: [String] = []
    XCTAssertEqual(FitRestore.run(store: FileJournalStore(path: p), config: c, helperAlive: { _ in false }, log: { lines.append($0) }), .discarded)
    XCTAssertFalse(FileManager.default.fileExists(atPath: p))
    XCTAssertTrue(c.commits.isEmpty, "unreadable journal changes nothing")
    XCTAssertEqual(lines.count, 1)
  }

  func testFileJournalRoundTrip() throws {
    let p = FileManager.default.temporaryDirectory.appendingPathComponent("rd2-\(UUID().uuidString).json").path
    let st = FileJournalStore(path: p)
    XCTAssertNil(try st.read())
    try st.write(journal())
    XCTAssertEqual(try st.read(), journal())
    st.delete()
    XCTAssertNil(try st.read())
  }
}
