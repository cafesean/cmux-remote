import XCTest
@testable import ScreenStreamCore

/// p57 Q2/Q1 (HMX-216 RD2-g): with a fit running, the start op's capture target is the virtual display (main,
/// origin 0,0 per D2; physical displays moved as one block to its right), and input fractions map into ITS bounds:
/// the centre fraction lands on its centre, the edge fraction on its last point (tools:cmux "hover must reach the
/// exact screen edge"), never on the physical display beside it. Example ids and sizes only.
final class FitInputMapTests: XCTestCase {
  let virtualId: UInt32 = 0x4859_0007
  let physicalId: UInt32 = 1

  /// NSScreen.screens after the fit (AppKit frames, bottom-left origin): virtual main first, physical to its right.
  func screens(_ vw: Double, _ vh: Double) -> [ScreenDesc] {
    [ScreenDesc(displayId: virtualId, appKitFrame: PointRect(x: 0, y: 0, w: vw, h: vh), scale: 2),
     ScreenDesc(displayId: physicalId, appKitFrame: PointRect(x: vw, y: vh - 900, w: 1440, h: 900), scale: 2)]
  }

  func plan(_ fx: Double, _ fy: Double, _ g: DisplayGeometry) -> (x: Double, y: Double)? {
    let it = InputItem(gen: 1, epoch: 0, seq: 1, t: "tap", fx: fx, fy: fy)
    guard case let .success(steps) = InputPlanner.plan(it, display: g, secureInput: false, leftHeld: false),
          case let .mouse(_, x, y, _, _, _)? = steps.first else { return nil }
    return (x, y)
  }

  func check(_ vw: Double, _ vh: Double, file: StaticString = #filePath, line: UInt = #line) {
    // The op's displayId still names the physical display: the fit id wins.
    let g = DisplayMap.captureTarget(fitId: virtualId, displayId: physicalId, screens: screens(vw, vh))!
    XCTAssertEqual(g.displayId, virtualId, file: file, line: line)
    XCTAssertEqual([g.originX, g.originY, g.ptsW, g.ptsH], [0, 0, vw, vh], file: file, line: line)
    XCTAssertEqual([g.nativeW, g.nativeH], [Int(vw * 2), Int(vh * 2)], file: file, line: line)
    let c = plan(0.5, 0.5, g)!
    XCTAssertEqual(c.x, vw / 2, file: file, line: line); XCTAssertEqual(c.y, vh / 2, file: file, line: line)
    let e = plan(1, 1, g)!                                     // edge pixel -> the virtual display's last point
    XCTAssertEqual(e.x, vw - 1, file: file, line: line); XCTAssertEqual(e.y, vh - 1, file: file, line: line)
    XCTAssertLessThan(e.x, vw, "never on the physical display to the right", file: file, line: line)
    let o = plan(0, 0, g)!
    XCTAssertEqual(o.x, 0, file: file, line: line); XCTAssertEqual(o.y, 0, file: file, line: line)
  }

  func testLandscapeFitMapsIntoTheVirtualDisplay() { check(1194, 834) }
  func testPortraitFitMapsIntoTheVirtualDisplay() { check(834, 1194) }

  /// Q1: the virtual display keeps the hello's orientation through FitSize (min short edge scaling included).
  func testFitSizeFollowsHelloOrientation() {
    let land = FitSize.compute(clientPtsW: 844, clientPtsH: 390, clientScale: 3, minShort: 768, maxLong: 3072, refreshHz: 60)!
    let port = FitSize.compute(clientPtsW: 390, clientPtsH: 844, clientScale: 3, minShort: 768, maxLong: 3072, refreshHz: 60)!
    XCTAssertGreaterThan(land.ptsW, land.ptsH); XCTAssertLessThan(port.ptsW, port.ptsH)
    XCTAssertEqual([land.ptsW, land.ptsH], [port.ptsH, port.ptsW])
    XCTAssertEqual(min(port.ptsW, port.ptsH), 768)
  }

  /// Fit off: the target is exactly today's (op displayId, else display 1; an id not on screen = nil).
  func testNoFitKeepsTodaysTarget() {
    let s = screens(1194, 834)
    XCTAssertEqual(DisplayMap.captureTarget(fitId: nil, displayId: physicalId, screens: s)?.displayId, physicalId)
    XCTAssertEqual(DisplayMap.captureTarget(fitId: nil, displayId: nil, screens: s)?.displayId, virtualId)
    XCTAssertNil(DisplayMap.captureTarget(fitId: nil, displayId: 99, screens: s))
    XCTAssertNil(DisplayMap.captureTarget(fitId: 98, displayId: physicalId, screens: s), "fit id not on screen = display_gone")
  }
}
