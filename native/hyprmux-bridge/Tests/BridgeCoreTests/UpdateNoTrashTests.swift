import XCTest
@testable import BridgeCore

/// The updater never puts a Bridge bundle in the Trash (macOS re-registers trashed bundles, so Spotlight listed one
/// Bridge per past update). The old bundle is renamed aside to a non-.app name, the new one moved into place, then
/// the old one deleted. Owner decision: the Bridge deletes its old copies after a clean update.
final class UpdateNoTrashTests: XCTestCase {
  typealias FakeIO = UpdateInstall23Tests.FakeIO
  let sha = String(repeating: "ab", count: 32)
  let dest = URL(fileURLWithPath: "/Applications/HyprMux Bridge.app")
  let aside = "/Applications/.HyprMux Bridge.app.old"
  var offer: UpdateOffer { UpdateOffer(version: "9.9.9", url: URL(string: "https://example.test/HyprMuxBridge.dmg")!, sha256: sha) }

  func io() -> FakeIO {
    let f = FakeIO(files: [dest.path], digest: sha)
    f.team = [dest.path: "TEAMEXAMPLE", "/Volumes/m/HyprMux Bridge.app": "TEAMEXAMPLE"]
    f.version = [dest.path: "0.6.4", "/Volumes/m/HyprMux Bridge.app": "9.9.9"]
    return f
  }

  func oldBundleLines(_ logged: [(String, [(String, String?)])]) -> [[(String, String?)]] {
    logged.filter { $0.0 == "update-old-bundle" }.map(\.1)
  }

  func testUpdateRemovesOldBundleAndNothingGoesToTrash() {
    let f = io()
    var logged: [(String, [(String, String?)])] = []
    XCTAssertEqual(UpdateInstaller(io: f, running: dest, destination: dest, log: { logged.append(($0, $1)) }).install(offer), .success(dest))
    XCTAssertEqual(f.version[dest.path], "9.9.9")
    XCTAssertFalse(f.files.contains(aside))
    XCTAssertFalse(f.files.contains { $0.contains(".Trash") })
    XCTAssertFalse(f.log.contains { $0.lowercased().contains("trash") })
    // Order: old renamed aside, new moved in, then the aside deleted. The installed bundle is never removed.
    let i = { (s: String) in f.log.firstIndex(of: s)! }
    XCTAssertLessThan(i("move HyprMux Bridge.app"), i("move .HyprMux Bridge.app.update"))
    XCTAssertLessThan(i("move .HyprMux Bridge.app.update"), f.log.lastIndex(of: "remove .HyprMux Bridge.app.old")!)
    XCTAssertFalse(f.log.contains("remove HyprMux Bridge.app"))
    let lines = oldBundleLines(logged)
    XCTAssertEqual(lines.count, 1)
    XCTAssertEqual(lines[0].first?.0, "result"); XCTAssertEqual(lines[0].first?.1, "removed")
    // Counts/words only: no paths in the log line.
    XCTAssertFalse(lines[0].contains { ($0.1 ?? "").contains("/") })
  }

  func testOldCopyOutsideApplicationsIsRemovedToo() {
    let f = io()
    let elsewhere = URL(fileURLWithPath: "/Users/x/Downloads/HyprMux Bridge.app")
    f.files.insert(elsewhere.path); f.team[elsewhere.path] = "TEAMEXAMPLE"
    var logged: [(String, [(String, String?)])] = []
    XCTAssertEqual(UpdateInstaller(io: f, running: elsewhere, destination: dest, log: { logged.append(($0, $1)) }).install(offer), .success(dest))
    XCTAssertEqual(f.files.filter { $0.contains("HyprMux Bridge") && !$0.hasPrefix("/Volumes") && !$0.hasPrefix("/tmp") }, [dest.path])
    XCTAssertEqual(oldBundleLines(logged).first?.first?.1, "removed")
  }

  func testUndeletableOldBundleStaysRenamedNotAsApp() {
    let f = io(); f.failRemove = true
    var logged: [(String, [(String, String?)])] = []
    XCTAssertEqual(UpdateInstaller(io: f, running: dest, destination: dest, log: { logged.append(($0, $1)) }).install(offer), .success(dest))
    XCTAssertEqual(f.version[dest.path], "9.9.9")
    // Left under a name that is not an .app bundle, so LaunchServices does not list it.
    XCTAssertTrue(f.files.contains(aside))
    XCTAssertNotEqual((aside as NSString).pathExtension, "app")
    XCTAssertEqual(oldBundleLines(logged).first?.first?.1, "kept-renamed")
  }

  func testLeftoverAsideFromEarlierUpdateIsClearedFirst() {
    let f = io(); f.files.insert(aside)
    XCTAssertEqual(UpdateInstaller(io: f, running: dest, destination: dest).install(offer), .success(dest))
    XCTAssertFalse(f.files.contains(aside))
    XCTAssertEqual(f.version[dest.path], "9.9.9")
  }

  func testFailedSwapPutsOldBundleBackAndLogsFailed() {
    let f = io(); f.failMove = true
    var logged: [(String, [(String, String?)])] = []
    XCTAssertEqual(UpdateInstaller(io: f, running: dest, destination: dest, log: { logged.append(($0, $1)) }).install(offer), .failure(.swap))
    XCTAssertEqual(f.version[dest.path], "0.6.4")
    XCTAssertFalse(f.files.contains(aside))
    XCTAssertFalse(f.log.contains("remove HyprMux Bridge.app"))
    XCTAssertEqual(oldBundleLines(logged).first?.first?.1, "failed")
  }
}
