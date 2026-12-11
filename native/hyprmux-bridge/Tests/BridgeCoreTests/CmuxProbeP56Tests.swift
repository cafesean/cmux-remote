import XCTest
@testable import BridgeCore

final class FakeCmuxWorkspace: CmuxWorkspace {
  var registered: [String: URL] = [:]
  var opened: [URL] = []
  var lookups: [String] = []
  func urlForApplication(bundleID: String) -> URL? { lookups.append(bundleID); return registered[bundleID] }
  func open(_ url: URL) -> Bool { opened.append(url); return true }
}

/// p56 S2: cmux is found by bundle id, /Applications or ~/Applications; Get cmux only opens the site.
final class CmuxProbeP56Tests: XCTestCase {
  let home = "/Users/example"

  func probe(_ ws: FakeCmuxWorkspace, files: Set<String>) -> LiveCmuxProbe {
    LiveCmuxProbe(workspace: ws, fileExists: { files.contains($0) }, homeDirectory: home)
  }

  func testFoundByBundleIDOnly() {
    let ws = FakeCmuxWorkspace()
    ws.registered["com.cmuxterm.app"] = URL(fileURLWithPath: "/Volumes/Other/cmux.app")
    XCTAssertTrue(probe(ws, files: []).installed())
    XCTAssertEqual(ws.lookups, ["com.cmuxterm.app"])
  }

  func testFoundByApplicationsPathOnly() {
    XCTAssertTrue(probe(FakeCmuxWorkspace(), files: ["/Applications/cmux.app"]).installed())
  }

  func testFoundByUserApplicationsPathOnly() {
    XCTAssertTrue(probe(FakeCmuxWorkspace(), files: ["/Users/example/Applications/cmux.app"]).installed())
  }

  func testMissingWhenNone() {
    let ws = FakeCmuxWorkspace()
    ws.registered["com.example.other"] = URL(fileURLWithPath: "/Applications/Other.app")
    XCTAssertFalse(probe(ws, files: ["/Applications/Other.app", "/Users/example/cmux.app"]).installed())
  }

  func testChecksTheRealBundleIDAndPaths() {
    XCTAssertEqual(BridgeLimits.cmuxBundleID, "com.cmuxterm.app")
    XCTAssertEqual(probe(FakeCmuxWorkspace(), files: []).appPaths,
                   ["/Applications/cmux.app", "/Users/example/Applications/cmux.app"])
  }

  func testGetCmuxOpensTheSiteOnly() {
    let ws = FakeCmuxWorkspace()
    XCTAssertTrue(GetCmux.run(ws))
    XCTAssertEqual(ws.opened, [URL(string: "https://cmux.com")!])
    XCTAssertEqual(ws.opened.first?.scheme, "https")
    XCTAssertFalse(ws.opened.contains { $0.isFileURL || ["dmg", "pkg", "zip"].contains($0.pathExtension) })
    XCTAssertTrue(ws.lookups.isEmpty)
  }
}
