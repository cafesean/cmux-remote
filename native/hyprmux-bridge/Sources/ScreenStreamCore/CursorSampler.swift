// k220-P1: the Mac cursor sent to the viewer (p43 §4.4). Pure: the helper feeds it CG global points and
// cursor images; it decides what to send. No AppKit, so it is unit tested without a screen.

/// One cursorPos value as sent on the wire.
public struct CursorPos: Equatable {
  public var fx: Float, fy: Float, visible: Bool, shapeId: UInt16
  public init(fx: Float, fy: Float, visible: Bool, shapeId: UInt16) {
    self.fx = fx; self.fy = fy; self.visible = visible; self.shapeId = shapeId
  }
  public var payload: [UInt8] { CursorPosPayload.encode(fx: fx, fy: fy, visible: visible, shapeId: shapeId) }
}

public enum CursorMap {
  /// CG global point -> fraction of the display's points rectangle (inverse of DisplayMap.inputPoint).
  /// Off this display: visible false, fraction clamped to the nearest edge.
  public static func fraction(x: Double, y: Double, in g: DisplayGeometry) -> (fx: Float, fy: Float, visible: Bool) {
    guard x.isFinite, y.isFinite, g.ptsW > 0, g.ptsH > 0 else { return (0, 0, false) }
    let rx = (x - g.originX) / g.ptsW, ry = (y - g.originY) / g.ptsH
    let visible = rx >= 0 && rx < 1 && ry >= 0 && ry < 1
    return (Float(min(max(rx, 0), 1)), Float(min(max(ry, 0), 1)), visible)
  }
}

/// Position sampler: at most one sample per 16 ms (60 Hz), and a value only when fx/fy/visible/shapeId change.
public struct CursorSampler {
  public static let minIntervalUs: UInt64 = 16_000
  public private(set) var last: CursorPos?
  var lastSampleAt: UInt64?
  public init() {}

  /// New viewer gen: forget the last value so the next sample is sent again.
  public mutating func reset() { last = nil; lastSampleAt = nil }

  public mutating func sample(x: Double, y: Double, shapeId: UInt16, in g: DisplayGeometry, now: UInt64) -> CursorPos? {
    if let t = lastSampleAt, now &- t < Self.minIntervalUs { return nil }
    lastSampleAt = now
    let f = CursorMap.fraction(x: x, y: y, in: g)
    let p = CursorPos(fx: f.fx, fy: f.fy, visible: f.visible, shapeId: shapeId)
    guard p != last else { return nil }
    last = p
    return p
  }
}

public enum CursorShapeId {
  /// 16-bit id of a PNG: FNV-1a 32 folded to 16 bits. Never 0 (0 = "no shape" in cursorPos).
  public static func of(_ png: [UInt8]) -> UInt16 {
    var h: UInt32 = 0x811C_9DC5
    for b in png { h = (h ^ UInt32(b)) &* 0x0100_0193 }
    let id = UInt16(truncatingIfNeeded: h >> 16) ^ UInt16(truncatingIfNeeded: h)
    return id == 0 ? 1 : id
  }
}

/// Shape ledger: each shape id goes out once per viewer gen; a new gen re-sends every known shape (R5: the app
/// caches shapes by id, so arrow -> I-beam -> arrow switches back without a re-send inside a gen).
public struct CursorShapeLedger {
  public static let maxKnown = 32
  public private(set) var known: [UInt16: [UInt8]] = [:]   // id -> type 3 payload
  var order: [UInt16] = []
  var sent: Set<UInt16> = []
  public init() {}

  /// Payloads to send now for this shape (empty when already sent in this gen).
  public mutating func observe(id: UInt16, payload: @autoclosure () -> [UInt8]) -> [[UInt8]] {
    if known[id] == nil {
      known[id] = payload(); order.append(id)
      if order.count > Self.maxKnown { let old = order.removeFirst(); known[old] = nil; sent.remove(old) }
    }
    guard !sent.contains(id), let p = known[id] else { return [] }
    sent.insert(id)
    return [p]
  }

  /// New gen: every known shape is sent again, oldest first.
  public mutating func newGen() -> [[UInt8]] {
    sent = Set(order)
    return order.compactMap { known[$0] }
  }
}
