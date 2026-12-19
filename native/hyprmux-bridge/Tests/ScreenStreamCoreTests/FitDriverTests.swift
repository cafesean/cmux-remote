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
    FitRequest(ptsW: w, ptsH: h, scale: scale, serial: serial, journalPath: path)
  }

  func makeDriver(factory: FakeFactory, config: FakeConfig, store: FakeStore, lines: @escaping (String) -> Void) -> FitDriver {
    FitDriver(make: { s in FitSession(factory: factory, config: config, store: s, pid: 42, now: { 1 }) },
              storeFor: { _ in store }, log: lines)
  }

  func testFitRequestParse() {
    let ok = FitRequest.from(["fit": ["ptsW": 1194, "ptsH": 834, "scale": 2, "serial": 3, "journal": "/x/j.json"]])
    XCTAssertEqual(ok, FitRequest(ptsW: 1194, ptsH: 834, scale: 2, serial: 3, journalPath: "/x/j.json"))
    XCTAssertNil(FitRequest.from([:]))
    XCTAssertNil(FitRequest.from(["fit": ["ptsW": 1194, "ptsH": 834, "journal": "relative.json"]]))
    XCTAssertNil(FitRequest.from(["fit": ["ptsW": 1194, "ptsH": 834, "journal": "/x", "serial": 0]]))
    XCTAssertEqual(FitRequest.from(["fit": ["ptsW": 10, "ptsH": 20, "journal": "/x"]])?.scale, 1)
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
