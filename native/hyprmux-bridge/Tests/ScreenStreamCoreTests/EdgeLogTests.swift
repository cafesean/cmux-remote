import XCTest
@testable import ScreenStreamCore

/// HMX-216 RD-CURSOR-EXACT: the edge evidence line (target vs real cursor at the screen edge).
final class EdgeLogTests: XCTestCase {
  let d = DisplayGeometry(displayId: 1, originX: 0, originY: 0, ptsW: 1366, ptsH: 1024, nativeW: 2732, nativeH: 2048, scale: 2)
  func mouse(_ fx: Double?, _ fy: Double?, t: String = "mouse") -> InputItem {
    InputItem(gen: 0, epoch: 0, seq: 1, t: t, type: "move", fx: fx, fy: fy)
  }

  func testEdgeWithinMarginOfZeroOrOne() {
    XCTAssertTrue(EdgeLog.isEdge(mouse(0, 0.5)))
    XCTAssertTrue(EdgeLog.isEdge(mouse(0.5, 1)))
    XCTAssertTrue(EdgeLog.isEdge(mouse(0.01, 0.5)))
    XCTAssertTrue(EdgeLog.isEdge(mouse(0.5, 0.99)))
    XCTAssertTrue(EdgeLog.isEdge(mouse(1, 1, t: "tap")))
    XCTAssertFalse(EdgeLog.isEdge(mouse(0.02, 0.98)))
    XCTAssertFalse(EdgeLog.isEdge(mouse(0.5, 0.5)))
    XCTAssertFalse(EdgeLog.isEdge(mouse(nil, nil)))
    XCTAssertFalse(EdgeLog.isEdge(mouse(0, 0, t: "key")))
  }

  func testAtMostOncePerSecond() {
    XCTAssertTrue(EdgeLog.due(nowUs: 5_000_000, lastUs: nil))
    XCTAssertFalse(EdgeLog.due(nowUs: 5_900_000, lastUs: 5_000_000))
    XCTAssertTrue(EdgeLog.due(nowUs: 6_000_000, lastUs: 5_000_000))
  }

  func testLineCarriesNumbersOnly() {
    let l = EdgeLog.line(target: (x: 1365, y: 512), cursor: (x: 1366, y: 514), display: d, geomAgeMs: 4200)
    XCTAssertEqual(l, "input: edge target=(1365.0,512.0) cursor=(1366.0,514.0) display=1366x1024 geomAge=4200")
    XCTAssertEqual(EdgeLog.line(target: (x: 0, y: 0), cursor: nil, display: d, geomAgeMs: nil),
                   "input: edge target=(0.0,0.0) cursor=(?,?) display=1366x1024 geomAge=?")
  }
}
