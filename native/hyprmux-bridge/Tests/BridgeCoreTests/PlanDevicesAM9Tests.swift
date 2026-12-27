import XCTest
@testable import BridgeCore

/// p63 AM-9: "Devices on your plan" lists the union of the hub rows and this Mac's keys (GET /api/pair/devices), one line
/// per phone; a phone paired by code only (no hub row) is listed and removed through core's DELETE /api/pair/devices/:id.
final class PlanDevicesAM9Tests: XCTestCase {
  let utc = TimeZone(identifier: "UTC")!
  // 2026-12-25T10:00:00Z in ms, as core's createdAt
  let paidMs: Double = 1_798_192_800_000

  func testCodeOnlyPhoneIsListedByNameAndPairedDate() {
    let rows = [HubDevice(id: "r9", deviceId: "d-phone")]
    let locals = [LocalDevice(id: "k1", hubDeviceId: "r9", installId: "d-phone", deviceName: "Hub phone", createdAt: paidMs),
                  LocalDevice(id: "k2", hubDeviceId: nil, installId: "inst-code", deviceName: "Sean's iPhone", createdAt: paidMs)]
    let list = DeviceList.merge(hub: rows, locals: locals, timeZone: utc)
    XCTAssertEqual(list.map(\.title), ["d-phone", "Sean's iPhone, paired 2026-12-25"])
    XCTAssertEqual(list[0].row, rows[0])
    XCTAssertEqual(list[0].keys.map(\.id), ["k1"])
    XCTAssertNil(list[1].row)
    XCTAssertEqual(list[1].keys.map(\.id), ["k2"])
  }

  func testOneLinePerPhoneMergedByHubDeviceIdOrInstallId() {
    let locals = [LocalDevice(id: "a1", hubDeviceId: nil, installId: "inst-A", deviceName: "iPad", createdAt: paidMs + 86_400_000),
                  LocalDevice(id: "a2", hubDeviceId: nil, installId: "inst-A", deviceName: "iPad", createdAt: paidMs),
                  LocalDevice(id: "b1", hubDeviceId: "gone-row", installId: nil, deviceName: "Pixel", createdAt: paidMs),
                  LocalDevice(id: "b2", hubDeviceId: "gone-row", installId: "inst-B", deviceName: nil, createdAt: nil),
                  LocalDevice(id: "c1", hubDeviceId: nil, installId: nil, deviceName: "Old phone", createdAt: paidMs),
                  LocalDevice(id: "c2", hubDeviceId: nil, installId: nil, deviceName: "Old phone", createdAt: paidMs)]
    let list = DeviceList.merge(hub: [], locals: locals, timeZone: utc)
    XCTAssertEqual(list.map { $0.keys.map(\.id) }, [["a1", "a2"], ["b1", "b2"], ["c1"], ["c2"]])
    XCTAssertEqual(list.map(\.title), ["iPad, paired 2026-12-25", "Pixel, paired 2026-12-25",
                                        "Old phone, paired 2026-12-25", "Old phone, paired 2026-12-25"])
  }

  func testHubRowsAreUnchangedAndAKeyOfARowIsNotListedTwice() {
    let rows = [HubDevice(id: "r1", deviceId: "d-1"), HubDevice(id: "r2", deviceId: "d-2")]
    let locals = [LocalDevice(id: "k1", hubDeviceId: nil, installId: "d-2", deviceName: "x", createdAt: paidMs),
                  LocalDevice(id: "k2", hubDeviceId: "r1", installId: nil, deviceName: "y", createdAt: paidMs)]
    let list = DeviceList.merge(hub: rows, locals: locals, timeZone: utc)
    XCTAssertEqual(list.map(\.title), ["d-1", "d-2"])
    XCTAssertEqual(list.map { $0.keys.map(\.id) }, [["k2"], ["k1"]])
  }

  func testRemoveCodeOnlyPhoneRevokesEachKeyThroughCoreAndNoHubCall() {
    let srv = FakeServer()
    let entry = PlanDevice(title: "iPad", row: nil, keys: [LocalDevice(id: "a1", hubDeviceId: nil, installId: "inst-A"),
                                                           LocalDevice(id: "a2", hubDeviceId: nil, installId: "inst-A")])
    XCTAssertEqual(DeviceRemoval.removeLocal(keys: entry.keys, server: srv), .removed(keys: 2))
    XCTAssertEqual(srv.revoked, ["a1", "a2"])
    srv.revoked = []; srv.revokeOK = false
    if case .failed = DeviceRemoval.removeLocal(keys: entry.keys, server: srv) {} else { XCTFail("a refused revoke is a failure") }
    XCTAssertEqual(srv.revoked, ["a1"], "stops at the first key core refused")
    if case .failed = DeviceRemoval.removeLocal(keys: [], server: srv) {} else { XCTFail("no key is never 'removed'") }
  }

  /// Captain BACK 37ab5eab (1): the Mac's own window key (local: true) is not a phone; it is never listed, so never removed.
  func testThisMacsOwnWindowKeyIsNotListed() {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.protocolClasses = [StubHubProtocol.self]
    StubHubProtocol.handler = { r in
      (200, ["devices": [["id": "w1", "deviceName": "HyprMux on this Mac", "createdAt": 1_798_192_800_000, "local": true, "canInvite": true],
                         ["id": "k5", "deviceName": "Phone", "createdAt": 1_798_192_800_000, "local": false, "installId": "inst-code"]]])
    }
    defer { StubHubProtocol.handler = nil }
    let local = LoopbackServer(transport: HTTPHubTransport(base: URL(string: "http://127.0.0.1:4123")!, session: URLSession(configuration: cfg)), token: "ST")
    let list = DeviceList.merge(hub: [], locals: local.localDevices() ?? [], timeZone: utc)
    XCTAssertEqual(list.flatMap { $0.keys.map(\.id) }, ["k5"], "the Mac's own window key is left out")
  }

  /// Captain BACK 37ab5eab (2): a phone with no install id is removed from this Mac only, and the text says so.
  func testPhoneWithNoInstallIdSaysRemovedFromThisMacOnly() {
    let srv = FakeServer()
    let r = DeviceRemoval.removeLocal(keys: [LocalDevice(id: "c1", hubDeviceId: nil, installId: nil)], server: srv)
    XCTAssertEqual(srv.revoked, ["c1"])
    XCTAssertTrue(r.text.contains("Removed from this Mac"), r.text)
    XCTAssertFalse(r.text.contains("plan"), r.text)
    let withInstall = DeviceRemoval.removeLocal(keys: [LocalDevice(id: "a1", hubDeviceId: nil, installId: "inst-A")], server: srv)
    XCTAssertEqual(withInstall, .removed(keys: 1), "an install id reaches the plan (hub mark), so it is removed from the plan")
  }

  /// Wired: real URLSession to core's loopback routes, the list body shaped as server.js list() sends it.
  func testWiredLoopbackListsAndRemovesCodeOnlyPhone() {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.protocolClasses = [StubHubProtocol.self]
    StubHubProtocol.seen = []
    StubHubProtocol.handler = { r in
      switch (r.method, r.url.path) {
      case ("GET", "/api/pair/devices"):
        return (200, ["devices": [["id": "k5", "deviceName": "Sean's iPhone", "createdAt": 1_798_192_800_000, "lastSeenAt": 1_798_192_800_000,
                                   "local": false, "canInvite": false, "invitedBy": NSNull(), "installId": "inst-code"]]])
      case ("DELETE", "/api/pair/devices/k5"): return (200, ["ok": true, "revoked": 1, "hub": "marked"])
      default: return (404, [:])
      }
    }
    defer { StubHubProtocol.handler = nil }
    let local = LoopbackServer(transport: HTTPHubTransport(base: URL(string: "http://127.0.0.1:4123")!, session: URLSession(configuration: cfg)), token: "ST")
    let list = DeviceList.merge(hub: [], locals: local.localDevices() ?? [], timeZone: utc)
    XCTAssertEqual(list.map(\.title), ["Sean's iPhone, paired 2026-12-25"])
    XCTAssertEqual(DeviceRemoval.removeLocal(keys: list[0].keys, server: local), .removed(keys: 1))
    XCTAssertEqual(StubHubProtocol.seen.filter { $0.method == "DELETE" }.map(\.url.path), ["/api/pair/devices/k5"])
    XCTAssertEqual(StubHubProtocol.seen.last?.headers["authorization"], "Bearer ST")
  }
}
