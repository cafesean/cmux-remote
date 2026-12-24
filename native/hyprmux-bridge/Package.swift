// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "HyprMuxBridge",
  platforms: [.macOS(.v13)],
  products: [
    .library(name: "BridgeCore", targets: ["BridgeCore"]),
    .executable(name: "HyprMuxBridge", targets: ["HyprMuxBridge"]),
    .executable(name: "hm-screen-stream", targets: ["HMScreenStream"]),
    .executable(name: "hm-key-tap", targets: ["HMKeyTap"]),
  ],
  targets: [
    .target(name: "BridgeCore"),
    .executableTarget(name: "HyprMuxBridge", dependencies: ["BridgeCore"]),
    .testTarget(name: "BridgeCoreTests", dependencies: ["BridgeCore"]),
    // Screen capture + H.264 helper. Pure, testable logic lives in ScreenStreamCore.
    .target(name: "ScreenStreamCore"),
    .executableTarget(name: "HMScreenStream", dependencies: ["ScreenStreamCore", "VirtualDisplayLive", "BridgeCore"]),
    // HMX k110 step 2: system key combos (⌘Tab, ⌘Space, ⌘`) caught on the VIEWING Mac while Remote Desktop has focus.
    .executableTarget(name: "HMKeyTap", dependencies: ["ScreenStreamCore"]),
    .testTarget(name: "ScreenStreamCoreTests", dependencies: ["ScreenStreamCore"]),
    // RD-2 (HMX-216 p57 § 6.3): private CGVirtualDisplay SPI declarations + the live seams. Tests never link these.
    .target(name: "CGVirtualDisplaySPI"),
    .target(name: "VirtualDisplayLive", dependencies: ["ScreenStreamCore", "CGVirtualDisplaySPI"]),
  ]
)
