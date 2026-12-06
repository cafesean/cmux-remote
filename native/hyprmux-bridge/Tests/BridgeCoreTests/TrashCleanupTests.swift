import XCTest
@testable import BridgeCore

/// Trashed Bridge copies (one per replace install) are deleted after a clean start of the installed bundle: only
/// app bundles in the Trash with the Bridge bundle id, never the installed bundle, never a bundle a live process
/// runs from. In-memory IO only: the real Trash is never touched. Example paths only.
final class TrashCleanupTests: XCTestCase {
  let trash = "/Users/example/.Trash"
  let installed = "/Applications/HyprMux Bridge.app"
  let id = "com.hyprmux.bridge"

  final class FakeTrashIO: TrashCleanupIO {
    var items: [String]?
    var ids: [String: String] = [:]
    var executables: [String]? = []
    var failRemove: Set<String> = []
    var removed: [String] = []
    init(items: [String]?) { self.items = items }
    func trashItems(in dir: String) -> [String]? { items }
    func bundleIdentifier(_ path: String) -> String? { ids[path] }
    func runningExecutables() -> [String]? { executables }
    func remove(_ path: String) -> Bool {
      if failRemove.contains(path) { return false }
      removed.append(path); items?.removeAll { $0 == path }
      return true
    }
  }

  var logged: [(String, [(String, String?)])] = []

  func cleanup(_ io: FakeTrashIO, extra: [String] = []) -> TrashCleanup {
    TrashCleanup(io: io, bundleID: id, trashDir: trash, installedPath: installed, extraPaths: extra,
                 log: { self.logged.append(($0, $1)) })
  }

  func field(_ k: String) -> String? { logged.last?.1.first { $0.0 == k }?.1 ?? nil }

  func fixture() -> FakeTrashIO {
    let io = FakeTrashIO(items: [
      "\(trash)/HyprMux Bridge 0.6.0 10.01.02.app",
      "\(trash)/HyprMux Bridge 0.6.1 11.02.03.app",
      "\(trash)/HyprMux Bridge 0.6.2 12.03.04.app",
      "\(trash)/Other.app",
      "\(trash)/notes.txt",
      "\(trash)/HyprMux Bridge copy",
    ])
    io.ids = [
      "\(trash)/HyprMux Bridge 0.6.0 10.01.02.app": id,
      "\(trash)/HyprMux Bridge 0.6.1 11.02.03.app": id,
      "\(trash)/HyprMux Bridge 0.6.2 12.03.04.app": id,
      "\(trash)/Other.app": "com.example.other",
      "\(trash)/HyprMux Bridge copy": id,
    ]
    return io
  }

  func testRemovesOnlyTrashedBridgeBundlesAfterCleanStart() {
    let io = fixture()
    let r = cleanup(io).run(cleanStart: true)
    XCTAssertEqual(Set(io.removed), [
      "\(trash)/HyprMux Bridge 0.6.0 10.01.02.app",
      "\(trash)/HyprMux Bridge 0.6.1 11.02.03.app",
      "\(trash)/HyprMux Bridge 0.6.2 12.03.04.app",
    ])
    XCTAssertEqual(r?.removed, 3); XCTAssertEqual(r?.kept, 0)
    XCTAssertEqual(logged.count, 1)
    XCTAssertEqual(logged.last?.0, "trash-cleanup")
    XCTAssertEqual(field("result"), "ok"); XCTAssertEqual(field("removed"), "3"); XCTAssertEqual(field("kept"), "0")
    // Counts only, no paths.
    XCTAssertFalse(logged.last!.1.contains { ($0.1 ?? "").contains("/") })
  }

  func testDeletesNothingWithoutCleanStart() {
    let io = fixture()
    XCTAssertNil(cleanup(io).run(cleanStart: false))
    XCTAssertEqual(io.removed, [])
    XCTAssertTrue(logged.isEmpty)
  }

  func testKeepsBundleALiveProcessRunsFrom() {
    let io = fixture()
    io.executables = ["/usr/bin/true", "\(trash)/HyprMux Bridge 0.6.1 11.02.03.app/Contents/MacOS/HyprMuxBridge",
                      installed + "/Contents/MacOS/HyprMuxBridge"]
    let r = cleanup(io).run(cleanStart: true)
    XCTAssertFalse(io.removed.contains("\(trash)/HyprMux Bridge 0.6.1 11.02.03.app"))
    XCTAssertEqual(r?.removed, 2); XCTAssertEqual(r?.kept, 1)
    XCTAssertEqual(field("result"), "ok"); XCTAssertEqual(field("kept"), "1")
  }

  func testUnknownProcessListDeletesNothing() {
    let io = fixture()
    io.executables = nil
    let r = cleanup(io).run(cleanStart: true)
    XCTAssertEqual(io.removed, [])
    XCTAssertEqual(r?.removed, 0); XCTAssertEqual(r?.kept, 3)
    XCTAssertEqual(field("result"), "partial")
  }

  func testNeverRemovesInstalledBundleOrPathsOutsideTrash() {
    let io = fixture()
    io.ids[installed] = id
    io.ids["/private/tmp/example/HyprMux Bridge.app"] = id
    let r = cleanup(io, extra: [installed, "/private/tmp/example/HyprMux Bridge.app",
                                "\(trash)/../Desktop/HyprMux Bridge.app"]).run(cleanStart: true)
    XCTAssertFalse(io.removed.contains(installed))
    XCTAssertTrue(io.removed.allSatisfy { $0.hasPrefix(trash + "/") && !$0.contains("/../") })
    XCTAssertEqual(r?.removed, 3)
  }

  func testInstalledBundleInsideTrashIsKept() {
    let io = fixture()
    let c = TrashCleanup(io: io, bundleID: id, trashDir: trash,
                         installedPath: "\(trash)/HyprMux Bridge 0.6.2 12.03.04.app", log: { _, _ in })
    XCTAssertEqual(c.run(cleanStart: true)?.kept, 1)
    XCTAssertFalse(io.removed.contains("\(trash)/HyprMux Bridge 0.6.2 12.03.04.app"))
  }

  func testExtraPathsFromLaunchServicesAreUsedWhenTrashUnreadable() {
    let io = fixture()
    io.items = nil
    let r = cleanup(io, extra: ["\(trash)/HyprMux Bridge 0.6.0 10.01.02.app"]).run(cleanStart: true)
    XCTAssertEqual(io.removed, ["\(trash)/HyprMux Bridge 0.6.0 10.01.02.app"])
    XCTAssertEqual(r?.removed, 1)
    // The Trash itself could not be listed: some copies may remain.
    XCTAssertEqual(field("result"), "partial")
  }

  func testFailedRemoveIsPartialAndKept() {
    let io = fixture()
    io.failRemove = ["\(trash)/HyprMux Bridge 0.6.0 10.01.02.app"]
    let r = cleanup(io, extra: ["\(trash)/HyprMux Bridge 0.6.1 11.02.03.app"]).run(cleanStart: true)
    XCTAssertEqual(r?.removed, 2); XCTAssertEqual(r?.kept, 1)
    XCTAssertEqual(field("result"), "partial"); XCTAssertEqual(field("removed"), "2"); XCTAssertEqual(field("kept"), "1")
  }

  func testCleanStartNeedsInstalledBundleOfRecord() {
    XCTAssertTrue(TrashCleanup.isCleanStart(staleAtLaunch: false, installedPresent: true, outcome: .healthy))
    XCTAssertTrue(TrashCleanup.isCleanStart(staleAtLaunch: false, installedPresent: true, outcome: .reregistered))
    XCTAssertFalse(TrashCleanup.isCleanStart(staleAtLaunch: true, installedPresent: true, outcome: .healthy))
    XCTAssertFalse(TrashCleanup.isCleanStart(staleAtLaunch: false, installedPresent: false, outcome: .healthy))
    XCTAssertFalse(TrashCleanup.isCleanStart(staleAtLaunch: false, installedPresent: true, outcome: .updateDidNotStart))
    XCTAssertFalse(TrashCleanup.isCleanStart(staleAtLaunch: false, installedPresent: true, outcome: .failed("x")))
    XCTAssertFalse(TrashCleanup.isCleanStart(staleAtLaunch: false, installedPresent: true, outcome: .blockedByLegacy(["a"])))
    XCTAssertFalse(TrashCleanup.isCleanStart(staleAtLaunch: false, installedPresent: true, outcome: nil))
  }
}
