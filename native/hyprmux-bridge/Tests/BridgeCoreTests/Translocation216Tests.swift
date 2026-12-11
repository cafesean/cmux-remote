import XCTest
@testable import BridgeCore

final class FakeTranslocationIO: TranslocationIO {
  var clearOK = true
  var copyOK = true
  var calls: [String] = []
  func clearQuarantine(bundlePath: String) -> Bool { calls.append("clear \(bundlePath)"); return clearOK }
  func copyBundle(from: String, to: String) -> Bool { calls.append("copy \(from) -> \(to)"); return copyOK }
  func open(_ args: [String]) { calls.append("open " + args.joined(separator: " ")) }
}

/// HMX-216: a translocated menu app relaunches the installed original or asks to move; never registers agents.
final class Translocation216Tests: XCTestCase {
  let installed = BundleOfRecord.defaultInstalledPath
  let translocated = URL(fileURLWithPath: "/private/var/folders/xx/T/AppTranslocation/ABC/d/HyprMux Bridge.app")
  let downloads = "/Users/example/Downloads/HyprMux Bridge.app"
  var io: FakeTranslocationIO!
  var lines: [String] = []

  override func setUp() { io = FakeTranslocationIO(); lines = [] }

  func probe(_ translocated: Bool, original: String?) -> TranslocationProbe {
    TranslocationProbe(isTranslocated: { _ in translocated }, originalURL: { _ in original.map { URL(fileURLWithPath: $0) } })
  }

  func heal() -> TranslocationHeal {
    TranslocationHeal(io: io, installedPath: installed, log: { [unowned self] e, f in
      self.lines.append(CoreLog.line(e, f).trimmingCharacters(in: .newlines).split(separator: " ").dropFirst().joined(separator: " "))
    })
  }

  func testTranslocatedFromInstalledPlansRelaunchAndRelaunches() {
    let plan = Translocation.plan(running: translocated, probe: probe(true, original: installed),
                                  installedPath: installed, bundleExists: { $0 == self.installed })
    XCTAssertEqual(plan, .relaunchInstalled(original: installed))
    XCTAssertEqual(heal().runAtLaunch(plan), .relaunched)
    XCTAssertEqual(io.calls, ["clear \(installed)", "open -n \(installed)"])
    XCTAssertEqual(lines, ["translocation result=relaunched path=ApplicationsHyprMuxBridge.app"])
  }

  func testTranslocatedFromElsewherePlansMove() {
    let plan = Translocation.plan(running: translocated, probe: probe(true, original: downloads),
                                  installedPath: installed, bundleExists: { _ in true })
    XCTAssertEqual(plan, .moveToApplications(source: downloads))
    XCTAssertEqual(heal().runAtLaunch(plan), .moveNeeded(source: downloads))
    XCTAssertEqual(io.calls, [], "nothing touched before the user chooses Move")
    XCTAssertEqual(lines, ["translocation result=move_needed path=HyprMuxBridge.app"], "no user folders logged")
  }

  func testInstalledPathMissingPlansMove() {
    let plan = Translocation.plan(running: translocated, probe: probe(true, original: installed),
                                  installedPath: installed, bundleExists: { _ in false })
    XCTAssertEqual(plan, .moveToApplications(source: installed))
  }

  func testUnknownOriginalMovesFromRunningCopy() {
    let plan = Translocation.plan(running: translocated, probe: probe(true, original: nil),
                                  installedPath: installed, bundleExists: { _ in true })
    XCTAssertEqual(plan, .moveToApplications(source: translocated.path))
  }

  func testNotTranslocatedDoesNothing() {
    let plan = Translocation.plan(running: URL(fileURLWithPath: installed), probe: probe(false, original: nil),
                                  installedPath: installed, bundleExists: { _ in true })
    XCTAssertEqual(plan, .none)
    XCTAssertEqual(heal().runAtLaunch(plan), .notTranslocated)
    XCTAssertEqual(io.calls, [])
    XCTAssertEqual(lines, [])
  }

  func testXattrFailureFallsBackToMoveNeeded() {
    io.clearOK = false
    XCTAssertEqual(heal().runAtLaunch(.relaunchInstalled(original: installed)), .moveNeeded(source: installed))
    XCTAssertEqual(io.calls, ["clear \(installed)"], "no relaunch of a still-quarantined original")
    XCTAssertEqual(lines, ["translocation result=xattr_failed path=ApplicationsHyprMuxBridge.app"])
  }

  func testMoveCopiesClearsAndRelaunchesInstalled() {
    XCTAssertEqual(heal().moveToApplications(source: downloads), .relaunched)
    XCTAssertEqual(io.calls, ["copy \(downloads) -> \(installed)", "clear \(installed)", "open -n \(installed)"])
  }

  func testMoveFromInstalledSkipsCopy() {
    XCTAssertEqual(heal().moveToApplications(source: installed), .relaunched)
    XCTAssertEqual(io.calls, ["clear \(installed)", "open -n \(installed)"])
  }

  func testMoveCopyFailureNeverRelaunches() {
    io.copyOK = false
    XCTAssertEqual(heal().moveToApplications(source: downloads), .failed)
    XCTAssertEqual(io.calls, ["copy \(downloads) -> \(installed)"])
  }

  func testMoveXattrFailureNeverRelaunches() {
    io.clearOK = false
    XCTAssertEqual(heal().moveToApplications(source: downloads), .failed)
    XCTAssertFalse(io.calls.contains { $0.hasPrefix("open") })
  }

  func testLiveClearQuarantineRemovesAttributeRecursively() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("hmx216-\(UUID().uuidString)/X.app")
    let inner = dir.appendingPathComponent("Contents/MacOS")
    try FileManager.default.createDirectory(at: inner, withIntermediateDirectories: true)
    let file = inner.appendingPathComponent("bin")
    FileManager.default.createFile(atPath: file.path, contents: Data("x".utf8))
    defer { try? FileManager.default.removeItem(at: dir.deletingLastPathComponent()) }
    let value = Array("0081;00000000;Example;".utf8)
    for p in [dir.path, file.path] {
      XCTAssertEqual(setxattr(p, Translocation.quarantineAttribute, value, value.count, 0, 0), 0)
    }
    XCTAssertTrue(SystemTranslocationIO().clearQuarantine(bundlePath: dir.path))
    for p in [dir.path, file.path] {
      XCTAssertEqual(getxattr(p, Translocation.quarantineAttribute, nil, 0, 0, 0), -1)
    }
  }
}
