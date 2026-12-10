import Foundation

/// Binds the card already shown on screen to the local player. The study writer
/// receives actual starts in the same order as answers and navigation.
@MainActor
struct DesktopCardAudio {
    private let controller: MiniAudioController

    init(_ controller: MiniAudioController) { self.controller = controller }

    func present(_ card: MiniAudioPresentation?, visible: Bool, muted: Bool,
                 record: @escaping (MiniLocalAudioStart) -> Void,
                 refresh: @escaping (Int?) async throws -> Void) {
        controller.onLocalStart = record
        controller.update(card, visible: visible, muted: muted, refresh: refresh)
    }

    func submitted(_ word: MiniWord, id: UUID, didAdvance: Bool, showing card: MiniAudioPresentation?,
                   visible: Bool, muted: Bool) {
        guard controller.alignForSpellingResult(id, showing: card, visible: visible, muted: muted) else { return }
        if didAdvance {
            // The display may already show the next prompt or the end of the round.
            controller.playSpellingResult(word, submissionId: id)
        } else if card?.word == word, card?.context != nil {
            controller.play(.word(word), automatic: true)
        }
    }
}
