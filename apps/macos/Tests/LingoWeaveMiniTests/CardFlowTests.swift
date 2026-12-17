import Foundation

@main
@MainActor
struct CardFlowTests {
    static func main() async throws {
        try await testReviewWithoutReceipts()
        testMemoryAndSpelling()
        testFinalSpellingBeforeReceipt()
        testLegacyRoundOrders()
        testNavigation()
        print("Review Next, rapid actions, stale double-clicks, legacy round boundaries, dictation and ordered journal replay passed.")
    }

    private static func snapshot(_ record: MiniReviewRecord) throws -> MiniStudySnapshot {
        let object: [String: Any] = [
            "schemaVersion": 1, "revision": 7, "imported": true,
            "reviewRecord": try JSONSerialization.jsonObject(with: JSONEncoder().encode(record)),
            "reviewHistory": [], "ledger": ["days": []],
            "planning": ["longTerm": ["weekdays": [1], "wordLimit": 20, "newWordLimit": 20],
                         "dailyOverrides": [], "sessions": []]
        ]
        return try JSONDecoder().decode(MiniStudySnapshot.self, from: JSONSerialization.data(withJSONObject: object))
    }

    private static func testReviewWithoutReceipts() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        // There is deliberately no token. The writer cannot get any acknowledgment.
        let client = MiniStudyClient(baseURL: URL(fileURLWithPath: "/no-service"),
                                     tokenFile: directory.appending(path: "absent"), legacyDirectory: directory)
        let writer = DesktopStudyWriter(study: client)
        let deck = Array(MiniWord.starter.prefix(20))
        let record = MiniReviewRecord(session: .init(words: deck), nextWordIndex: 20)
        let base = try snapshot(record)
        let flow = DesktopCardFlow()
        writer.didUpdate = { snapshot, pending in
            flow.replace(day: nil, review: snapshot.reviewRecord, dictation: nil, pending: pending)
        }
        try await writer.connect(base)
        var accepted: [MiniReviewInput] = []
        func save(_ input: MiniReviewInput?) {
            guard let input else { preconditionFailure("Valid study input was blocked") }
            accepted.append(input)
            writer.enqueue(input)
        }
        for word in deck {
            guard let current = flow.review else { preconditionFailure() }
            precondition(current.currentWord == word && current.currentJudgment == nil)
            var choose = MiniStudyAction(type: .chooseJudgment, target: .review, recordId: record.id, word: word)
            choose.judgment = .clear
            let before = MiniReviewInput.Cursor(current)
            save(flow.accept(choose, from: before))
            precondition(flow.review?.currentJudgment == .clear && flow.accept(choose, from: before) == nil)
            let revealed = MiniReviewInput.Cursor(flow.review!)
            if word == deck.first {
                let open = MiniStudyAction(type: .openDictation, target: .review, recordId: record.id, word: word)
                save(flow.accept(open, from: revealed))
                let practice = flow.dictation!
                var submit = MiniStudyAction(type: .submitDictation, target: .review, recordId: record.id,
                                             session: .review, answer: word.spelling)
                submit.dictationId = practice.id
                save(flow.accept(submit, practice: practice))
                precondition(flow.dictation?.attempts.count == 1 && flow.accept(submit, practice: practice) == nil)
                var close = MiniStudyAction(type: .closeDictation, target: .review, recordId: record.id, session: .review)
                close.dictationId = practice.id
                save(flow.accept(close, practice: flow.dictation))
                precondition(flow.dictation == nil)
            }
            let next = MiniStudyAction(type: .advanceJudgment, target: .review, recordId: record.id, word: word,
                                       markWrong: false)
            save(flow.accept(next, from: revealed))
            precondition(flow.review?.currentJudgment == nil && flow.accept(next, from: revealed) == nil)
        }
        let spelling = flow.review!
        precondition(spelling.phase == .spelling && spelling.currentWord != deck.first)
        let order = spelling.spellingRounds!.first!.order
        precondition(deck[order[0]] == spelling.currentWord)
        for position in order {
            let word = deck[position]
            let action = MiniStudyAction(type: .submitSpelling, target: .review, recordId: record.id,
                                         word: word, answer: word.spelling, advanceAfterCorrect: true)
            save(flow.accept(action, from: MiniReviewInput.Cursor(flow.review!)))
        }
        precondition(flow.review?.phase == .finished)
        let saved = await writer.flushToDisk()
        precondition(saved && writer.snapshot?.revision == 7)
        struct Stored: Decodable { let input: MiniReviewInput }
        let folder = client.recoveryDirectory.appending(path: "card-inputs-v1")
        let files = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "json" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
        let savedInputs = try files.map { try JSONDecoder().decode(Stored.self, from: Data(contentsOf: $0)).input }
        precondition(savedInputs.map(\.id) == accepted.map(\.id))
        let completed = flow.review
        flow.replace(day: nil, review: record, dictation: nil, pending: savedInputs)
        precondition(flow.review == completed, "A refresh of the old baseline must not revert the current face")
        flow.replace(day: nil, review: record, dictation: nil, pending: Array(savedInputs.prefix(4)))
        var acknowledged = record
        acknowledged.session = flow.review!
        flow.replace(day: nil, review: acknowledged, dictation: flow.dictation, pending: Array(savedInputs.dropFirst(4)))
        precondition(flow.review == completed, "An acknowledged prefix plus pending suffix must show the same card")
    }

    private static func testNavigation() {
        var shell = DesktopNavigation()
        shell.open(.editor)
        shell.selectChat()
        precondition(shell.panel == .wordChat(.editor) && shell.isBrowsing)
        shell.selectWords(hasStudy: true)
        precondition(shell.panel == .editor)
        shell.open(.home)
        shell.openSupplement(.patterns)
        shell.openSupplement(.dialogue)
        shell.closeSupplement()
        precondition(shell.panel == .home && !shell.isChat && !shell.isBrowsing)
        shell.open(.plan)
        shell.openSupplement(.translations)
        shell.closeSupplement()
        precondition(shell.panel == .plan)
        shell.selectChat()
        precondition(shell.panel == .advisor)
        shell.openSupplement(.learnedPatterns)
        shell.selectWords(hasStudy: false)
        precondition(shell.panel == .home && shell.supplement == nil)
        shell.open(.probe)
        shell.open(.study)
        shell.openSupplement(.dialogue)
        shell.closeSupplement()
        precondition(shell.panel == .study)
    }

    private static func testLegacyRoundOrders() {
        let deck = Array(MiniWord.starter.prefix(4))
        var review = MiniReviewSession(words: deck, usesErrorRetries: false)
        let firstSeed = UUID(uuidString: "12345678-abcd-4abc-8321-0123456789ab")!
        let retrySeed = UUID(uuidString: "87654321-abcd-4abc-8321-0123456789ab")!
        for word in deck {
            precondition(review.currentWord == word && review.chooseJudgment(.clear))
            precondition(review.advanceJudgment(seed: firstSeed))
        }
        precondition(review.spellingRounds?.first?.order == [3, 0, 2, 1])
        for index in [3, 0, 2, 1] {
            precondition(review.currentWord == deck[index] && review.submitSpelling("wrong"))
            precondition(review.submitSpelling(deck[index].spelling) && review.advanceSpelling(seed: retrySeed))
        }
        precondition(review.spellingRounds?.last?.order == [2, 3, 1, 0])
    }

    private static func testMemoryAndSpelling() {
        let base = MiniDevPreview.make(.learning).day
        let flow = DesktopCardFlow()
        flow.replace(day: base, review: nil, dictation: nil, pending: [])
        var inputs: [MiniReviewInput] = []
        while let visit = flow.day?.memoryWindow?.visit {
            let action = MiniStudyAction.window(.windowFamiliar, dayId: base.id, session: .learning, visit: visit, draft: "")
            let anchor = MiniReviewInput.WindowCursor(visit)
            guard let input = flow.accept(action, visit: anchor) else { preconditionFailure("The prepared window must advance") }
            inputs.append(input)
            precondition(flow.accept(action, visit: anchor) == nil)
        }
        guard let session = flow.day?.learning, let word = session.currentWord else { preconditionFailure() }
        precondition(session.phase == .spelling)
        var submit = MiniStudyAction(type: .submitSpelling, target: .daily, dayId: base.id, session: .learning,
                                     word: word, answer: "incorrect")
        inputs.append(flow.accept(submit, from: .init(session))!)
        precondition(flow.day?.learning?.spellingState == .correcting)
        submit.answer = word.spelling
        inputs.append(flow.accept(submit, from: .init(flow.day!.learning!))!)
        precondition(flow.day?.learning?.spellingState == .readyToAdvance)
        let current = MiniReviewInput.Cursor(flow.day!.learning!)
        let advance = MiniStudyAction(type: .advanceSpelling, target: .daily, dayId: base.id, session: .learning, word: word)
        inputs.append(flow.accept(advance, from: current)!)
        precondition(flow.accept(advance, from: current) == nil)
        let final = flow.day
        flow.replace(day: base, review: nil, dictation: nil, pending: inputs)
        precondition(flow.day == final)
    }

    private static func testFinalSpellingBeforeReceipt() {
        let day = MiniDevPreview.make(.learningSpelling).day
        let flow = DesktopCardFlow()
        flow.replace(day: day, review: nil, dictation: nil, pending: [])
        var inputs: [MiniReviewInput] = []
        while let session = flow.day?.learning, let word = session.currentWord {
            precondition(flow.pendingSpellingGroup(confirmed: day) == nil)
            let action = MiniStudyAction(type: .submitSpelling, target: .daily, dayId: day.id, session: .learning,
                                         word: word, answer: word.spelling, advanceAfterCorrect: true)
            let cursor = MiniReviewInput.Cursor(session)
            guard let input = flow.accept(action, from: cursor) else { preconditionFailure("Rejected spelling answer") }
            inputs.append(input)
            precondition(flow.accept(action, from: cursor) == nil)
        }
        guard var group = flow.pendingSpellingGroup(confirmed: day) else { preconditionFailure("Missing local completion") }
        precondition(!group.expectsAnotherGroup && group.completed.isEmpty)
        precondition(flow.pendingSpellingGroup(confirmed: flow.day) == nil)
        flow.replace(day: day, review: nil, dictation: nil, pending: inputs)
        precondition(flow.pendingSpellingGroup(confirmed: day)?.groupId == group.groupId)
        flow.replace(day: day, review: nil, dictation: nil, pending: Array(inputs.dropLast()))
        precondition(flow.pendingSpellingGroup(confirmed: day) == nil, "A rejected final answer must restore the card")

        group.groupWords.removeLast()
        precondition(group.expectsAnotherGroup, "A remaining word and a remaining daily slot continue to the next group")
        group.window.members.removeAll()
        group.candidateIndex = group.candidates.count
        precondition(!group.expectsAnotherGroup, "Exhausting this book returns to Home")
    }
}
