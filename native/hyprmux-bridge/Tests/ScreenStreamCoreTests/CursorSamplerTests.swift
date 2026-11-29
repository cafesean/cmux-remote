import Foundation
import XCTest
@testable import ScreenStreamCore

// Copy of the app's decode (cmux-remote-app modules/remote-screen/ios/Core/RemoteScreenWire.swift:72-77, 103-109):
// three-parser rule, the helper's bytes must decode with the app's own reads.
private func rd8(_ d: Data, _ o: Int) -> UInt8 { d[d.startIndex + o] }
private func rd16(_ d: Data, _ o: Int) -> UInt16 { (UInt16(rd8(d, o)) << 8) | UInt16(rd8(d, o + 1)) }
private func rd32(_ d: Data, _ o: Int) -> UInt32 {
  (UInt32(rd8(d, o)) << 24) | (UInt32(rd8(d, o + 1)) << 16) | (UInt32(rd8(d, o + 2)) << 8) | UInt32(rd8(d, o + 3))
}
private func sub(_ d: Data, _ o: Int, _ n: Int) -> Data { d.subdata(in: (d.startIndex + o)..<(d.startIndex + o + n)) }
private func appCursorPos(_ p: Data) -> (fx: Float, fy: Float, visible: Bool, shapeId: UInt16)? {
  guard p.count == 11 else { return nil }
  return (Float(bitPattern: rd32(p, 0)), Float(bitPattern: rd32(p, 4)), rd8(p, 8) != 0, rd16(p, 9))
}
private func appCursorShape(_ p: Data) -> (shapeId: UInt16, hotX: UInt16, hotY: UInt16, png: Data)? {
  guard p.count >= 6 else { return nil }
  return (rd16(p, 0), rd16(p, 2), rd16(p, 4), sub(p, 6, p.count - 6))
}

// Example display: 1440x900 pt at origin (0,0), second display to the right at (1440,0) 1920x1080.
private let main = DisplayGeometry(displayId: 1, originX: 0, originY: 0, ptsW: 1440, ptsH: 900, nativeW: 2880, nativeH: 1800, scale: 2)
private let right = DisplayGeometry(displayId: 2, originX: 1440, originY: 0, ptsW: 1920, ptsH: 1080, nativeW: 1920, nativeH: 1080, scale: 1)

final class CursorSamplerTests: XCTestCase {
  func testFractionOnDisplay() {
    let f = CursorMap.fraction(x: 720, y: 225, in: main)
    XCTAssertEqual(f.fx, 0.5); XCTAssertEqual(f.fy, 0.25); XCTAssertTrue(f.visible)
  }

  func testFractionPerDisplayAndOffDisplay() {
    let onRight = CursorMap.fraction(x: 1440 + 960, y: 540, in: right)
    XCTAssertEqual(onRight.fx, 0.5); XCTAssertEqual(onRight.fy, 0.5); XCTAssertTrue(onRight.visible)
    let off = CursorMap.fraction(x: 2000, y: 100, in: main) // pointer on the other display
    XCTAssertFalse(off.visible); XCTAssertEqual(off.fx, 1)
    XCTAssertFalse(CursorMap.fraction(x: .nan, y: 0, in: main).visible)
  }

  func testInverseOfInputPoint() {
    let pt = DisplayMap.inputPoint(fx: 0.3, fy: 0.7, in: right)
    let f = CursorMap.fraction(x: pt.x, y: pt.y, in: right)
    XCTAssertEqual(Double(f.fx), 0.3, accuracy: 1e-6); XCTAssertEqual(Double(f.fy), 0.7, accuracy: 1e-6)
  }

  func testEmitsOnlyOnChange() {
    var s = CursorSampler()
    XCTAssertNotNil(s.sample(x: 10, y: 10, shapeId: 5, in: main, now: 0))
    XCTAssertNil(s.sample(x: 10, y: 10, shapeId: 5, in: main, now: 20_000))      // same value
    XCTAssertNotNil(s.sample(x: 10, y: 10, shapeId: 6, in: main, now: 40_000))   // shape change alone
    XCTAssertNotNil(s.sample(x: 11, y: 10, shapeId: 6, in: main, now: 60_000))   // move
    XCTAssertEqual(s.sample(x: 5000, y: 10, shapeId: 6, in: main, now: 80_000)?.visible, false) // left the display
  }

  func testRateCappedAt60Hz() {
    var s = CursorSampler()
    XCTAssertNotNil(s.sample(x: 1, y: 1, shapeId: 0, in: main, now: 1_000_000))
    XCTAssertNil(s.sample(x: 2, y: 1, shapeId: 0, in: main, now: 1_015_999))     // < 16 ms
    XCTAssertNotNil(s.sample(x: 3, y: 1, shapeId: 0, in: main, now: 1_016_000))
    var sent = 0
    for i in 0..<1000 { if s.sample(x: Double(i), y: 1, shapeId: 0, in: main, now: 2_000_000 + UInt64(i) * 1000) != nil { sent += 1 } }
    XCTAssertLessThanOrEqual(sent, 63) // 1 s of 1 kHz moves -> at most ~60
  }

  func testResetResendsSameValue() {
    var s = CursorSampler()
    XCTAssertNotNil(s.sample(x: 1, y: 1, shapeId: 0, in: main, now: 0))
    s.reset()
    XCTAssertNotNil(s.sample(x: 1, y: 1, shapeId: 0, in: main, now: 1))
  }

  func testCursorPosBytesAndAppDecode() {
    let b = CursorPos(fx: 0.5, fy: 0.25, visible: true, shapeId: 0xBEEF).payload
    // 0.5 = 0x3F000000, 0.25 = 0x3E800000, visible 01, shapeId beef
    XCTAssertEqual(b, [0x3F, 0, 0, 0, 0x3E, 0x80, 0, 0, 0x01, 0xBE, 0xEF])
    let pkt = Packet(type: .cursorPos, gen: 3, seq: 9, captureTs: 77, payload: b)
    let back = try! Packet.decode(pkt.encode())
    XCTAssertEqual(back.type.rawValue, 2)
    let d = appCursorPos(Data(back.payload))!
    XCTAssertEqual(d.fx, 0.5); XCTAssertEqual(d.fy, 0.25); XCTAssertTrue(d.visible); XCTAssertEqual(d.shapeId, 0xBEEF)
    XCTAssertEqual(appCursorPos(Data(CursorPos(fx: 1, fy: 0, visible: false, shapeId: 0).payload))?.visible, false)
  }

  func testCursorShapeBytesAndAppDecode() {
    let png: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 1, 2, 3]
    let b = CursorShapePayload.encode(shapeId: 0x1234, hotX: 8, hotY: 300, png: png)
    XCTAssertEqual(Array(b[0..<6]), [0x12, 0x34, 0x00, 0x08, 0x01, 0x2C])
    let back = try! Packet.decode(Packet(type: .cursorShape, gen: 1, seq: 0, payload: b).encode())
    XCTAssertEqual(back.type.rawValue, 3)
    let d = appCursorShape(Data(back.payload))!
    XCTAssertEqual(d.shapeId, 0x1234); XCTAssertEqual(d.hotX, 8); XCTAssertEqual(d.hotY, 300); XCTAssertEqual([UInt8](d.png), png)
  }

  func testShapeIdStableNonZeroAndDistinct() {
    let a: [UInt8] = Array(repeating: 7, count: 300), b: [UInt8] = Array(repeating: 8, count: 300)
    XCTAssertEqual(CursorShapeId.of(a), CursorShapeId.of(a))
    XCTAssertNotEqual(CursorShapeId.of(a), CursorShapeId.of(b))
    XCTAssertNotEqual(CursorShapeId.of([]), 0)
  }

  func testShapeOncePerIdPerGenAndResendOnNewGen() {
    var l = CursorShapeLedger()
    XCTAssertEqual(l.observe(id: 1, payload: [1]).count, 1)   // arrow
    XCTAssertEqual(l.observe(id: 1, payload: [1]).count, 0)
    XCTAssertEqual(l.observe(id: 2, payload: [2]).count, 1)   // I-beam
    XCTAssertEqual(l.observe(id: 1, payload: [1]).count, 0)   // back to arrow: app has it cached (R5)
    XCTAssertEqual(l.newGen(), [[1], [2]])                     // new viewer gen: all known re-sent
    XCTAssertEqual(l.observe(id: 2, payload: [2]).count, 0)
  }

  func testShapeLedgerBounded() {
    var l = CursorShapeLedger()
    for i in 1...40 { _ = l.observe(id: UInt16(i), payload: [UInt8(i)]) }
    XCTAssertEqual(l.known.count, CursorShapeLedger.maxKnown)
    XCTAssertEqual(l.observe(id: 1, payload: [1]).count, 1) // evicted, so sent again
  }
}
