import XCTest
@testable import BridgeCore

/// k126: Quit (menu item or `osascript ... to quit`) is served by the menu app's main run loop. The 5 s poll
/// (launchctl prints, SMAppService register/restart, the 2 s /healthz wait) must never hold that loop, and after
/// quit no further poll may start (it would re-register agents an updater is stopping).
final class MenuPollerK126Tests: XCTestCase {
  func testRequestReturnsAtOnceWhileTheWorkIsSlow() {
    let release = DispatchSemaphore(value: 0)
    let delivered = expectation(description: "delivered")
    let poller = MenuPoller<Int>(work: { _ = release.wait(timeout: .now() + 5); return 1 },
                                 deliver: { _ in delivered.fulfill() })
    let start = Date()
    XCTAssertTrue(poller.request())
    XCTAssertLessThan(Date().timeIntervalSince(start), 0.2, "request() must not wait for the poll work")
    release.signal()
    wait(for: [delivered], timeout: 2)
  }

  func testOverlappingRequestsCoalesceIntoOneFollowUpRun() {
    let release = DispatchSemaphore(value: 0)
    let lock = NSLock()
    var runs = 0
    let done = expectation(description: "two runs")
    done.expectedFulfillmentCount = 2
    let poller = MenuPoller<Int>(work: {
      lock.lock(); runs += 1; let n = runs; lock.unlock()
      if n == 1 { _ = release.wait(timeout: .now() + 5) }
      return n
    }, deliver: { _ in done.fulfill() })
    poller.request()
    poller.request()
    poller.request()
    release.signal()
    wait(for: [done], timeout: 2)
    Thread.sleep(forTimeInterval: 0.1)
    lock.lock(); XCTAssertEqual(runs, 2, "a burst while one poll runs = exactly one follow-up run"); lock.unlock()
  }

  func testStopEndsPollingForGood() {
    let release = DispatchSemaphore(value: 0)
    let lock = NSLock()
    var runs = 0
    var delivered = 0
    let poller = MenuPoller<Int>(work: {
      lock.lock(); runs += 1; lock.unlock()
      _ = release.wait(timeout: .now() + 5)
      return 1
    }, deliver: { _ in lock.lock(); delivered += 1; lock.unlock() })
    poller.request()
    poller.request()              // queued follow-up
    Thread.sleep(forTimeInterval: 0.05)
    poller.stop()                 // quit while the first poll is still running
    release.signal()
    Thread.sleep(forTimeInterval: 0.2)
    XCTAssertFalse(poller.request(), "no poll starts after stop")
    Thread.sleep(forTimeInterval: 0.1)
    lock.lock()
    XCTAssertEqual(runs, 1, "the queued follow-up never runs after stop")
    XCTAssertEqual(delivered, 0, "a poll that finishes after stop delivers nothing")
    lock.unlock()
    XCTAssertTrue(poller.isStopped)
  }
}
