import AppKit

/// The cursor shape the helper sends (cursorShape packet): a PNG drawn at 2x (max 64 pt per side, so 128 px) with the
/// hotspot in that PNG's pixels. The app draws it at px / 2 points and anchors it at hot / 2 (RemoteScreenDisplay).
public struct CursorPNG: Equatable {
  public let png: [UInt8]; public let w: Int; public let h: Int; public let hotX: UInt16; public let hotY: UInt16
}

public enum CursorRender {
  /// Largest side of the drawn cursor in points (the app's 2x PNG is at most twice this in pixels).
  public static let maxPt: CGFloat = 64

  public static func png(image img: NSImage, hotSpot: NSPoint) -> CursorPNG? {
    let s = img.size
    guard s.width > 0, s.height > 0 else { return nil }
    let k = min(1, maxPt / max(s.width, s.height))
    let pw = max(Int((s.width * k * 2).rounded()), 1), ph = max(Int((s.height * k * 2).rounded()), 1)
    // HMX-216 #125: never NSImage.draw(in:) into a bitmap. The macOS 26 system cursor's reps declare size = pixel size,
    // and draw(in:) then put the arrow at half size in the lower-left of the canvas (tip 4,44 px, hotspot 10,10 px): the
    // app drew the pointer 17 pt below the Mac's. Ask for the CGImage of the image's own point rect (AppKit picks the rep
    // and scales it to the image's frame) and draw that into the 2x canvas.
    var rect = NSRect(x: 0, y: 0, width: s.width, height: s.height)
    guard let cg = img.cgImage(forProposedRect: &rect, context: nil, hints: nil),
          let space = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(data: nil, width: pw, height: ph, bitsPerComponent: 8, bytesPerRow: 0, space: space,
                              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
    ctx.interpolationQuality = .high
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: pw, height: ph))
    guard let out = ctx.makeImage(), let png = NSBitmapImageRep(cgImage: out).representation(using: .png, properties: [:]) else { return nil }
    func px(_ v: CGFloat, _ cap: Int) -> UInt16 { UInt16(min(max(Int((v * k * 2).rounded()), 0), cap - 1)) }
    return CursorPNG(png: [UInt8](png), w: pw, h: ph, hotX: px(hotSpot.x, pw), hotY: px(hotSpot.y, ph))
  }
}
