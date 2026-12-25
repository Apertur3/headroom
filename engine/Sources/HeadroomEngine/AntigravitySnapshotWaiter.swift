import Foundation
import CodexBarCore

/// Treat quota-summary cadence coverage as readiness. CodexBarCore's probe is
/// intentionally allowed to return a parseable fallback status while a fresh
/// `agy` is initializing, so this layer retains that useful snapshot but waits
/// for the richer per-group weekly summary before presenting it as complete.
struct AntigravitySnapshotFetch: Sendable {
    let usage: UsageSnapshot

    init(status: AntigravityStatusSnapshot) throws {
        self.usage = try status.toUsageSnapshot()
    }

    init(usage: UsageSnapshot) {
        self.usage = usage
    }
}

enum AntigravitySnapshotWaiter {
    static let weeklyMinutes = 10_080
    static let expectedMeters: Set<String> = ["gemini", "claude-gpt"]

    static func wait(
        timeout: TimeInterval,
        pollNanoseconds: UInt64,
        maximumAttempts: Int? = nil,
        fetch: @escaping (TimeInterval) async throws -> AntigravitySnapshotFetch,
        sleep: @escaping (UInt64) async throws -> Void = { try await Task.sleep(nanoseconds: $0) }) async throws -> AntigravitySnapshotFetch
    {
        let deadline = Date().addingTimeInterval(timeout)
        var lastSnapshot: AntigravitySnapshotFetch?
        var lastError: Error?
        var attempts = 0

        while Date() <= deadline, maximumAttempts.map({ attempts < $0 }) ?? true {
            attempts += 1
            do {
                let remaining = deadline.timeIntervalSinceNow
                guard remaining > 0 else { break }
                let snapshot = try await fetch(remaining)
                lastSnapshot = snapshot
                if isReady(snapshot.usage) {
                    return snapshot
                }
            } catch {
                lastError = error
            }

            guard Date() < deadline,
                  maximumAttempts.map({ attempts < $0 }) ?? true
            else { break }
            try await sleep(pollNanoseconds)
        }

        if let lastSnapshot { return lastSnapshot }
        throw lastError ?? EngineError.noUsage
    }

    static func isReady(_ usage: UsageSnapshot) -> Bool {
        let weeklyMeters = Set(summaryWindows(in: usage)
            .filter { $0.window.windowMinutes == weeklyMinutes }
            .compactMap { meter(for: $0) })
        return weeklyMeters.isSuperset(of: expectedMeters)
    }

    static func summaryWindows(in usage: UsageSnapshot) -> [NamedRateWindow] {
        (usage.extraRateWindows ?? []).filter {
            AntigravityStatusSnapshot.isQuotaSummaryWindowID($0.id)
        }
    }

    static func meter(for window: NamedRateWindow) -> String? {
        let title = window.title.lowercased()
        if title.contains("gemini") { return "gemini" }
        if title.contains("claude") || title.contains("gpt") { return "claude-gpt" }
        return nil
    }
}
