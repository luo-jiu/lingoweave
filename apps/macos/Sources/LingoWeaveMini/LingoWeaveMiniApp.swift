import AppKit
import Carbon
import SwiftUI

@main
struct LingoWeaveMiniApp {
    @MainActor
    static func main() {
        let app = NSApplication.shared
        let delegate = MiniAppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) {
            app.run()
        }
    }
}

private final class MiniPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

@MainActor
private final class MiniPanelFocus: ObservableObject {
    @Published var isFocused = false
}

private struct MiniPanelContent: View {
    @State private var isPinned = false
    @ObservedObject var focus: MiniPanelFocus
    let onPinChange: (Bool) -> Void

    var body: some View {
        MiniStudyView(isPinned: $isPinned)
            .environment(\.miniTranslationObscured, isPinned && !focus.isFocused)
            .onChange(of: isPinned) { _, pinned in onPinChange(pinned) }
    }
}

struct MiniTitleDragRegion: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { DragView() }

    func updateNSView(_ view: NSView, context: Context) {}

    private final class DragView: NSView {
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

        override func mouseDown(with event: NSEvent) {
            window?.performDrag(with: event)
        }
    }
}

@MainActor
private final class MiniAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var panel: MiniPanel?
    private let panelFocus = MiniPanelFocus()
    private let shortcutItem = NSMenuItem(title: "全局快捷键", action: nil, keyEquivalent: "")
    private var hotKey: EventHotKeyRef?
    private var hotKeyHandler: EventHandlerRef?
    private var memoryWindow: MiniDashboardWindowController?
    private var dataOverviewWindow: MiniDashboardWindowController?
    private weak var lastActiveWindow: NSWindow?

    private enum Shortcut: String, CaseIterable {
        case space, letterL, disabled
        var label: String {
            switch self {
            case .space: "⌃⌥空格"
            case .letterL: "⌃⌥L"
            case .disabled: "关闭"
            }
        }
        var keyCode: UInt32? {
            switch self {
            case .space: UInt32(kVK_Space)
            case .letterL: UInt32(kVK_ANSI_L)
            case .disabled: nil
            }
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let panel = MiniPanel(
            contentRect: NSRect(x: 0, y: 0, width: 360, height: 300),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        panel.title = "语织"
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.titlebarSeparatorStyle = .none
        panel.delegate = self
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.isExcludedFromWindowsMenu = false
        panel.contentMinSize = NSSize(width: 300, height: 250)
        panel.collectionBehavior = [.moveToActiveSpace, .canJoinAllApplications]
        let host = NSHostingView(rootView: MiniPanelContent(focus: panelFocus) { [weak self] pinned in
            self?.setPinned(pinned)
        })
        // The SwiftUI header shares the title bar's top row with the native buttons.
        host.safeAreaRegions = .keyboard
        // The panel owns its size, including any resize the learner makes between cards.
        host.sizingOptions = []
        panel.contentView = host
        panel.center()
        self.panel = panel
        NotificationCenter.default.addObserver(self, selector: #selector(openMemoryWindow),
                                               name: .miniOpenMemoryWindow, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(windowBecameKey(_:)),
                                               name: NSWindow.didBecomeKeyNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(applicationHidden),
                                               name: NSApplication.didHideNotification, object: NSApp)
        setPinned(false)
        setUpMainMenu()
        configureShortcut(Shortcut(rawValue: UserDefaults.standard.string(forKey: "globalShortcut") ?? "space") ?? .space)
        presentPanel()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        restoreWindow()
        return false
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        restoreWindow()
        panelFocus.isFocused = panel?.isKeyWindow == true
    }

    func applicationDidResignActive(_ notification: Notification) {
        panelFocus.isFocused = false
    }

    func windowDidBecomeKey(_ notification: Notification) {
        if let window = notification.object as? NSWindow, window === panel {
            panelFocus.isFocused = NSApp.isActive
        }
    }

    func windowDidResignKey(_ notification: Notification) {
        if let window = notification.object as? NSWindow, window === panel {
            panelFocus.isFocused = false
        }
    }

    @objc private func windowBecameKey(_ notification: Notification) {
        guard let window = notification.object as? NSWindow,
              window === panel || window === memoryWindow?.window || window === dataOverviewWindow?.window else { return }
        lastActiveWindow = window
    }

    @objc private func applicationHidden() {
        NotificationCenter.default.post(name: .miniWindowVisibilityChanged, object: false)
    }

    private func restoreWindow() {
        if let window = lastActiveWindow, window !== panel, window.isVisible || window.isMiniaturized {
            if window.isMiniaturized { window.deminiaturize(nil) }
            window.makeKeyAndOrderFront(nil)
        } else { presentPanel() }
    }

    private func setUpMainMenu() {
        let main = NSMenu()
        let application = NSMenu(title: "语织")
        let settings = application.addItem(withTitle: "设置…", action: #selector(openSettings), keyEquivalent: ",")
        settings.target = self
        application.addItem(shortcutItem)
        application.addItem(.separator())
        application.addItem(withTitle: "隐藏语织", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = application.addItem(withTitle: "隐藏其他应用", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        application.addItem(.separator())
        application.addItem(withTitle: "退出语织", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let applicationItem = NSMenuItem()
        applicationItem.submenu = application
        main.addItem(applicationItem)

        let edit = NSMenu(title: "编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let editItem = NSMenuItem(title: "编辑", action: nil, keyEquivalent: "")
        editItem.submenu = edit
        main.addItem(editItem)

        let windows = NSMenu(title: "窗口")
        let study = windows.addItem(withTitle: "显示词卡", action: #selector(showPanel), keyEquivalent: "1")
        study.target = self
        let memory = windows.addItem(withTitle: "记忆曲线…", action: #selector(openMemoryWindow), keyEquivalent: "2")
        memory.target = self
        let dataOverview = windows.addItem(withTitle: "数据总览…", action: #selector(openDataOverviewWindow), keyEquivalent: "3")
        dataOverview.target = self
        windows.addItem(.separator())
        windows.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        let windowItem = NSMenuItem(title: "窗口", action: nil, keyEquivalent: "")
        windowItem.submenu = windows
        main.addItem(windowItem)
        NSApp.mainMenu = main
        NSApp.windowsMenu = windows
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        Task {
            // Only wait for this process's local writes. HTTP can resume on the next launch.
            let saved = await DesktopApplication.writer.flushToDisk()
            sender.reply(toApplicationShouldTerminate: saved)
        }
        return .terminateLater
    }

    func applicationWillTerminate(_ notification: Notification) {
        MiniStudyClient.draftJournal.finishOnQuit()
        NotificationCenter.default.removeObserver(self)
        if let hotKey { UnregisterEventHotKey(hotKey) }
        if let hotKeyHandler { RemoveEventHandler(hotKeyHandler) }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        hidePanel()
        return false
    }

    private func setPinned(_ pinned: Bool) {
        panel?.isFloatingPanel = pinned
        panel?.level = pinned ? .floating : .normal
    }

    private func configureShortcut(_ choice: Shortcut) {
        if let hotKey { UnregisterEventHotKey(hotKey); self.hotKey = nil }
        UserDefaults.standard.set(choice.rawValue, forKey: "globalShortcut")
        var status = noErr
        if let keyCode = choice.keyCode {
            if hotKeyHandler == nil {
                var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
                status = InstallEventHandler(GetApplicationEventTarget(), { _, event, context in
                    guard let event, let context else { return OSStatus(eventNotHandledErr) }
                    var identifier = EventHotKeyID()
                    let result = GetEventParameter(event, EventParamName(kEventParamDirectObject),
                                                   EventParamType(typeEventHotKeyID), nil,
                                                   MemoryLayout<EventHotKeyID>.size, nil, &identifier)
                    guard result == noErr, identifier.signature == 0x6c67776d, identifier.id == 1 else {
                        return OSStatus(eventNotHandledErr)
                    }
                    let owner = Unmanaged<MiniAppDelegate>.fromOpaque(context).takeUnretainedValue()
                    Task { @MainActor in owner.toggleShortcutPanel() }
                    return noErr
                }, 1, &eventType, Unmanaged.passUnretained(self).toOpaque(), &hotKeyHandler)
            }
            if status == noErr {
                status = RegisterEventHotKey(keyCode, UInt32(controlKey | optionKey),
                                            EventHotKeyID(signature: 0x6c67776d, id: 1),
                                            GetApplicationEventTarget(), 0, &hotKey)
            }
        }
        shortcutItem.title = status == noErr ? "全局快捷键 · \(choice.label)" : "全局快捷键 · 被占用"
        let menu = NSMenu()
        for option in Shortcut.allCases {
            let item = NSMenuItem(title: option.label, action: #selector(selectShortcut(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = option.rawValue
            item.state = option == choice ? .on : .off
            menu.addItem(item)
        }
        if status != noErr {
            menu.addItem(.separator())
            let message = NSMenuItem(title: "\(choice.label) 无法注册，请选择其他快捷键", action: nil, keyEquivalent: "")
            message.isEnabled = false
            menu.addItem(message)
        }
        shortcutItem.submenu = menu
    }

    @objc private func selectShortcut(_ sender: NSMenuItem) {
        guard let value = sender.representedObject as? String, let choice = Shortcut(rawValue: value) else { return }
        configureShortcut(choice)
    }

    private func toggleShortcutPanel() {
        if panel?.isVisible == true && NSApp.isActive { hidePanel() }
        else { showPanel() }
    }

    @objc private func openMemoryWindow() {
        if memoryWindow == nil {
            memoryWindow = MiniDashboardWindowController(
                title: "记忆曲线 · 语织", frameName: "mini-memory-window", size: NSSize(width: 1120, height: 780),
                minimum: NSSize(width: 900, height: 640), presented: .miniMemoryWindowPresented,
                content: MiniMemoryView(study: MiniStudyClient())
            )
        }
        memoryWindow?.present()
    }

    @objc private func openDataOverviewWindow() {
        if dataOverviewWindow == nil {
            dataOverviewWindow = MiniDashboardWindowController(
                title: "数据总览 · 语织", frameName: "mini-data-overview-window", size: NSSize(width: 920, height: 720),
                minimum: NSSize(width: 720, height: 520), presented: .miniDataOverviewWindowPresented,
                content: MiniDataOverviewView(study: MiniStudyClient())
            )
        }
        dataOverviewWindow?.present()
    }

    @objc private func openSettings() {
        showPanel()
        NotificationCenter.default.post(name: .miniOpenSettings, object: nil)
    }

    @objc private func showPanel() {
        presentPanel()
        NSApp.activate(ignoringOtherApps: true)
    }

    private func presentPanel() {
        guard let panel else { return }
        if panel.isMiniaturized { panel.deminiaturize(nil) }
        panel.orderFrontRegardless()
        panel.makeKeyAndOrderFront(nil)
        NotificationCenter.default.post(name: .miniWindowVisibilityChanged, object: true)
    }

    private func hidePanel() {
        panel?.orderOut(nil)
        NotificationCenter.default.post(name: .miniWindowVisibilityChanged, object: false)
    }
}
