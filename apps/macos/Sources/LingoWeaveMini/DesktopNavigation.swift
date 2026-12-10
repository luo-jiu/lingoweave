/// One foreground destination. Supplemental windows retain the screen to return to
/// when opened from Home, the study card, a word list, or a conversation.
struct DesktopNavigation: Equatable {
    enum WordSource: Equatable { case study, browser, editor }
    enum Panel: Equatable {
        case home, plan, study, browser, editor, advisor, probe
        case wordChat(WordSource)
    }
    enum Supplement: Equatable { case patterns, dialogue, translations, learnedPatterns }
    enum Destination: Equatable {
        case panel(Panel)
        case supplement(Supplement, returningTo: Panel)
    }

    private(set) var destination: Destination = .panel(.home)

    var panel: Panel? {
        guard case let .panel(panel) = destination else { return nil }
        return panel
    }
    var supplement: Supplement? {
        guard case let .supplement(kind, _) = destination else { return nil }
        return kind
    }
    var isChat: Bool {
        if case .wordChat = panel { return true }
        return panel == .advisor
    }
    var isBrowsing: Bool {
        switch panel {
        case .browser, .editor, .wordChat(.browser), .wordChat(.editor): true
        default: false
        }
    }

    mutating func open(_ panel: Panel) { destination = .panel(panel) }

    mutating func openSupplement(_ kind: Supplement) {
        switch destination {
        case let .panel(owner), let .supplement(_, owner): destination = .supplement(kind, returningTo: owner)
        }
    }

    mutating func closeSupplement() {
        if case let .supplement(_, owner) = destination { open(owner) }
    }

    mutating func selectChat() {
        switch panel {
        case .study: open(.wordChat(.study))
        case .browser: open(.wordChat(.browser))
        case .editor: open(.wordChat(.editor))
        case .wordChat: break
        default: open(.advisor)
        }
    }

    mutating func selectWords(hasStudy: Bool) {
        switch panel {
        case .browser, .wordChat(.browser): open(.browser)
        case .editor, .wordChat(.editor): open(.editor)
        default: open(hasStudy ? .study : .home)
        }
    }
}
