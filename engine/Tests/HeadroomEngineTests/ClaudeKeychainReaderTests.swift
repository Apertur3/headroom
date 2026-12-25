import XCTest
import CodexBarCore
@testable import headroom_engine

final class AntigravityReadinessTests: XCTestCase {
    func testWaitsForQuotaSummaryUntilBothWeeklyWindowsAreReady() async throws {
        let sequence = SnapshotSequence([partialUsage(), completeUsage()])
        let fetched = try await AntigravitySnapshotWaiter.wait(
            timeout: 1,
            pollNanoseconds: 0,
            maximumAttempts: 2,
            fetch: { _ in await sequence.fetch() },
            sleep: { _ in })

        let fetchCount = await sequence.fetchCount()
        XCTAssertEqual(fetchCount, 2)
        XCTAssertTrue(AntigravitySnapshotWaiter.isReady(fetched.usage))
    }

    func testIncompleteQuotaSummaryStopsAtMaximumAttemptsAndStaysNotReady() async throws {
        let sequence = SnapshotSequence([partialUsage(), partialUsage()])
        let fetched = try await AntigravitySnapshotWaiter.wait(
            timeout: 1,
            pollNanoseconds: 0,
            maximumAttempts: 2,
            fetch: { _ in await sequence.fetch() },
            sleep: { _ in })

        let fetchCount = await sequence.fetchCount()
        XCTAssertEqual(fetchCount, 2)
        XCTAssertFalse(AntigravitySnapshotWaiter.isReady(fetched.usage))
    }

    private func partialUsage() -> UsageSnapshot {
        usage(includeWeekly: false)
    }

    private func completeUsage() -> UsageSnapshot {
        usage(includeWeekly: true)
    }

    private func usage(includeWeekly: Bool) -> UsageSnapshot {
        let reset = Date(timeIntervalSince1970: 1_800_000_000)
        let sessionRows = [
            NamedRateWindow(id: "antigravity-quota-summary-gemini-session", title: "Gemini 5-hour", window: RateWindow(usedPercent: 10, windowMinutes: 300, resetsAt: reset, resetDescription: nil)),
            NamedRateWindow(id: "antigravity-quota-summary-claude-session", title: "Claude/GPT 5-hour", window: RateWindow(usedPercent: 20, windowMinutes: 300, resetsAt: reset, resetDescription: nil)),
        ]
        let weeklyRows = [
            NamedRateWindow(id: "antigravity-quota-summary-gemini-weekly", title: "Gemini weekly", window: RateWindow(usedPercent: 30, windowMinutes: 10_080, resetsAt: reset, resetDescription: nil)),
            NamedRateWindow(id: "antigravity-quota-summary-claude-weekly", title: "Claude/GPT weekly", window: RateWindow(usedPercent: 40, windowMinutes: 10_080, resetsAt: reset, resetDescription: nil)),
        ]
        return UsageSnapshot(primary: sessionRows[0].window, secondary: sessionRows[1].window, extraRateWindows: includeWeekly ? sessionRows + weeklyRows : sessionRows, updatedAt: Date())
    }
}

private actor SnapshotSequence {
    private let snapshots: [UsageSnapshot]
    private var count = 0

    init(_ snapshots: [UsageSnapshot]) {
        self.snapshots = snapshots
    }

    func fetch() -> AntigravitySnapshotFetch {
        let index = min(count, snapshots.count - 1)
        count += 1
        return AntigravitySnapshotFetch(usage: snapshots[index])
    }

    func fetchCount() -> Int { count }
}
