import XCTest
@testable import BridgeCore

/// HMX23-05 (HMX-199): stale LaunchServices registrations of the Bridge are found by bundle id in an lsregister dump
/// and unregistered once per version. Example paths only.
final class LaunchServicesCleanup05Tests: XCTestCase {
  let running = "/Applications/HyprMux Bridge.app"
  let sep = String(repeating: "-", count: 80)

  func record(path: String, id: String, name: String = "HyprMux Bridge", ref: String = "0xa1b2") -> String {
    """
    bundle id:                  \(name) (0x1234)
    path:                       \(path) (\(ref))
    directory:                  ~
    name:                       \(name)
    identifier:                 \(id)
    version:                    0.6.0 ({length = 32, bytes = 0x00000000 })
    infoDictionary:             3 values (1 (0x1))
                                {
                                    CFBundleIdentifier = "\(id)";
                                    CFBundleName = "\(name)";
                                }
    """
  }

  var dump: String {
    [
      "Checking data integrity...\n...done.",
      record(path: running, id: "com.hyprmux.bridge"),
      record(path: "/Users/example/.Trash/HyprMux Bridge.app", id: "com.hyprmux.bridge"),
      record(path: "/Users/example/.Trash/HyprMux Bridge 2.app", id: "com.hyprmux.bridge", ref: "0xbc60"),
      // Same name, other bundle id: never matched by name alone.
      record(path: "/Users/example/Downloads/HyprMux Bridge.app", id: "com.example.other"),
      // A record that mentions the id only inside its info dictionary / claims.
      "claim id:                   com.hyprmux.bridge (0xa6b8)\nbundle:                     HyprMux Bridge (0xb4a8)",
      record(path: "/private/tmp/example/scratch/HyprMux Bridge.app", id: "com.hyprmux.bridge"),
      // Nested inside the running bundle: never unregistered.
      record(path: running + "/Contents/Helpers/Helper.app", id: "com.hyprmux.bridge"),
    ].joined(separator: "\n" + sep + "\n") + "\n"
  }

  func testParserPicksOnlyBridgeRecordsExceptRunning() {
    XCTAssertEqual(LSRegister.bundlePaths(inDump: dump, bundleID: "com.hyprmux.bridge", excluding: running), [
      "/Users/example/.Trash/HyprMux Bridge.app",
      "/Users/example/.Trash/HyprMux Bridge 2.app",
      "/private/tmp/example/scratch/HyprMux Bridge.app",
    ])
    XCTAssertEqual(LSRegister.bundlePaths(inDump: dump, bundleID: "com.hyprmux.bridge", excluding: running + "/"),
                   LSRegister.bundlePaths(inDump: dump, bundleID: "com.hyprmux.bridge", excluding: running))
    XCTAssertEqual(LSRegister.bundlePaths(inDump: "", bundleID: "com.hyprmux.bridge", excluding: running), [])
  }

  func testStripRefKeepsParensInNames() {
    XCTAssertEqual(LSRegister.stripRef("/Applications/X.app (0xcc60)"), "/Applications/X.app")
    XCTAssertEqual(LSRegister.stripRef("/Applications/X (old).app"), "/Applications/X (old).app")
  }

  func testEnvironmentIsAllowListed() {
    let env = LSRegister.environment(["HOME": "/Users/example", "SERVER_TOKEN": "x", "DYLD_INSERT_LIBRARIES": "y", "PATH": "/evil"])
    XCTAssertEqual(env["HOME"], "/Users/example")
    XCTAssertNil(env["SERVER_TOKEN"]); XCTAssertNil(env["DYLD_INSERT_LIBRARIES"])
    XCTAssertEqual(env["PATH"], "/usr/bin:/bin:/usr/sbin:/sbin")
    XCTAssertTrue(LSRegister.tool.hasPrefix("/System/"))
  }

  final class FakeLS: LSRegisterIO {
    var text: String?
    var unregistered: [String] = []
    var failPath: String?
    init(_ text: String?) { self.text = text }
    func dump() -> String? { text }
    func unregister(_ path: String) -> Bool { unregistered.append(path); return path != failPath }
    func register(_ path: String) -> Bool { true }
  }

  func marker() -> String {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ls05-\(UUID().uuidString)")
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
    return dir.appendingPathComponent("ls-cleanup-version").path
  }

  func testCleanupRunsOncePerVersionAndUnregistersOnly() {
    let m = marker(), ls = FakeLS(dump)
    var logged: [String] = []
    func make(_ v: String) -> LaunchServicesCleanup {
      LaunchServicesCleanup(io: ls, bundleID: "com.hyprmux.bridge", running: running, version: v, markerPath: m,
                            log: { e, f in logged.append(e + " " + (f.first?.1 ?? "")) })
    }
    XCTAssertEqual(make("0.6.8").runIfNewVersion()?.count, 3)
    XCTAssertEqual(ls.unregistered.count, 3)
    XCTAssertFalse(ls.unregistered.contains(running))
    XCTAssertNil(make("0.6.8").runIfNewVersion())
    XCTAssertEqual(ls.unregistered.count, 3)
    XCTAssertEqual(make("0.6.9").runIfNewVersion()?.count, 3)
    XCTAssertEqual(logged, ["ls-cleanup ok", "ls-cleanup ok"])
  }

  func testDumpFailureWritesNoMarkerAndPartialIsLogged() {
    let m = marker(), ls = FakeLS(nil)
    var logged: [String] = []
    let c = LaunchServicesCleanup(io: ls, bundleID: "com.hyprmux.bridge", running: running, version: "0.6.8", markerPath: m,
                                  log: { e, f in logged.append(e + " " + (f.first?.1 ?? "")) })
    XCTAssertNil(c.runIfNewVersion())
    XCTAssertFalse(c.alreadyRan)
    ls.text = dump; ls.failPath = "/Users/example/.Trash/HyprMux Bridge.app"
    XCTAssertEqual(c.runIfNewVersion()?.count, 2)
    XCTAssertTrue(c.alreadyRan)
    XCTAssertEqual(logged, ["ls-cleanup dump_failed", "ls-cleanup partial"])
  }
}
