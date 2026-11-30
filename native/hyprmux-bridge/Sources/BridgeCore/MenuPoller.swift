import Foundation

/// k126: the menu app's 5 s poll (launchctl prints, SMAppService register / restart, the 2 s /healthz wait) ran
/// on the main thread. Quit (the menu item or `osascript ... to quit`, an Apple Event) is served by that same
/// main run loop, so during an update, while agents were mid-swap, quit waited behind the poll and timed out.
/// The poll now runs on its own serial queue: one at a time, a burst while one runs folds into one follow-up,
/// and `stop()` (on quit) ends it for good so no late poll re-registers agents an updater is stopping.
public final class MenuPoller<Result>: @unchecked Sendable {
  private let queue: DispatchQueue
  private let work: () -> Result
  private let deliver: (Result) -> Void
  private let lock = NSLock()
  private var inFlight = false
  private var again = false
  private var stopped = false

  /// `deliver` runs on the poll queue; the caller hops to main itself.
  public init(queue: DispatchQueue = DispatchQueue(label: "com.hyprmux.bridge.menu-poll", qos: .utility),
              work: @escaping () -> Result, deliver: @escaping (Result) -> Void) {
    self.queue = queue
    self.work = work
    self.deliver = deliver
  }

  /// Schedules a poll and returns at once. False after `stop()`.
  @discardableResult public func request() -> Bool {
    lock.lock(); defer { lock.unlock() }
    if stopped { return false }
    if inFlight { again = true; return true }
    inFlight = true
    queue.async { [self] in loop() }
    return true
  }

  /// Quit: no poll starts after this, and one still running delivers nothing.
  public func stop() {
    lock.lock(); stopped = true; again = false; lock.unlock()
  }

  public var isStopped: Bool { lock.lock(); defer { lock.unlock() }; return stopped }

  private func loop() {
    while true {
      if isStopped { lock.lock(); inFlight = false; lock.unlock(); return }
      let r = work()
      lock.lock()
      let live = !stopped
      let rerun = live && again
      again = false
      if !rerun { inFlight = false }
      lock.unlock()
      if live { deliver(r) }
      if !rerun { return }
    }
  }
}
