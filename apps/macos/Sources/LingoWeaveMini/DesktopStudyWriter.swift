import Combine
import Darwin
import Foundation

extension MiniReviewInput {
    fileprivate init(standalone action: MiniStudyAction, occurredAt: Date, id: UUID = UUID()) {
        self.id = id
        self.action = action
        self.occurredAt = occurredAt
        self.cursor = nil
        self.windowCursor = nil
        self.dictationAttemptCount = nil
    }
}

/// One file per observed input. Keep the exact HTTP envelope beside its input
/// until the receipt is durable, including across an app exit or lost response.
private struct DesktopStudyRecord: Codable, Sendable {
    struct StageAnchor: Codable, Equatable {
        let day: String?
        let group: UUID?
        let review: UUID?

        init(_ snapshot: MiniStudySnapshot, for target: MiniStudyAction.Target) {
            day = target == .daily ? snapshot.planning.activeDayId : nil
            group = day.flatMap { id in snapshot.ledger.days.first { $0.id == id }?.flow?.groupId }
            review = target == .review ? snapshot.reviewRecord?.id : nil
        }
    }

    let sequence: Int
    let input: MiniReviewInput
    var command: MiniStudyCommand?
    var standalone = false
    var anchor: StageAnchor?
    var name: String { String(format: "%016lld", Int64(sequence)) + "-" + input.id.uuidString + ".json" }

    // Answering the final spelling prompt can settle the whole group in the
    // same transaction. Resolve the queued UI transition by its original group.
    func transitionAlreadyCompleted(in snapshot: MiniStudySnapshot) -> Bool {
        let action = input.action
        guard standalone, action.target == .daily, let dayId = action.dayId,
              let day = snapshot.ledger.days.first(where: { $0.id == dayId }),
              let flow = day.flow else { return false }
        switch action.type {
        case .skipGroupTranslation:
            return flow.groups.contains { $0.id == action.groupId && $0.translationSkipped == true }
        case .completeLearning:
            guard let group = anchor?.group, anchor?.day == dayId else { return false }
            return (flow.groupId == group && day.phase == .translation) || flow.groups.contains { $0.id == group }
        default: return false
        }
    }

    // AI writing material and other observations may advance the revision
    // while the same, unanswered group is still at the translation boundary.
    func atTranslationBoundary(in snapshot: MiniStudySnapshot) -> Bool {
        let action = input.action
        guard standalone, action.type == .skipGroupTranslation || action.type == .completeLearning,
              action.target == .daily, let dayId = action.dayId, dayId == snapshot.planning.activeDayId,
              let day = snapshot.ledger.days.first(where: { $0.id == dayId }), !day.paused, day.writingRequired != false,
              let flow = day.flow, !flow.groupWords.isEmpty,
              anchor?.day == dayId, anchor?.group == flow.groupId,
              action.type != .skipGroupTranslation || action.groupId == flow.groupId else { return false }
        if day.phase == .learning { return day.learning?.phase == .finished }
        return action.type == .skipGroupTranslation && day.phase == .translation &&
            day.translationIndex == day.translationGroupStart && day.translation.count == day.translationGroupStart
    }
}

private actor DesktopStudyJournal {
    let directory: URL
    private var lockFile: Int32 = -1

    init(directory: URL) { self.directory = directory }

    deinit { if lockFile >= 0 { close(lockFile) } }

    func restore(from study: MiniStudyClient) throws -> [DesktopStudyRecord] {
        let files = FileManager.default
        try files.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        if lockFile < 0 {
            let handle = open(directory.appending(path: "owner.lock").path, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
            guard handle >= 0 else { throw CocoaError(.fileWriteUnknown) }
            guard flock(handle, LOCK_EX | LOCK_NB) == 0 else {
                close(handle)
                throw MiniStudyClientError.service("此学习目录已在另一个新版窗口打开。")
            }
            lockFile = handle
        }
        let urls = try files.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "json" }
        var result: [DesktopStudyRecord] = []
        for url in urls {
            let record = try JSONDecoder().decode(DesktopStudyRecord.self, from: Data(contentsOf: url))
            guard record.name == url.lastPathComponent, record.sequence != 0,
                  record.command == nil || record.command?.requestId == record.input.id else {
                throw CocoaError(.fileReadCorruptFile)
            }
            result.append(record)
        }
        try adoptOldQueue(from: study, records: &result)
        guard Set(result.map(\.input.id)).count == result.count, Set(result.map(\.sequence)).count == result.count else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return result.sorted { $0.sequence < $1.sequence }
    }

    // The previous window kept its in-flight envelope, unsent inputs and hides
    // in separate files. Stage all of them before retiring any source file. A
    // relaunch halfway through can recognize the files already adopted by ID.
    private func adoptOldQueue(from study: MiniStudyClient, records: inout [DesktopStudyRecord]) throws {
        let inputs = try study.pendingReviewInputs()
        let hides = try study.pendingCardHides()
        let inFlight = try study.pendingCommand()
        var older: [DesktopStudyRecord] = []
        var seen: Set<UUID> = []
        func adopt(_ input: MiniReviewInput, _ command: MiniStudyCommand?, standalone: Bool) {
            guard seen.insert(input.id).inserted else { return }
            // Negative positions put historical inputs ahead of the current journal.
            older.append(.init(sequence: Int.min / 2 + older.count, input: input,
                               command: command, standalone: standalone))
        }
        func adoptCommand(_ command: MiniStudyCommand) {
            if let input = inputs.first(where: { $0.id == command.requestId }) {
                adopt(input, command, standalone: false)
            } else {
                // Older command formats can omit the timestamp. Send that saved
                // envelope exactly, without using the import time for a rebase.
                let input = MiniReviewInput(standalone: command.action, occurredAt: command.occurredAt ?? .now,
                                            id: command.requestId)
                adopt(input, command, standalone: true)
            }
        }
        if let inFlight { adoptCommand(inFlight) }
        for input in inputs { adopt(input, nil, standalone: false) }
        for hide in hides { adoptCommand(hide) }
        var savedIDs = Set(records.map(\.input.id))
        for record in older where savedIDs.insert(record.input.id).inserted {
            try store(record)
            records.append(record)
        }
        try study.clearAdoptedInputs()
    }

    func store(_ record: DesktopStudyRecord) throws {
        try JSONEncoder().encode(record).write(to: directory.appending(path: record.name), options: .atomic)
    }

    func finish(_ record: DesktopStudyRecord, rejected: Bool) throws {
        let source = directory.appending(path: record.name)
        if rejected {
            let rejectedDirectory = directory.appending(path: "unapplied", directoryHint: .isDirectory)
            try FileManager.default.createDirectory(at: rejectedDirectory, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
            try FileManager.default.moveItem(at: source, to: rejectedDirectory.appending(path: record.name))
        } else {
            try FileManager.default.removeItem(at: source)
        }
    }
}

@MainActor
final class DesktopStudyWriter: ObservableObject {
    @Published private(set) var snapshot: MiniStudySnapshot?
    @Published private(set) var pending: [MiniReviewInput] = []
    @Published private(set) var ready = false
    @Published private(set) var notice: String?
    var didUpdate: ((MiniStudySnapshot, [MiniReviewInput]) -> Void)?

    private let study: MiniStudyClient
    private let audio: MiniAudioClient
    private let journal: DesktopStudyJournal
    private var records: [DesktopStudyRecord] = []
    private var initialWrites: [UUID: Task<Void, Error>] = [:]
    private var writeTail: Task<Void, Error>?
    private var stageResults: [UUID: CheckedContinuation<MiniStudySnapshot, Error>] = [:]
    private var sequence = 0
    private var running = false
    private var connection: Task<Void, Error>?
    private var deferredSnapshot: MiniStudySnapshot?
    private var waiters: [CheckedContinuation<Void, Error>] = []
    private var lastFailure: Error?

    init(study: MiniStudyClient = MiniStudyClient()) {
        self.study = study
        audio = MiniAudioClient(study: study)
        journal = DesktopStudyJournal(directory: study.recoveryDirectory.appending(path: "card-inputs-v1"))
    }

    func connect(_ initial: MiniStudySnapshot) async throws {
        if ready {
            receive(initial)
            if records.isEmpty { notice = nil }
            return
        }
        if let connection { try await connection.value; receive(initial); return }
        let task = Task {
            records = try await journal.restore(from: study)
            sequence = max(0, records.last?.sequence ?? 0)
            snapshot = initial
            // SQLite may already have applied this envelope. Obtain its idempotent
            // receipt before exposing recovered inputs to the presentation layer.
            if let head = records.first, head.command != nil || head.input.localAudio != nil {
                try await dispatch(head)
            }
            ready = true
            publish()
            startDraining()
        }
        connection = task
        defer { connection = nil }
        try await task.value
    }

    func receive(_ newer: MiniStudySnapshot) {
        guard newer.revision >= (snapshot?.revision ?? -1) else { return }
        // An external refresh can include our in-flight request before its HTTP
        // response arrives. Present it when removing that input from the projection.
        if running || !ready {
            if newer.revision >= (deferredSnapshot?.revision ?? -1) { deferredSnapshot = newer }
        } else {
            snapshot = newer
            publish()
        }
    }

    func enqueue(_ start: MiniLocalAudioStart) { enqueue(MiniReviewInput(localAudio: start)) }

    func enqueue(_ input: MiniReviewInput) {
        guard ready, !records.contains(where: { $0.input.id == input.id }) else { return }
        sequence += 1
        let record = DesktopStudyRecord(sequence: sequence, input: input)
        pending.append(input)
        append(record)
    }

    func perform(_ action: MiniStudyAction, occurredAt: Date) async throws -> MiniStudySnapshot {
        guard let record = standalone(action, at: occurredAt) else { throw MiniStudyClientError.unavailable }
        return try await withCheckedThrowingContinuation { waiter in
            stageResults[record.input.id] = waiter
            append(record)
        }
    }

    @discardableResult
    func observe(_ action: MiniStudyAction, occurredAt: Date) -> UUID? {
        guard let record = standalone(action, at: occurredAt) else { return nil }
        append(record)
        return record.input.id
    }

    private func standalone(_ action: MiniStudyAction, at occurredAt: Date) -> DesktopStudyRecord? {
        guard ready, let snapshot else { return nil }
        sequence += 1
        return DesktopStudyRecord(sequence: sequence, input: .init(standalone: action, occurredAt: occurredAt),
                                  standalone: true, anchor: .init(snapshot, for: action.target))
    }

    private func append(_ record: DesktopStudyRecord) {
        records.append(record)
        // Maintain file creation order even if the app exits halfway through a burst.
        let prior = writeTail
        let write = Task {
            try await prior?.value
            try await journal.store(record)
        }
        initialWrites[record.input.id] = write
        writeTail = write
        startDraining()
    }

    func flushToDisk() async -> Bool {
        // Stage navigation and quit wait exclusively for inputs already queued
        // at this boundary. HTTP dispatch can remain offline indefinitely.
        let ids = records.map(\.input.id)
        do {
            try await awaitLocalWrites(ids)
        } catch {
            retryLocalWrites()
            do {
                try await awaitLocalWrites(ids)
            } catch {
                notice = "操作暂未写入本机，请保留窗口并重试。"
                return false
            }
        }
        return true
    }

    private func awaitLocalWrites(_ ids: [UUID]) async throws {
        for id in ids {
            if let write = initialWrites[id] { try await write.value }
        }
    }

    // One failed append also stops its successors to preserve the recoverable
    // prefix. Rebuild that chain in order, including when HTTP is unavailable.
    // Never write an original input again once its successful append is known:
    // the dispatcher may have replaced it with an exact command envelope.
    private func retryLocalWrites() {
        var prior: Task<Void, Error>?
        for record in records {
            guard let original = initialWrites[record.input.id] else { continue }
            let predecessor = prior
            let retry = Task {
                try await predecessor?.value
                do { try await original.value }
                catch { try await journal.store(record) }
            }
            initialWrites[record.input.id] = retry
            prior = retry
        }
        writeTail = prior
    }

    func whenSettled() async throws {
        guard ready else { throw MiniStudyClientError.unavailable }
        guard !records.isEmpty else { return }
        if let lastFailure { throw lastFailure }
        try await withCheckedThrowingContinuation { waiters.append($0) }
    }

    private func awaitInitialWrite(_ record: DesktopStudyRecord) async throws {
        guard let write = initialWrites[record.input.id] else { return }
        do {
            try await write.value
            initialWrites[record.input.id] = nil
        } catch {
            retryLocalWrites()
            throw error
        }
    }

    private func startDraining() {
        guard ready, !running, !records.isEmpty else { return }
        running = true
        Task {
            var failures = 0
            while let record = records.first {
                do {
                    try await awaitInitialWrite(record)
                    try await dispatch(record)
                    failures = 0
                    lastFailure = nil
                    publish()
                } catch {
                    lastFailure = error
                    notice = "正在重试保存学习记录。"
                    finishWaiters(error)
                    if let network = error as? URLError, network.code == .cannotConnectToHost {
                        try? await study.ensureBundledService()
                    }
                    failures = min(failures + 1, 6)
                    try? await Task.sleep(for: .seconds(1 << (failures - 1)))
                }
            }
            running = false
            writeTail = nil
            finishWaiters(nil)
        }
    }

    private func dispatch(_ original: DesktopStudyRecord, rebaseCount: Int = 0) async throws {
        guard let base = snapshot else { throw MiniStudyClientError.unavailable }
        var record = original
        let latest: MiniStudySnapshot?
        do {
            if record.transitionAlreadyCompleted(in: base) {
                latest = base
            } else if let start = record.input.localAudio {
                let receipt = try await audio.observed(start)
                latest = (receipt.learningRevision ?? -1) > base.revision ? try await study.snapshot() : nil
            } else {
                if record.command == nil {
                    let eligible = record.standalone
                        ? (record.input.action.type == .hideCard || record.anchor == .init(base, for: record.input.action.target))
                        : record.input.matches(base)
                    guard eligible else {
                        try await reject(record, current: base)
                        return
                    }
                    record.command = envelope(for: record, revision: base.revision)
                    try await journal.store(record)
                    records[0] = record
                }
                guard let command = record.command else { throw MiniStudyClientError.invalidResponse }
                latest = try await study.perform(command)
            }
        } catch MiniStudyClientError.conflict {
            let current = try await study.snapshot()
            if record.transitionAlreadyCompleted(in: current) {
                try await acknowledge(record, current: current)
                return
            }
            if await canRebase(record, before: base, after: current) {
                // An explicit revision conflict means the server did not accept this
                // envelope. Preserve its input ID, prompt identity and original time.
                record.command = envelope(for: record, revision: current.revision)
                try await journal.store(record)
                records[0] = record
                snapshot = current
                // A continuously changing background service gets the ordinary
                // retry backoff rather than an unbounded immediate POST loop.
                guard rebaseCount < 2 else { throw MiniStudyClientError.conflict }
                try await dispatch(record, rebaseCount: rebaseCount + 1)
                return
            }
            try await reject(record, current: current)
            return
        } catch MiniStudyClientError.rejected {
            try await reject(record, current: study.snapshot())
            return
        } catch MiniStudyClientError.commandRejected(let reason) {
            try await reject(record, current: study.snapshot(), reason: reason)
            return
        } catch MiniStudyClientError.staleAudio {
            try await reject(record, current: study.snapshot())
            return
        } catch MiniStudyClientError.service(let reason) {
            // HTTP 4xx with an explicit domain error is a final rejection.
            try await reject(record, current: study.snapshot(), reason: reason)
            return
        }
        try await acknowledge(record, current: latest)
    }

    private func canRebase(_ record: DesktopStudyRecord, before: MiniStudySnapshot, after: MiniStudySnapshot) async -> Bool {
        guard record.input.localAudio == nil, let command = record.command, command.occurredAt != nil,
              after.revision > command.expectedRevision else { return false }
        if record.input.matches(after) || record.atTranslationBoundary(in: after) { return true }
        guard record.standalone, record.anchor != nil || command.action.type == .hideCard else { return false }
        // The fallback compares the complete service histories, including fields
        // the native UI does not use. Keep that conflict-only work off the UI actor.
        return await Task.detached(priority: .utility) {
            MiniStudyClient.eligibleRebase(command: command, before: before, after: after)
        }.value
    }

    private func acknowledge(_ record: DesktopStudyRecord, current latest: MiniStudySnapshot?) async throws {
        try await journal.finish(record, rejected: false)
        records.removeFirst()
        if let latest, latest.revision >= (snapshot?.revision ?? -1) { snapshot = latest }
        if let latest { stageResults.removeValue(forKey: record.input.id)?.resume(returning: latest) }
        notice = nil
    }

    private func envelope(for record: DesktopStudyRecord, revision: Int) -> MiniStudyCommand {
        MiniStudyCommand(requestId: record.input.id, expectedRevision: revision,
                         action: record.input.action, occurredAt: record.input.occurredAt)
    }

    private func reject(_ record: DesktopStudyRecord, current: MiniStudySnapshot, reason: String? = nil) async throws {
        if record.transitionAlreadyCompleted(in: current) {
            try await acknowledge(record, current: current)
            return
        }
        try await journal.finish(record, rejected: true)
        records.removeFirst()
        snapshot = current
        // A superseded visibility observation stays archived for diagnostics. A
        // learner cannot retry it by rereading the card or submitting an answer.
        if record.input.action.type == .recordCardView || record.input.action.type == .hideCard {
            notice = nil
            stageResults.removeValue(forKey: record.input.id)?.resume(returning: current)
            return
        }
        let message = (reason ?? "这次操作对应的题目已变化。") + "原始记录已保留在本机。"
        notice = message
        let error = MiniStudyClientError.commandRejected(message)
        stageResults.removeValue(forKey: record.input.id)?.resume(throwing: error)
        finishWaiters(error)
    }

    private func publish() {
        if let deferredSnapshot, deferredSnapshot.revision >= (snapshot?.revision ?? -1) {
            snapshot = deferredSnapshot
        }
        deferredSnapshot = nil
        pending = records.compactMap { $0.standalone ? nil : $0.input }
        if let snapshot { didUpdate?(snapshot, pending) }
    }

    private func finishWaiters(_ error: Error?) {
        let waiting = waiters
        waiters.removeAll()
        for waiter in waiting {
            if let error { waiter.resume(throwing: error) }
            else { waiter.resume() }
        }
    }
}
