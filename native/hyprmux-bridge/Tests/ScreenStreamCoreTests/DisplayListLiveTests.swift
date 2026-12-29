// HMX-216 RD2-g reopen (owner's Mac mini, Bridge 0.6.71): the helper's screen list comes from CoreGraphics rows, so a
// virtual display made after the helper's first read is found; a fit display missing from the list still has a target.
import XCTest
@testable import ScreenStreamCore

final class DisplayListLiveTests: XCTestCase {
  let physicalId: UInt32 = 2, virtualId: UInt32 = 75
  let fit = FitSize(ptsW: 1194, ptsH: 834, hiDPI: true, refreshHz: 60)

  func testMirroredFitShowsOnlyTheVirtualDisplayAsMain() {
    // D2 .mirrorPhysical: the virtual display is main, the physical one mirrors it
    let rows = [CGDisplayRow(displayId: physicalId, bounds: PointRect(x: 0, y: 0, w: 1194, h: 834), pixelWidth: 2388, mirrorsDisplay: virtualId, isMain: false),
                CGDisplayRow(displayId: virtualId, bounds: PointRect(x: 0, y: 0, w: 1194, h: 834), pixelWidth: 2388, mirrorsDisplay: 0, isMain: true)]
    let s = DisplayMap.screens(fromCG: rows)
    XCTAssertEqual(s.map(\.displayId), [virtualId])
    let g = DisplayMap.captureTarget(fitId: virtualId, displayId: physicalId, screens: s)
    XCTAssertEqual(g, DisplayGeometry(displayId: virtualId, originX: 0, originY: 0, ptsW: 1194, ptsH: 834, nativeW: 2388, nativeH: 1668, scale: 2))
  }

  func testExtendedLayoutKeepsMainFirstAndCGGlobalOrigins() {
    let rows = [CGDisplayRow(displayId: physicalId, bounds: PointRect(x: 1194, y: 0, w: 3008, h: 1692), pixelWidth: 6016, mirrorsDisplay: 0, isMain: false),
                CGDisplayRow(displayId: virtualId, bounds: PointRect(x: 0, y: 0, w: 1194, h: 834), pixelWidth: 2388, mirrorsDisplay: 0, isMain: true)]
    let s = DisplayMap.screens(fromCG: rows)
    XCTAssertEqual(s.map(\.displayId), [virtualId, physicalId])
    XCTAssertEqual(DisplayMap.geometry(n: 2, screens: s),
                   DisplayGeometry(displayId: physicalId, originX: 1194, originY: 0, ptsW: 3008, ptsH: 1692, nativeW: 6016, nativeH: 3384, scale: 2))
  }

  func testFitDisplayNotYetListedTakesTheFitGeometry() {
    // the 0.6.71 helper: its list still held only the physical display, the start answered display_gone
    let stale = DisplayMap.screens(fromCG: [CGDisplayRow(displayId: physicalId, bounds: PointRect(x: 0, y: 0, w: 3008, h: 1692), pixelWidth: 6016, mirrorsDisplay: 0, isMain: true)])
    XCTAssertNil(DisplayMap.captureTarget(fitId: virtualId, displayId: physicalId, screens: stale), "without the fit size: display_gone (0.6.71)")
    XCTAssertEqual(DisplayMap.captureTarget(fitId: virtualId, fitSize: fit, displayId: physicalId, screens: stale),
                   DisplayGeometry(displayId: virtualId, originX: 0, originY: 0, ptsW: 1194, ptsH: 834, nativeW: 2388, nativeH: 1668, scale: 2))
    XCTAssertEqual(DisplayMap.captureTarget(fitId: nil, fitSize: fit, displayId: physicalId, screens: stale)?.displayId, physicalId, "no fit: the asked display")
  }
}
