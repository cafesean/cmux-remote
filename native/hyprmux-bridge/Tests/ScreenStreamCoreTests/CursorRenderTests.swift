import AppKit
import XCTest
@testable import ScreenStreamCore

/// HMX-216 #125 (owner 12-30 on TF 363: "the mouse pointer not tracking with finger position"; k353 12-28: "the cursor
/// ... is lower and to the right of the dot"). Measured on the test VM (macOS 26, 1024x768): the Remote Desktop cursor
/// drawn by the app sat 0.06 of the picture (about 17 pt on an iPhone) below the real Mac pointer. NSCursor.currentSystem
/// is a 28x40 pt image (hotspot 5,5) whose bitmap reps each declare size = pixel size (28x40, 56x80, 140x200, 280x400);
/// NSImage.draw(in:) into the 2x bitmap drew it at half size in the lower-left of the canvas (arrow tip at px 4,44 while
/// the hotspot said 10,10), so the app, which anchors the PNG at the hotspot, drew the arrow 17 pt low and half size.
final class CursorRenderTests: XCTestCase {
  /// The cursor as macOS 26 hands it over: reps sized in pixels, an opaque arrow box from (4,4) to (14,21) at 1x.
  private func macOS26Cursor() -> NSImage {
    let img = NSImage(size: NSSize(width: 28, height: 40))
    for scale in [1, 2, 5, 10] {
      let w = 28 * scale, h = 40 * scale
      let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h, bitsPerSample: 8, samplesPerPixel: 4,
                                 hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
      rep.size = NSSize(width: w, height: h)   // what the system cursor reps declare
      for y in (4 * scale)..<(21 * scale) { for x in (4 * scale)..<(14 * scale) {
        rep.setColor(NSColor(deviceRed: 0, green: 0, blue: 0, alpha: 1), atX: x, y: y)   // y from the top row
      } }
      img.addRepresentation(rep)
    }
    return img
  }

  /// First opaque pixel (top-left origin) of a PNG.
  private func firstOpaque(_ png: [UInt8]) -> (x: Int, y: Int)? {
    guard let rep = NSBitmapImageRep(data: Data(png)) else { return nil }
    var top: Int?, left: Int?
    outer: for y in 0..<rep.pixelsHigh { for x in 0..<rep.pixelsWide where (rep.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0.5 { top = y; break outer } }
    outer2: for x in 0..<rep.pixelsWide { for y in 0..<rep.pixelsHigh where (rep.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0.5 { left = x; break outer2 } }
    guard let top, let left else { return nil }
    return (left, top)
  }

  func testArrowTipSitsOnTheHotspotPixel() throws {
    let c = try XCTUnwrap(CursorRender.png(image: macOS26Cursor(), hotSpot: NSPoint(x: 5, y: 5)))
    XCTAssertEqual(c.w, 56); XCTAssertEqual(c.h, 80)
    XCTAssertEqual(c.hotX, 10); XCTAssertEqual(c.hotY, 10)
    let tip = try XCTUnwrap(firstOpaque(c.png))
    // the arrow box starts at 4 pt = 8 px; the hotspot (10 px) is 1 pt inside it. Base drew it at (4, 44).
    XCTAssertEqual(tip.x, 8, accuracy: 1); XCTAssertEqual(tip.y, 8, accuracy: 1)
  }

  /// The live system cursor, when this run has one (a GUI session): its tip is within 3 px of the hotspot.
  func testLiveSystemCursorTipNearHotspot() throws {
    guard let cur = NSCursor.currentSystem else { throw XCTSkip("no system cursor in this session") }
    let c = try XCTUnwrap(CursorRender.png(image: cur.image, hotSpot: cur.hotSpot))
    let tip = try XCTUnwrap(firstOpaque(c.png))
    XCTAssertLessThanOrEqual(abs(tip.x - Int(c.hotX)), 3, "tip \(tip) hot \(c.hotX),\(c.hotY) png \(c.w)x\(c.h)")
    XCTAssertLessThanOrEqual(abs(tip.y - Int(c.hotY)), 3, "tip \(tip) hot \(c.hotX),\(c.hotY) png \(c.w)x\(c.h)")
  }
}
