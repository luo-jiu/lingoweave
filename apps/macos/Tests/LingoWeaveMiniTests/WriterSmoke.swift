import Foundation
import SQLite3

@main
struct WriterSmoke {
    @MainActor static func main() async throws {
        let study = MiniStudyClient()
        let writer = DesktopStudyWriter(study: study)
        let word = MiniWord(spelling: "fixture", meaning: "固定装置")
        var initial = try await study.snapshot()
        if !initial.imported { initial = try await study.importLegacy(study.prepareLegacyImport()) }

        if CommandLine.arguments.last == "legacy-queue" {
            guard let review = initial.reviewRecord else { preconditionFailure("Missing saved review") }
            var resume = MiniStudyAction(type: .pause, target: .review, recordId: review.id)
            resume.paused = false
            let inFlight = MiniStudyCommand(expectedRevision: initial.revision, action: resume)
            let resumed = try await study.perform(inFlight)
            guard let session = resumed.reviewRecord?.session, let word = session.currentWord else {
                preconditionFailure("Missing saved spelling cursor")
            }
            var answer = MiniStudyAction(type: .submitSpelling, target: .review, recordId: review.id, word: word)
            answer.answer = word.spelling
            let queued = MiniReviewInput(action: answer, session: session)!
            let hide = MiniStudyCommand(expectedRevision: resumed.revision,
                                        action: .init(type: .hideCard, target: .daily, word: word))
            let files = study.recoveryDirectory
            let encoder = JSONEncoder()
            try encoder.encode(inFlight).write(to: files.appending(path: "pending-command.json"))
            try encoder.encode([queued]).write(to: files.appending(path: "review-inputs.json"))
            try encoder.encode([hide]).write(to: files.appending(path: "visibility-outbox.json"))
            try await writer.connect(resumed)
            try await writer.whenSettled()
            let saved = try await study.snapshot()
            precondition(saved.reviewRecord?.session.spellingAttempts.count == session.spellingAttempts.count + 1)
            precondition(saved.reviewRecord?.session.spellingAttempts.last?.answer == word.spelling)
            let replay = try await study.perform(inFlight)
            precondition(replay.revision == saved.revision && writer.notice == nil)
            for name in ["pending-command.json", "review-inputs.json", "visibility-outbox.json"] {
                precondition(!FileManager.default.fileExists(atPath: files.appending(path: name).path))
            }
            print("The single writer adopted a committed envelope, an unsent answer and a delayed hide from the old window.")
            return
        }

        if CommandLine.arguments.last == "translation-boundary" {
            try await testTranslationBoundary(writer: writer, study: study, initial: initial)
            return
        }

        if CommandLine.arguments.last == "offline-stage" {
            try await writer.connect(initial)
            let source = MiniApplicationSupport.directory.appending(path: "service/data/mini.sqlite")
            var database: OpaquePointer?
            precondition(sqlite3_open(source.path, &database) == SQLITE_OK)
            precondition(sqlite3_exec(database, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK)
            let record = initial.reviewRecord!
            let word = record.session.currentWord!
            var action = MiniStudyAction(type: .submitSpelling, target: .review, recordId: record.id, word: word)
            action.answer = "fixture-mistake"
            // Simulate an unwritable journal. A stage must never claim local
            // durability until every preceding answer has actually been stored.
            let files = FileManager.default
            let directory = study.recoveryDirectory.appending(path: "card-inputs-v1")
            let held = study.recoveryDirectory.appending(path: "held-journal")
            try files.moveItem(at: directory, to: held)
            writer.enqueue(MiniReviewInput(action: action, session: record.session)!)
            var pause = MiniStudyAction(type: .pause, target: .review, recordId: record.id)
            pause.paused = true
            precondition(writer.observe(pause, occurredAt: .now) != nil)
            let failed = await writer.flushToDisk()
            precondition(!failed)
            try files.moveItem(at: held, to: directory)
            let deadline = ContinuousClock.now + .seconds(2)
            while ContinuousClock.now < deadline {
                let durable = await writer.flushToDisk()
                let count = try FileManager.default.contentsOfDirectory(atPath: directory.path)
                    .filter { $0.hasSuffix(".json") }.count
                if durable, count == 2 {
                    print("Recovered the local answer and pause after a disk failure, while the HTTP writer remained blocked.")
                    // Simulate process exit while the HTTP outcome is still unknown.
                    exit(0)
                }
                try await Task.sleep(for: .milliseconds(10))
            }
            preconditionFailure("The stage intent waited on the HTTP writer.")
        }
        if CommandLine.arguments.last == "offline-resume" {
            try await writer.connect(initial)
            try await writer.whenSettled()
            let restored = try await study.snapshot()
            precondition(restored.reviewRecord?.paused == true)
            precondition(restored.reviewRecord?.session.spellingAttempts.count == 1)
            print("Recovered both ordered actions from disk, preserving one spelling attempt and the pause.")
            return
        }

        if CommandLine.arguments.last == "resume" {
            var exposedRecoveredInput = false
            writer.didUpdate = { _, inputs in exposedRecoveredInput = exposedRecoveredInput || !inputs.isEmpty }
            try await writer.connect(initial)
            let current = try await study.snapshot()
            precondition(current.revision == initial.revision && !exposedRecoveredInput)
            precondition(writer.pending.isEmpty && writer.snapshot?.revision == current.revision)
            print("Restart replayed the exact committed envelope with no duplicate fact or visible input.")
            return
        }

        try await writer.connect(initial)
        var begin = MiniStudyAction(type: .begin, target: .review)
        begin.deck = [word]
        begin.timezone = "Asia/Shanghai"
        let opened = try await writer.perform(begin, occurredAt: .now)
        guard let record = opened.reviewRecord, let currentWord = record.session.currentWord else {
            preconditionFailure("Expected an active review.")
        }
        var choice = MiniStudyAction(type: .chooseJudgment, target: .review, recordId: record.id, word: currentWord)
        choice.judgment = .clear
        let input = MiniReviewInput(action: choice, session: record.session)!
        // A background update changes the ledger between the click and its HTTP
        // command. The writer must rebase only the same prompt and keep its UUID.
        var browse = MiniStudyAction(type: .recordBrowseViews, target: .daily)
        browse.words = [word]
        _ = try await study.perform(MiniStudyCommand(expectedRevision: opened.revision, action: browse))
        writer.enqueue(input)
        precondition(writer.pending.map(\.id) == [input.id])
        try await writer.whenSettled()
        let chosen = try await study.snapshot()
        precondition(chosen.reviewRecord?.session.currentJudgment == .clear)
        precondition(chosen.reviewRecord?.session.judgmentEvents.count == 1 && writer.pending.isEmpty)

        let advance = MiniStudyAction(type: .advanceJudgment, target: .review, recordId: record.id, word: currentWord)
        let next = MiniReviewInput(action: advance, session: chosen.reviewRecord!.session)!
        let command = MiniStudyCommand(requestId: next.id, expectedRevision: chosen.revision, action: advance, occurredAt: next.occurredAt)
        let advanced = try await study.perform(command)
        precondition(advanced.reviewRecord?.session.phase == .spelling)
        // Model the durable bytes left if the process exits after the server commit
        // but before local acknowledgement/removal. A second process reopens this.
        let encoder = JSONEncoder()
        let fixture: [String: Any] = [
            "sequence": 5, "standalone": false,
            "input": try JSONSerialization.jsonObject(with: encoder.encode(next)),
            "command": try JSONSerialization.jsonObject(with: encoder.encode(command))
        ]
        let file = study.recoveryDirectory.appending(path: "card-inputs-v1/0000000000000005-" + next.id.uuidString + ".json")
        try JSONSerialization.data(withJSONObject: fixture).write(to: file, options: .atomic)
        print("Serial writer persisted a stage command and rebased the original answer against an unrelated update.")
    }

    @MainActor
    private static func testTranslationBoundary(writer: DesktopStudyWriter, study: MiniStudyClient,
                                                initial: MiniStudySnapshot) async throws {
        try await writer.connect(initial)
        let deck = Array(MiniWord.starter.prefix(3))
        var plan = MiniStudyAction(type: .setLongTermPlan, target: .daily)
        plan.plan = .init(weekdays: [1, 2, 3, 4, 5, 6, 7], wordLimit: 10, newWordLimit: 3,
                          dailyNewGoal: 3, groupSize: 1, skipTranslation: true)
        _ = try await writer.perform(plan, occurredAt: .now)
        var begin = MiniStudyAction(type: .begin, target: .daily)
        begin.deck = deck
        begin.intent = .learn
        begin.flowVersion = "sliding-window-v2"
        begin.timezone = "Asia/Shanghai"
        let started = try await writer.perform(begin, occurredAt: .now)
        let dayId = started.planning.activeDayId!
        func day() -> MiniDailyDay { writer.snapshot!.ledger.days.first { $0.id == dayId }! }

        enum Transition: CaseIterable { case automaticSkip, manualSkip, enterTranslation }
        for transition in Transition.allCases {
            let missing = day().wordsToPrepare
            if !missing.isEmpty {
                var prepare = MiniStudyAction(type: .addSentences, target: .daily, dayId: dayId)
                prepare.sentences = missing.map { .init(word: $0, english: "Look at the \($0.spelling).", chinese: "看这里。") }
                _ = try await writer.perform(prepare, occurredAt: .now)
            }
            let group = day().flow!.groupId
            let visit = day().memoryWindow!.visit!
            let familiar = MiniStudyAction.window(.windowFamiliar, dayId: dayId, session: .learning, visit: visit, draft: "")
            writer.enqueue(MiniReviewInput(action: familiar, visit: visit)!)
            try await writer.whenSettled()
            let session = day().learning!
            let word = session.currentWord!
            var answer = MiniStudyAction(type: .submitSpelling, target: .daily, dayId: dayId, session: .learning, word: word)
            answer.answer = word.spelling
            answer.advanceAfterCorrect = true
            let finalInput = MiniReviewInput(action: answer, session: session)!
            if transition == .automaticSkip {
                let source = MiniApplicationSupport.directory.appending(path: "service/data/mini.sqlite")
                var database: OpaquePointer?
                precondition(sqlite3_open(source.path, &database) == SQLITE_OK)
                defer { sqlite3_close(database) }
                precondition(sqlite3_exec(database, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK)
                let started = ContinuousClock.now
                writer.enqueue(finalInput)
                let durable = await writer.flushToDisk()
                let elapsed = started.duration(to: .now)
                precondition(durable && writer.pending.contains { $0.id == finalInput.id })
                precondition(day().flow?.groupId == group && day().learning?.phase == .spelling)
                precondition(sqlite3_exec(database, "ROLLBACK", nil, nil, nil) == SQLITE_OK)
                print("Final spelling reached its local save boundary in \(elapsed) with SQLite locked.")
            } else {
                writer.enqueue(finalInput)
                // A background write invalidates the revision used by the stage
                // request without changing the completed spelling group.
                try await writer.whenSettled()
                var browse = MiniStudyAction(type: .recordBrowseViews, target: .daily)
                browse.words = [word]
                _ = try await study.perform(.init(expectedRevision: writer.snapshot!.revision, action: browse))
            }
            if transition == .enterTranslation {
                let enter = MiniStudyAction(type: .completeLearning, target: .daily, dayId: dayId)
                let entered = try await writer.perform(enter, occurredAt: .now)
                precondition(day().phase == .translation)
                let replay = try await writer.perform(enter, occurredAt: .now)
                precondition(replay.revision == entered.revision && writer.notice == nil)
                continue
            }
            let skip = MiniStudyAction.skipGroupTranslation(dayId: dayId, groupId: group)
            _ = try await writer.perform(skip, occurredAt: .now)
            let settled = try await study.snapshot()
            let replay = try await writer.perform(skip, occurredAt: .now)
            precondition(replay.revision == settled.revision && writer.notice == nil)
            let matches = day().flow!.groups.filter { $0.id == group && $0.translationSkipped == true }
            precondition(matches.count == 1 && matches[0].spelling.spellingAttempts.count == 1)
            if transition == .automaticSkip {
                // A delayed observation from the old visit is retained for
                // diagnosis. It must not make the next card display a save error.
                let viewed = MiniStudyAction(type: .recordCardView, target: .daily, dayId: dayId,
                                             session: .learning, word: visit.word)
                writer.enqueue(MiniReviewInput(action: viewed, visit: visit)!)
                try await writer.whenSettled()
                precondition(writer.notice == nil && writer.snapshot?.revision == replay.revision)
                plan.plan?.skipTranslation = false
                _ = try await writer.perform(plan, occurredAt: .now)
            }
        }
        print("Automatic skip, manual skip and entering translation settled once across queued answers, stale views and concurrent revisions.")
    }
}
