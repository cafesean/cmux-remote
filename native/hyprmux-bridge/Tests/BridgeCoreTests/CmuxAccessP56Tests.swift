import XCTest
@testable import BridgeCore

final class FakeCmuxAccessHost: CmuxAccessHost {
  var files: [String: String] = [:]
  var unreadable: Set<String> = []
  var defaults: String? = nil
  var reloads = 0
  var writes: [String] = []
  func fileExists(_ path: String) -> Bool { files[path] != nil || unreadable.contains(path) }
  func read(_ path: String) -> String? { unreadable.contains(path) ? nil : files[path] }
  func write(_ path: String, _ text: String) throws { writes.append(path); files[path] = text }
  func copy(_ from: String, to: String) throws { files[to] = files[from] }
  func defaultsMode() -> String? { defaults }
  func reloadConfig() -> Bool { reloads += 1; return true }
  func now() -> Date { Date(timeIntervalSince1970: 1_765_411_200) }   // 2025-12-11 00:00:00 UTC
}

struct FakeReach: CmuxReachability {
  let ok: Bool?
  func cmuxReachable() -> Bool? { ok }
}

/// p56 S2b: the Bridge sets cmux socketControlMode=automation only when cmux refuses it and the mode is the default.
final class CmuxAccessP56Tests: XCTestCase {
  let home = "/Users/example"
  var path: String { home + "/.config/cmux/cmux.json" }

  func access(_ h: FakeCmuxAccessHost, password: Bool = false) -> CmuxAccess {
    CmuxAccess(host: h, homeDirectory: home, hasSocketPassword: { password })
  }

  func parse(_ text: String) -> [String: Any]? {
    // JSON5 reading accepts comments and trailing commas, as cmux does.
    return try? JSONSerialization.jsonObject(with: Data(text.utf8), options: [.json5Allowed]) as? [String: Any]
  }

  func mode(_ text: String) -> String? { (parse(text)?["automation"] as? [String: Any])?["socketControlMode"] as? String }

  // decide()

  func testDecideTable() {
    XCTAssertEqual(CmuxAccess.decide(probeOK: true, mode: "cmuxOnly", hasPassword: false), .ok)
    XCTAssertEqual(CmuxAccess.decide(probeOK: false, mode: nil, hasPassword: false), .setAutomation)
    XCTAssertEqual(CmuxAccess.decide(probeOK: false, mode: "cmuxOnly", hasPassword: false), .setAutomation)
    XCTAssertEqual(CmuxAccess.decide(probeOK: false, mode: "off", hasPassword: false), .setAutomation)
    XCTAssertEqual(CmuxAccess.decide(probeOK: false, mode: "password", hasPassword: true), .leave("password mode with a socket password"))
    if case .leave = CmuxAccess.decide(probeOK: false, mode: "automation", hasPassword: false) {} else { XCTFail() }
    if case .leave = CmuxAccess.decide(probeOK: false, mode: "allowAll", hasPassword: false) {} else { XCTFail() }
  }

  // ensure() + apply()

  func testCmuxOnlyWrittenWithBackupAndCommentsKept() {
    let h = FakeCmuxAccessHost()
    let original = """
    {
      "$schema": "https://example.test/cmux.schema.json",
      "schemaVersion": 1,
      // my sidebar look
      "workspaceColors": { "indicatorStyle": "solidFill" },
      "automation": {
        /* who may use the socket */
        "socketControlMode": "cmuxOnly", // default
        "claudeCodeIntegration": true,
      },
    }
    """
    h.files[path] = original
    let (d, applied) = access(h).ensure(FakeReach(ok: false))
    XCTAssertEqual(d, .setAutomation)
    let backup = path + ".20251211-000000.bak"
    XCTAssertEqual(applied, .written(backup: backup, reloaded: true))
    XCTAssertEqual(h.files[backup], original)
    XCTAssertEqual(h.reloads, 1)
    let out = h.files[path]!
    XCTAssertEqual(out, original.replacingOccurrences(of: "\"cmuxOnly\"", with: "\"automation\""))
    XCTAssertTrue(out.contains("// my sidebar look"))
    XCTAssertTrue(out.contains("/* who may use the socket */"))
    XCTAssertTrue(out.contains("// default"))
    XCTAssertEqual(JSONCEdit.socketMode(out), "automation")
  }

  func testNoFileWritesMinimalConfig() {
    let h = FakeCmuxAccessHost()
    let (d, applied) = access(h).ensure(FakeReach(ok: false))
    XCTAssertEqual(d, .setAutomation)
    XCTAssertEqual(applied, .written(backup: nil, reloaded: true))
    let out = h.files[path]!
    XCTAssertEqual(parse(out)?["schemaVersion"] as? Int, 1)
    XCTAssertEqual(mode(out), "automation")
    XCTAssertEqual(h.files.count, 1)
  }

  func testPasswordModeWithSecretUntouched() {
    let h = FakeCmuxAccessHost()
    h.defaults = "password"
    let (d, applied) = access(h, password: true).ensure(FakeReach(ok: false))
    XCTAssertEqual(d, .leave("password mode with a socket password"))
    XCTAssertNil(applied)
    XCTAssertTrue(h.writes.isEmpty)
    XCTAssertEqual(h.reloads, 0)
  }

  func testAlreadyAutomationUntouched() {
    let h = FakeCmuxAccessHost()
    h.files[path] = "{ \"automation\": { \"socketControlMode\": \"automation\" } }\n"
    h.defaults = "cmuxOnly"   // cmux.json wins over defaults
    let (d, applied) = access(h).ensure(FakeReach(ok: false))
    if case .leave = d {} else { XCTFail("\(d)") }
    XCTAssertNil(applied)
    XCTAssertTrue(h.writes.isEmpty)
    XCTAssertEqual(h.reloads, 0)
  }

  func testReachableDoesNothing() {
    let h = FakeCmuxAccessHost()
    h.files[path] = "{ \"automation\": { \"socketControlMode\": \"cmuxOnly\" } }\n"
    let (d, applied) = access(h).ensure(FakeReach(ok: true))
    XCTAssertEqual(d, .ok)
    XCTAssertNil(applied)
    XCTAssertTrue(h.writes.isEmpty)
    XCTAssertEqual(h.reloads, 0)
  }

  func testServerNotAnsweringDoesNothing() {
    let h = FakeCmuxAccessHost()
    let (_, applied) = access(h).ensure(FakeReach(ok: nil))
    XCTAssertNil(applied)
    XCTAssertTrue(h.writes.isEmpty)
  }

  func testDefaultsModeUsedWhenFileSetsNone() {
    let h = FakeCmuxAccessHost()
    h.files[path] = "{ \"schemaVersion\": 1 }\n"
    h.defaults = "allowAll"
    let (d, applied) = access(h).ensure(FakeReach(ok: false))
    if case .leave = d {} else { XCTFail("\(d)") }
    XCTAssertNil(applied)
  }

  func testUnreadableFileNeverRewritten() {
    let h = FakeCmuxAccessHost()
    h.unreadable = [path]
    XCTAssertEqual(access(h).apply(), .refused("cmux.json could not be read"))
    XCTAssertTrue(h.writes.isEmpty)
  }

  func testNotAnObjectNeverRewritten() {
    let h = FakeCmuxAccessHost()
    h.files[path] = "[1, 2]\n"
    XCTAssertEqual(access(h).apply(), .refused("cmux.json is not a JSON object"))
    XCTAssertTrue(h.writes.isEmpty)
  }

  // text edits

  func testAddsAutomationObjectBeforeFinalBrace() {
    let text = "{\n  // colours\n  \"schemaVersion\": 1, \"a\": [1, {\"b\": \"}\"}] // tail\n}\n"
    let out = JSONCEdit.settingSocketMode(text, "automation")!
    XCTAssertTrue(out.contains("// colours"))
    XCTAssertTrue(out.contains("// tail"))
    XCTAssertEqual(mode(out), "automation")
    XCTAssertEqual(JSONCEdit.socketMode(out), "automation")
  }

  func testCommentedAutomationIsNotUsed() {
    let text = "{\n  // \"automation\": { \"socketControlMode\": \"cmuxOnly\" },\n  \"schemaVersion\": 1,\n}\n"
    XCTAssertNil(JSONCEdit.socketMode(text))
    let out = JSONCEdit.settingSocketMode(text, "automation")!
    XCTAssertTrue(out.contains("// \"automation\": { \"socketControlMode\": \"cmuxOnly\" },"))
    XCTAssertEqual(JSONCEdit.socketMode(out), "automation")
  }

  func testInsertsKeyIntoExistingAutomation() {
    let text = "{\n  \"automation\": {\n    \"claudeCodeIntegration\": true\n  }\n}\n"
    let out = JSONCEdit.settingSocketMode(text, "automation")!
    XCTAssertEqual(mode(out), "automation")
    XCTAssertEqual((parse(out)?["automation"] as? [String: Any])?["claudeCodeIntegration"] as? Bool, true)
  }

  func testInsertsKeyIntoEmptyAutomationAndEmptyRoot() {
    XCTAssertEqual(mode(JSONCEdit.settingSocketMode("{ \"automation\": {} }", "automation")!), "automation")
    XCTAssertEqual(mode(JSONCEdit.settingSocketMode("{}", "automation")!), "automation")
  }

  func testNestedAutomationKeyIgnored() {
    let text = "{ \"x\": { \"automation\": { \"socketControlMode\": \"off\" } } }"
    XCTAssertNil(JSONCEdit.socketMode(text))
    let out = JSONCEdit.settingSocketMode(text, "automation")!
    XCTAssertEqual(mode(out), "automation")
    XCTAssertTrue(out.contains("\"socketControlMode\": \"off\""))
  }
}
