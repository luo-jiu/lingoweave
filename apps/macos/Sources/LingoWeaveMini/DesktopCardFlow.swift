import Foundation
import Combine

/// The visible card is the acknowledged snapshot plus the learner's ordered local inputs.
/// Command receipts replace the baseline. They never drive a button or start a second advance.
@MainActor
final class DesktopCardFlow: ObservableObject {
    private struct Cards {
        var day: MiniDailyDay?
        var record: MiniReviewRecord?
        var dictation: MiniDictation?

        func session(for action: MiniStudyAction) -> MiniReviewSession? {
            if action.target == .review {
                guard let record, record.id == action.recordId, !record.paused, !record.continuedToLearning else { return nil }
                return record.session
            }
            guard let day, day.id == action.dayId, !day.paused, day.memoryWindow == nil else { return nil }
            switch (day.phase, action.session) {
            case (.review, .review): return day.review
            case (.learning, .learning):
                guard day.nextUnstudiedWord == nil, day.retainedLearningWord == nil else { return nil }
                return day.learning
            default: return nil
            }
        }

        mutating func update(_ session: MiniReviewSession, for action: MiniStudyAction) {
            if action.target == .review { record?.session = session }
            else if action.session == .learning { day?.learning = session }
            else { day?.review = session }
        }

        func visit(for action: MiniStudyAction) -> MiniMemoryWindow.Visit? {
            guard action.target == .daily, let day, day.id == action.dayId, !day.paused,
                  (day.phase == .review && action.session == .review) ||
                  (day.phase == .learning && action.session == .learning) else { return nil }
            return day.memoryWindow?.visit
        }
    }

    @Published private var cards = Cards()
    var day: MiniDailyDay? { cards.day }
    var review: MiniReviewSession? { cards.record?.session }
    var dictation: MiniDictation? { cards.dictation }

    func pendingSpellingGroup(confirmed: MiniDailyDay?) -> MiniLearningFlow? {
        guard let day, day.phase == .learning, !day.paused, day.writingRequired != false,
              day.learning?.phase == .finished, let flow = day.flow, flow.version == "sliding-window-v2",
              confirmed?.id == day.id, confirmed?.flow?.groupId == flow.groupId,
              confirmed?.learning?.phase != .finished else { return nil }
        return flow
    }

    func replace(day: MiniDailyDay?, review: MiniReviewRecord?, dictation: MiniDictation?, pending: [MiniReviewInput]) {
        var updated = Cards(day: day, record: review, dictation: dictation)
        for input in pending { _ = apply(input, to: &updated) }
        cards = updated
    }

    /// Each view callback captures the card identity that created it. A second click queued
    /// for that face cannot advance a new word, even when the same word occurs in a retry.
    func accept(_ action: MiniStudyAction, from cursor: MiniReviewInput.Cursor? = nil,
                visit: MiniReviewInput.WindowCursor? = nil, practice: MiniDictation? = nil) -> MiniReviewInput? {
        let input: MiniReviewInput?
        if let practice {
            guard let current = cards.dictation, practice.id == current.id,
                  practice.revealedAt == current.revealedAt, practice.attempts.count == current.attempts.count else { return nil }
            input = MiniReviewInput(action: action, practice: current)
        } else if let visit {
            guard let current = cards.visit(for: action), visit == MiniReviewInput.WindowCursor(current) else { return nil }
            input = MiniReviewInput(action: action, visit: current)
        } else {
            guard let session = cards.session(for: action), cursor == MiniReviewInput.Cursor(session) else { return nil }
            input = MiniReviewInput(action: action, session: session)
        }
        guard let input else { return nil }
        var next = cards
        guard apply(input, to: &next) else { return nil }
        if action.type != .recordCardView { cards = next }
        return input
    }

    private func apply(_ input: MiniReviewInput, to next: inout Cards) -> Bool {
        let action = input.action
        if input.localAudio != nil { return false }
        if let attemptCount = input.dictationAttemptCount {
            guard var practice = next.dictation, practice.id == action.dictationId, practice.target == action.target,
                  practice.dayId == action.dayId, practice.recordId == action.recordId,
                  practice.session == action.session, practice.attempts.count == attemptCount else { return false }
            switch action.type {
            case .submitDictation:
                guard let answer = action.answer else { return false }
                practice.attempts.append(.init(id: input.id, answer: answer,
                    correct: MiniReviewSession.matchesSpelling(answer, word: practice.word.spelling, trimWord: true),
                    submittedAt: input.occurredAt))
                practice.revealedAt = practice.revealedAt ?? input.occurredAt
            case .revealDictation:
                guard practice.revealedAt == nil else { return false }
                practice.revealedAt = input.occurredAt
            case .closeDictation:
                next.dictation = nil
                return true
            default: return false
            }
            next.dictation = practice
            return true
        }

        guard next.dictation == nil || action.type == .clearJudgment else { return false }
        if let anchor = input.windowCursor {
            guard var visit = next.visit(for: action), MiniReviewInput.WindowCursor(visit) == anchor,
                  visit.word == action.word else { return false }
            switch action.type {
            case .windowChoose:
                guard visit.initial == nil, let answer = action.remembered else { return false }
                visit.initial = answer
                visit.selectedAt = input.occurredAt
                visit.revealedAt = input.occurredAt
            case .windowCorrect:
                guard visit.canCorrect else { return false }
                visit.correctedAt = input.occurredAt
            case .windowDraft: visit.draft = action.draft ?? ""
            case .windowAdvance, .windowFamiliar:
                return next.day?.advanceWindow(visitId: visit.id, nextId: input.id, remembered: action.remembered,
                    markWrong: action.markWrong == true, familiar: action.type == .windowFamiliar,
                    draft: action.draft, at: input.occurredAt) == true
            case .recordCardView: return true
            case .openDictation: return openDictation(input, in: &next)
            default: return false
            }
            return next.day?.updateWindowVisit(visit) == true
        }

        guard var session = next.session(for: action), input.cursor == MiniReviewInput.Cursor(session) else { return false }
        switch action.type {
        case .chooseJudgment:
            guard let judgment = action.judgment, session.chooseJudgment(judgment, at: input.occurredAt) else { return false }
        case .advanceJudgment:
            guard session.advanceJudgment(markWrong: action.markWrong == true, at: input.occurredAt, seed: input.id) else { return false }
        case .clearJudgment:
            guard session.clearPendingJudgment() else { return false }
            next.dictation = nil
        case .submitSpelling:
            guard let answer = action.answer, session.submitSpelling(answer, at: input.occurredAt) else { return false }
            if session.spellingState == .readyToAdvance,
               action.advanceAfterCorrect == true || (action.advanceOnCorrect == true && !session.usesWindowFlow) {
                guard session.advanceSpelling(seed: input.id) else { return false }
            }
        case .advanceSpelling:
            guard session.advanceSpelling(seed: input.id) else { return false }
        case .openDictation: return openDictation(input, in: &next)
        case .recordCardView: return true
        default: return false
        }
        next.update(session, for: action)
        return true
    }

    private func openDictation(_ input: MiniReviewInput, in next: inout Cards) -> Bool {
        let action = input.action
        guard let word = action.word, next.dictation == nil else { return false }
        next.dictation = MiniDictation(id: input.id, target: action.target, dayId: action.dayId,
            recordId: action.recordId, session: action.session ?? .review, word: word,
            openedAt: input.occurredAt, closedAt: nil, revealedAt: nil, attempts: [])
        return true
    }
}
