// Real implementations of the RD-2 seams (ScreenStreamCore/VirtualDisplayFit.swift). These touch the live
// WindowServer: never run them from a unit test or on a Mac whose owner has not agreed to the test (spec § 6.3.1).
// Spike: compiled, not yet wired into hm-screen-stream.

import CGVirtualDisplaySPI
import CoreGraphics
import Foundation
import ScreenStreamCore

public final class LiveVirtualDisplayHandle: VirtualDisplayHandle {
  private var display: CGVirtualDisplay?
  public let displayId: UInt32
  init(_ d: CGVirtualDisplay) { display = d; displayId = d.displayID }
  public func close() { display = nil }   // releasing the object removes the display
  deinit { close() }
}

public struct LiveVirtualDisplayFactory: VirtualDisplayFactory {
  public init() {}
  public func available() -> Bool { HMVirtualDisplaySPIAvailable() }

  public func create(name: String, serial: UInt32, size: FitSize) -> VirtualDisplayHandle? {
    guard available() else { return nil }
    let desc = CGVirtualDisplayDescriptor()
    desc.queue = DispatchQueue(label: "hyprmux.virtual-display")
    desc.name = name
    desc.maxPixelsWide = UInt32(size.pxW)
    desc.maxPixelsHigh = UInt32(size.pxH)
    // ~110 ppi at 1x points: only the reported physical size; macOS uses it for the default scale.
    desc.sizeInMillimeters = CGSize(width: Double(size.ptsW) * 25.4 / 110, height: Double(size.ptsH) * 25.4 / 110)
    desc.vendorID = 0x484D   // "HM"; example value, any non-Apple id
    desc.productID = 0x5244  // "RD"
    desc.serialNum = serial  // distinct per device: same name + size + serial = one monitor to macOS
    guard let d = CGVirtualDisplay(descriptor: desc) else { return nil }
    let settings = CGVirtualDisplaySettings()
    settings.hiDPI = size.hiDPI ? 1 : 0
    settings.modes = [CGVirtualDisplayMode(width: UInt(size.ptsW), height: UInt(size.ptsH), refreshRate: FitLimits.refreshHz)]
    guard d.apply(settings) else { return nil }   // d released here -> display removed
    return LiveVirtualDisplayHandle(d)
  }
}

public struct LiveDisplayConfigurator: DisplayConfigurator {
  public init() {}

  public func online() -> [SavedDisplay] {
    var n: UInt32 = 0
    guard CGGetOnlineDisplayList(0, nil, &n) == .success, n > 0 else { return [] }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(n))
    guard CGGetOnlineDisplayList(n, &ids, &n) == .success else { return [] }
    return ids.prefix(Int(n)).map { id in
      let b = CGDisplayBounds(id)
      let m = CGDisplayMirrorsDisplay(id)
      return SavedDisplay(displayId: id, originX: Int32(b.origin.x), originY: Int32(b.origin.y),
                          ptsW: Int32(b.width), ptsH: Int32(b.height), mirrorOf: m == kCGNullDirectDisplay ? nil : m)
    }
  }

  public func commit(_ ops: [ConfigOp], scope: ConfigScope) -> Bool {
    var cfg: CGDisplayConfigRef?
    guard CGBeginDisplayConfiguration(&cfg) == .success, let cfg else { return false }
    for op in ops {
      let r: CGError
      switch op {
      case let .origin(id, x, y): r = CGConfigureDisplayOrigin(cfg, id, x, y)
      case let .mirror(id, of): r = CGConfigureDisplayMirrorOfDisplay(cfg, id, of ?? kCGNullDirectDisplay)
      }
      if r != .success { CGCancelDisplayConfiguration(cfg); return false }
    }
    return CGCompleteDisplayConfiguration(cfg, scope == .appOnly ? .forAppOnly : .forSession) == .success
  }
}
