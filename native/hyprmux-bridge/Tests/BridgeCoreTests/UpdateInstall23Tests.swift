import XCTest
@testable import BridgeCore

/// HMX23-02 (k195): a working Check for Updates: feed -> status line; Install verifies before it swaps.
final class UpdateInstall23Tests: XCTestCase {
  let sha = String(repeating: "ab", count: 32)
  let running = URL(fileURLWithPath: "/Applications/HyprMux Bridge.app")
  let dest = URL(fileURLWithPath: "/Applications/HyprMux Bridge.app")
  var offer: UpdateOffer { UpdateOffer(version: "9.9.9", url: URL(string: "https://example.test/HyprMuxBridge.dmg")!, sha256: sha) }

  final class FakeIO: UpdateIO {
    var files: Set<String>
    var log: [String] = []
    var digest: String
    var team: [String: String] = [:]
    var version: [String: String] = [:]
    var failDownload = false, failMove = false, failTrashOf: String?
    init(files: Set<String>, digest: String) { self.files = files; self.digest = digest }
    func download(_ url: URL, timeout: TimeInterval) throws -> URL {
      log.append("download"); if failDownload { throw UpdateInstallError.download }
      files.insert("/tmp/u.dmg"); return URL(fileURLWithPath: "/tmp/u.dmg")
    }
    func sha256(of file: URL) throws -> String { digest }
    func attach(dmg: URL) throws -> URL { log.append("attach"); files.insert("/Volumes/m/HyprMux Bridge.app"); return URL(fileURLWithPath: "/Volumes/m") }
    func detach(_ mount: URL) { log.append("detach") }
    func copy(_ src: URL, to dst: URL) throws { log.append("copy"); files.insert(dst.path); version[dst.path] = version[src.path]; team[dst.path] = team[src.path] }
    func teamID(of app: URL) -> String? { team[app.path] }
    func bundleVersion(of app: URL) -> String? { version[app.path] }
    func exists(_ url: URL) -> Bool { files.contains(url.path) }
    func trash(_ url: URL) throws -> URL {
      if url.path == failTrashOf { throw UpdateInstallError.swap }
      log.append("trash \(url.lastPathComponent)"); files.remove(url.path)
      let t = "/Users/x/.Trash/" + url.lastPathComponent; files.insert(t); version[t] = version[url.path]; return URL(fileURLWithPath: t)
    }
    func move(_ src: URL, to dst: URL) throws {
      if failMove && !src.path.contains(".Trash") { throw UpdateInstallError.swap }
      log.append("move \(src.lastPathComponent)"); files.remove(src.path); files.insert(dst.path); version[dst.path] = version[src.path]
    }
    func remove(_ url: URL) { files.remove(url.path) }
    var lsFail = false
    func lsUnregister(_ app: URL) -> Bool { log.append("ls -u \(app.path)"); return !lsFail }
    func lsRegister(_ app: URL) -> Bool { log.append("ls -f \(app.path)"); return !lsFail }
  }

  func io(digest: String? = nil) -> FakeIO {
    let f = FakeIO(files: [running.path], digest: digest ?? sha)
    f.team = [running.path: "TEAMEXAMPLE", "/Volumes/m/HyprMux Bridge.app": "TEAMEXAMPLE"]
    f.version = [running.path: "0.6.4", "/Volumes/m/HyprMux Bridge.app": "9.9.9"]
    return f
  }

  func testStatusFromFeed() {
    let feed = #"{"version":"9.9.9","url":"https://example.test/HyprMuxBridge.dmg","sha256":"\#(sha)"}"#.data(using: .utf8)
    XCTAssertEqual(UpdateCheck.status(feed, current: "0.6.4"), .available(offer))
    XCTAssertEqual(UpdateCheck.status(feed, current: "9.9.9"), .upToDate(current: "9.9.9"))
    XCTAssertEqual(UpdateCheck.status(nil, current: "0.6.4"), .couldNotCheck)
    XCTAssertEqual(UpdateCheck.status(Data("{".utf8), current: "0.6.4"), .couldNotCheck)
    let http = #"{"version":"9.9.9","url":"http://example.test/x.dmg"}"#.data(using: .utf8)
    XCTAssertEqual(UpdateCheck.status(http, current: "0.6.4"), .couldNotCheck)
    XCTAssertEqual(UpdateStatus.available(offer).line, "Version 9.9.9 available")
    XCTAssertEqual(UpdateStatus.upToDate(current: "0.6.4").line, "Up to date (0.6.4)")
    XCTAssertEqual(UpdateStatus.couldNotCheck.line, "Couldn't check for updates")
    XCTAssertEqual(UpdateCheck.manifestURL, BridgeLimits.updateFeedURL)
  }

  func testInstallHappyPathOneCopy() {
    let f = io()
    XCTAssertEqual(UpdateInstaller(io: f, running: running, destination: dest).install(offer), .success(dest))
    XCTAssertEqual(f.version[dest.path], "9.9.9")
    XCTAssertEqual(f.files.filter { $0.hasSuffix("HyprMux Bridge.app") && $0.hasPrefix("/Applications") }, [dest.path])
    XCTAssertFalse(f.files.contains("/Applications/.HyprMux Bridge.app.update"))
    XCTAssertTrue(f.log.contains("detach"))
  }

  func testRunningOutsideApplicationsTrashesBothAndInstallsIntoApplications() {
    let f = io()
    let elsewhere = URL(fileURLWithPath: "/Users/x/Downloads/HyprMux Bridge.app")
    f.files.insert(elsewhere.path); f.team[elsewhere.path] = "TEAMEXAMPLE"
    XCTAssertEqual(UpdateInstaller(io: f, running: elsewhere, destination: dest).install(offer), .success(dest))
    XCTAssertFalse(f.files.contains(elsewhere.path))
    XCTAssertEqual(f.version[dest.path], "9.9.9")
  }

  func testChecksumMismatchNeverTouchesApp() {
    let f = io(digest: String(repeating: "cd", count: 32))
    XCTAssertEqual(UpdateInstaller(io: f, running: running, destination: dest).install(offer), .failure(.checksumMismatch))
    XCTAssertEqual(f.version[dest.path], "0.6.4")
    XCTAssertFalse(f.log.contains { $0.hasPrefix("trash") || $0 == "attach" })
  }

  func testNoChecksumOrFailedDownloadInstallsNothing() {
    let f = io()
    let bare = UpdateOffer(version: "9.9.9", url: offer.url, sha256: nil)
    XCTAssertEqual(UpdateInstaller(io: f, running: running, destination: dest).install(bare), .failure(.noChecksum))
    XCTAssertTrue(f.log.isEmpty)
    f.failDownload = true
    XCTAssertEqual(UpdateInstaller(io: f, running: running, destination: dest).install(offer), .failure(.download))
    XCTAssertEqual(f.log, ["download"])
  }

  func testWrongTeamOrVersionDropsStagedCopy() {
    let f = io(); f.team["/Volumes/m/HyprMux Bridge.app"] = "OTHERTEAM"
    XCTAssertEqual(UpdateInstaller(io: f, running: running, destination: dest).install(offer), .failure(.signature))
    XCTAssertFalse(f.files.contains("/Applications/.HyprMux Bridge.app.update"))
    XCTAssertEqual(f.version[dest.path], "0.6.4")
    let g = io(); g.team["/Volumes/m/HyprMux Bridge.app"] = nil
    XCTAssertEqual(UpdateInstaller(io: g, running: running, destination: dest).install(offer), .failure(.signature))
    let h = io(); h.version["/Volumes/m/HyprMux Bridge.app"] = "9.9.8"
    XCTAssertEqual(UpdateInstaller(io: h, running: running, destination: dest).install(offer), .failure(.wrongVersion))
    XCTAssertEqual(h.version[dest.path], "0.6.4")
  }

  func testFailedSwapRestoresOldBundle() {
    let f = io(); f.failMove = true
    XCTAssertEqual(UpdateInstaller(io: f, running: running, destination: dest).install(offer), .failure(.swap))
    XCTAssertTrue(f.files.contains(dest.path))
    XCTAssertEqual(f.version[dest.path], "0.6.4")
    XCTAssertFalse(f.files.contains("/Applications/.HyprMux Bridge.app.update"))
  }

  func testFailedTrashKeepsOldBundle() {
    let f = io(); f.failTrashOf = running.path
    XCTAssertEqual(UpdateInstaller(io: f, running: running, destination: dest).install(offer), .failure(.swap))
    XCTAssertEqual(f.version[dest.path], "0.6.4")
  }

  // HMX23-05: each trashed bundle leaves LaunchServices, the new one is registered; rollback adds nothing.
  func testSwapUnregistersEachTrashedCopyAndRegistersDest() {
    let f = io()
    let elsewhere = URL(fileURLWithPath: "/Users/x/Downloads/HyprMux Bridge.app")
    f.files.insert(elsewhere.path); f.files.insert(dest.path); f.team[elsewhere.path] = "TEAMEXAMPLE"
    var logged: [(String, [(String, String?)])] = []
    let r = UpdateInstaller(io: f, running: elsewhere, destination: dest, log: { logged.append(($0, $1)) }).install(offer)
    XCTAssertEqual(r, .success(dest))
    let ls = f.log.filter { $0.hasPrefix("ls ") }
    XCTAssertEqual(ls, ["ls -u /Users/x/.Trash/HyprMux Bridge.app", "ls -u /Users/x/.Trash/HyprMux Bridge.app", "ls -f \(dest.path)"])
    // Unregister only after the new bundle is in place.
    XCTAssertLessThan(f.log.firstIndex(of: "move .HyprMux Bridge.app.update")!, f.log.firstIndex { $0.hasPrefix("ls -u") }!)
    XCTAssertEqual(logged.map(\.0), ["update-lsregister"])
    XCTAssertEqual(logged[0].1.first?.1, "ok")
  }

  func testLsregisterFailureNeverFailsUpdate() {
    let f = io(); f.lsFail = true
    var logged: [(String, [(String, String?)])] = []
    XCTAssertEqual(UpdateInstaller(io: f, running: running, destination: dest, log: { logged.append(($0, $1)) }).install(offer), .success(dest))
    XCTAssertEqual(f.version[dest.path], "9.9.9")
    XCTAssertEqual(logged[0].1.first?.1, "partial")
  }

  func testRollbackCallsNoLsregister() {
    let f = io(); f.failMove = true
    XCTAssertEqual(UpdateInstaller(io: f, running: running, destination: dest).install(offer), .failure(.swap))
    XCTAssertFalse(f.log.contains { $0.hasPrefix("ls ") })
    let g = io(); g.failTrashOf = running.path
    XCTAssertEqual(UpdateInstaller(io: g, running: running, destination: dest).install(offer), .failure(.swap))
    XCTAssertFalse(g.log.contains { $0.hasPrefix("ls ") })
  }

  func testSHA256Shape() {
    XCTAssertTrue(UpdateInstaller.isSHA256(sha))
    XCTAssertFalse(UpdateInstaller.isSHA256("abc"))
    XCTAssertFalse(UpdateInstaller.isSHA256(String(repeating: "zz", count: 32)))
  }
}
