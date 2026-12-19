import XCTest
import CryptoKit
@testable import BridgeCore

/// Keychain that answers like a no-UI read of an item made by another signing identity.
final class InteractionNotAllowedKeychain: KeychainStore {
  var reads = 0, writes = 0
  let status: Int32
  init(status: Int32 = -25308) { self.status = status }   // errSecInteractionNotAllowed
  func read(service: String, account: String) throws -> Data? { reads += 1; throw KeychainUnknown(status: status) }
  func write(service: String, account: String, data: Data) throws { writes += 1 }
  func delete(service: String, account: String) throws {}
}

// RD2-h (HMX-216, Bridge 0.6.44 VM run): `--reconcile` hung on a SecurityAgent prompt for the install key, so the
// agents kept the old build's launch constraint and exited 78.
final class ReconcileKeychainRD2hTests: XCTestCase {
  func testInstallKeyReadNeedingUIIsUnknownNeverMinted() {
    let kc = InteractionNotAllowedKeychain()
    XCTAssertThrowsError(try InstallKeyStore(store: kc).loadOrCreate()) { XCTAssertEqual($0 as? KeychainUnknown, KeychainUnknown(status: -25308)) }
    var lines: [String] = []
    XCTAssertFalse(InstallKeyStore(store: kc).loadLogged { e, f in lines.append(e + " " + f.map { "\($0.0)=\($0.1 ?? "-")" }.joined(separator: " ")) })
    XCTAssertEqual(kc.writes, 0, "a failed read is unknown: no new key")
    XCTAssertEqual(lines, ["install-key result=unknown status=-25308"])
  }

  func testReconcileReregistersAgentsBeforeTheKeychainAndStillWhenItIsRefused() throws {
    let home = NSTemporaryDirectory() + "bridge-rd2h-\(UUID().uuidString)"
    let paths = BridgePaths(home: home)
    let state = BridgeState(paths: paths)
    try FileManager.default.createDirectory(atPath: paths.launchAgentsDir, withIntermediateDirectories: true)
    let runner = StubRunner()
    let agents = FakeAgents()
    let coord = AgentCoordinator(agents: agents, legacy: LegacyGuard(launchctl: Launchctl(runner: runner, uid: 501, pidPath: runner.pidPath),
                                 launchAgentsDir: paths.launchAgentsDir), state: state)
    let kc = InteractionNotAllowedKeychain()
    var order: [String] = []
    var lines: [String] = []
    let code = ReconcileRun.run(prepareFiles: { try? state.ensure(); order.append("files") }, stale: { false }, legacyLoaded: { false },
                                reconcile: { order.append("reconcile"); return coord.reconcileFromInstalled() },
                                loadKey: { order.append("key"); InstallKeyStore(store: kc).loadLogged { e, f in lines.append(e + ":" + (f.first?.1 ?? "")) } },
                                version: "0.6.45", log: { e, f in lines.append(e + ":" + (f.first?.1 ?? "")) })
    XCTAssertEqual(code, 0)
    XCTAssertEqual(order, ["files", "reconcile", "key"], "agents re-registered before any Keychain access")
    XCTAssertEqual(agents.log.last, "+core", "every agent re-registered, core last: \(agents.log)")
    XCTAssertTrue(agents.log.contains("+server"))
    XCTAssertEqual(kc.reads, 1); XCTAssertEqual(kc.writes, 0, "no new key minted")
    XCTAssertEqual(lines, ["reconcile:ok", "install-key:unknown"])
  }

  func testReconcileSkippedTouchesNoKeychain() {
    var keyCalls = 0
    let code = ReconcileRun.run(prepareFiles: {}, stale: { true }, legacyLoaded: { false }, reconcile: { XCTFail("ran"); return .failed("x") },
                                loadKey: { keyCalls += 1 }, version: "0.6.45", log: { _, _ in })
    XCTAssertEqual(code, 1); XCTAssertEqual(keyCalls, 0)
  }
}
