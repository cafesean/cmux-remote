import Foundation

/// The update feed (latest.json). Check for Updates reads it; Install (UpdateInstaller) downloads, verifies and
/// swaps the bundle.
public struct UpdateManifest: Decodable, Equatable, Sendable {
  public struct Previous: Decodable, Equatable, Sendable {
    public let version: String
    public let url: String
    public let sha256: String?
  }
  public let version: String
  public let url: String
  public let sha256: String?
  public let previous: Previous?
}

public enum UpdateResult: Equatable {
  case upToDate
  case available(version: String, url: URL)
  case couldNotCheck
}

public struct UpdateOffer: Equatable, Sendable {
  public let version: String
  public let url: URL
  public let sha256: String?
  public init(version: String, url: URL, sha256: String?) { self.version = version; self.url = url; self.sha256 = sha256 }
}

public enum UpdateStatus: Equatable, Sendable {
  case upToDate(current: String)
  case available(UpdateOffer)
  case couldNotCheck

  /// The one line Settings shows after a check.
  public var line: String {
    switch self {
    case .upToDate(let v): return "Up to date (\(v))"
    case .available(let o): return "Version \(o.version) available"
    case .couldNotCheck: return UpdateCheck.couldNotCheckText
    }
  }
}

public enum UpdateCheck {
  public static var manifestURL: URL { BridgeLimits.updateFeedURL }
  public static let couldNotCheckText = "Couldn't check for updates"

  /// HMX23-02: the check result with what Install needs (version, https DMG url, sha256).
  public static func status(_ data: Data?, current: String) -> UpdateStatus {
    guard let data, let m = parse(data), let url = URL(string: m.url), url.scheme == "https" else { return .couldNotCheck }
    guard isNewer(m.version, than: current) else { return .upToDate(current: current) }
    return .available(UpdateOffer(version: m.version, url: url, sha256: m.sha256))
  }

  /// B30-01: the version the feed is compared against: the newer of this process's version and the installed
  /// bundle's on-disk version, so a menu process older than the installed bundle never re-installs what is there.
  public static func current(running: String, installed: String?) -> String {
    guard let installed, isNewer(installed, than: running) else { return running }
    return installed
  }

  public static func parse(_ data: Data) -> UpdateManifest? { try? JSONDecoder().decode(UpdateManifest.self, from: data) }

  public static func evaluate(_ data: Data?, current: String) -> UpdateResult {
    guard let data, let m = parse(data), let url = URL(string: m.url), url.scheme == "https" else { return .couldNotCheck }
    return isNewer(m.version, than: current) ? .available(version: m.version, url: url) : .upToDate
  }

  /// Numeric dotted compare (missing parts = 0).
  public static func isNewer(_ a: String, than b: String) -> Bool {
    let pa = a.split(separator: ".").map { Int($0) ?? 0 }
    let pb = b.split(separator: ".").map { Int($0) ?? 0 }
    for i in 0..<max(pa.count, pb.count) {
      let x = i < pa.count ? pa[i] : 0
      let y = i < pb.count ? pb[i] : 0
      if x != y { return x > y }
    }
    return false
  }

  /// Link for "Update didn't start. Install the previous version".
  public static func previousURL(_ data: Data?) -> URL? {
    guard let data, let p = parse(data)?.previous, let u = URL(string: p.url), u.scheme == "https" else { return nil }
    return u
  }

  public static func fetch(timeout: TimeInterval = BridgeLimits.updateFeedTimeoutSeconds) -> Data? {
    var req = URLRequest(url: manifestURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
    req.httpMethod = "GET"
    let sem = DispatchSemaphore(value: 0)
    final class Box: @unchecked Sendable { var data: Data? }
    let box = Box()
    URLSession.shared.dataTask(with: req) { d, r, _ in
      if let h = r as? HTTPURLResponse, h.statusCode == 200 { box.data = d }
      sem.signal()
    }.resume()
    _ = sem.wait(timeout: .now() + timeout + 1)
    return box.data
  }
}

/// Local server version probe over 127.0.0.1:<PORT>/api/version.
public final class LocalServerProbe: ServerProbe {
  let port: Int
  public init(port: Int) { self.port = port }

  public func bridgeVersion() -> String? {
    guard let url = URL(string: "http://127.0.0.1:\(port)/api/version") else { return nil }
    var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
    req.httpMethod = "GET"
    let sem = DispatchSemaphore(value: 0)
    final class Box: @unchecked Sendable { var v: String? }
    let box = Box()
    URLSession.shared.dataTask(with: req) { d, r, _ in
      if let h = r as? HTTPURLResponse, h.statusCode == 200, let d,
         let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] {
        box.v = obj["bridge"] as? String
      }
      sem.signal()
    }.resume()
    _ = sem.wait(timeout: .now() + 3)
    return box.v
  }
}
