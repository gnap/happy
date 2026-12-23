#if os(macOS)

import AppKit
import Combine
import Foundation
import NitroModules

typealias CxxDependencyListener = ([UnistyleDependency], UnistylesNativeMiniRuntime) -> Void
typealias CxxImeListener = (UnistylesNativeMiniRuntime) -> Void

class NativeMacOSPlatform: HybridNativePlatformSpec {
    var miniRuntime: UnistylesNativeMiniRuntime?
    var cancellables = Set<AnyCancellable>()
    private var appearanceObservation: NSKeyValueObservation?

    var dependencyListeners: [CxxDependencyListener] = []
    var imeListeners: [CxxImeListener] = []

    override init() {
        super.init()

        self.miniRuntime = self.buildMiniRuntime()
        self.setupPlatformListeners()
    }

    deinit {
        self.removePlatformListeners()
    }

    func getMiniRuntime() -> UnistylesNativeMiniRuntime {
        return self.miniRuntime ?? self.buildMiniRuntime()
    }

    func buildMiniRuntime() -> UnistylesNativeMiniRuntime {
        let orientation = self.getOrientation()
        let screen = self.getScreenDimensions()

        return UnistylesNativeMiniRuntime(
            colorScheme: self.getColorScheme(),
            screen: screen,
            contentSizeCategory: self.getContentSizeCategory(),
            insets: self.getInsets(),
            pixelRatio: self.getPixelRatio(),
            fontScale: self.getFontScale(),
            rtl: self.getPrefersRtlDirection(),
            statusBar: Dimensions(width: 0, height: 0),
            navigationBar: Dimensions(width: 0, height: 0),
            isPortrait: orientation == .portrait,
            isLandscape: orientation == .landscape
        )
    }

    private func onMain<T>(_ body: () -> T) -> T {
        if Thread.isMainThread {
            return body()
        }
        return DispatchQueue.main.sync(execute: body)
    }

    private func keyWindow() -> NSWindow? {
        return self.onMain {
            NSApplication.shared.keyWindow
                ?? NSApplication.shared.mainWindow
                ?? NSApplication.shared.windows.first(where: { $0.isVisible })
        }
    }

    func getColorScheme() -> ColorScheme {
        return self.onMain {
            let appearance = NSApplication.shared.effectiveAppearance
            let match = appearance.bestMatch(from: [.darkAqua, .aqua])
            switch match {
            case .darkAqua:
                return ColorScheme.dark
            case .aqua:
                return ColorScheme.light
            default:
                return ColorScheme.unspecified
            }
        }
    }

    func getFontScale() -> Double {
        return 1.0
    }

    func getScreenDimensions() -> Dimensions {
        return self.onMain {
            if let frame = self.keyWindow()?.frame {
                return Dimensions(width: Double(frame.width), height: Double(frame.height))
            }
            if let frame = NSScreen.main?.visibleFrame {
                return Dimensions(width: Double(frame.width), height: Double(frame.height))
            }
            return Dimensions(width: 0, height: 0)
        }
    }

    func getOrientation() -> Orientation {
        let screen = self.getScreenDimensions()
        if screen.width > screen.height {
            return Orientation.landscape
        }
        return Orientation.portrait
    }

    func getContentSizeCategory() -> String {
        return "Large"
    }

    func getInsets() -> Insets {
        return self.onMain {
            if let contentView = self.keyWindow()?.contentView {
                let safeArea = contentView.safeAreaInsets
                return Insets(
                    top: Double(safeArea.top),
                    bottom: Double(safeArea.bottom),
                    left: Double(safeArea.left),
                    right: Double(safeArea.right),
                    ime: 0
                )
            }
            return Insets(top: 0, bottom: 0, left: 0, right: 0, ime: 0)
        }
    }

    func getPrefersRtlDirection() -> Bool {
        return self.onMain {
            let hasForcedRtl = UserDefaults.standard.bool(forKey: "RCTI18nUtil_forceRTL")
            let isRtl = NSApplication.shared.userInterfaceLayoutDirection == .rightToLeft
            return hasForcedRtl || isRtl
        }
    }

    func getStatusBarDimensions() -> Dimensions {
        return Dimensions(width: 0, height: 0)
    }

    func getNavigationBarDimensions() -> Dimensions {
        return Dimensions(width: 0, height: 0)
    }

    func getPixelRatio() -> Double {
        return self.onMain {
            if let scale = self.keyWindow()?.backingScaleFactor {
                return Double(scale)
            }
            if let scale = NSScreen.main?.backingScaleFactor {
                return Double(scale)
            }
            return 1.0
        }
    }

    func setRootViewBackgroundColor(color: Double) throws {
        let intColor = Int(color)
        self.onMain {
            guard let window = self.keyWindow() else {
                return
            }
            let red = CGFloat((intColor >> 16) & 0xFF) / 255.0
            let green = CGFloat((intColor >> 8) & 0xFF) / 255.0
            let blue = CGFloat(intColor & 0xFF) / 255.0
            window.backgroundColor = NSColor(red: red, green: green, blue: blue, alpha: 1.0)
        }
    }

    func setStatusBarHidden(isHidden: Bool) throws {}

    func setNavigationBarHidden(isHidden: Bool) throws {}

    func setImmersiveMode(isEnabled: Bool) throws {}

    func registerPlatformListener(callback: @escaping CxxDependencyListener) throws {
        self.dependencyListeners.append(callback)
    }

    func registerImeListener(callback: @escaping CxxImeListener) throws {
        self.imeListeners.append(callback)
    }

    func unregisterPlatformListeners() throws {
        self.removePlatformListeners()
    }

    private func setupPlatformListeners() {
        let screen = NotificationCenter.default.publisher(
            for: NSApplication.didChangeScreenParametersNotification
        )
        let active = NotificationCenter.default.publisher(
            for: NSApplication.didBecomeActiveNotification
        )
        let key = NotificationCenter.default.publisher(
            for: NSWindow.didBecomeKeyNotification
        )
        let resize = NotificationCenter.default.publisher(
            for: NSWindow.didResizeNotification
        )

        Publishers.MergeMany([screen, active, key, resize])
            .throttle(for: .milliseconds(25), scheduler: RunLoop.main, latest: true)
            .sink { [weak self] _ in
                self?.onNativePlatformChange()
            }
            .store(in: &self.cancellables)

        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.appearanceObservation = NSApplication.shared.observe(
                \.effectiveAppearance,
                options: [.new]
            ) { [weak self] _, _ in
                DispatchQueue.main.async {
                    self?.onNativePlatformChange()
                }
            }
        }
    }

    private func removePlatformListeners() {
        self.appearanceObservation?.invalidate()
        self.appearanceObservation = nil
        self.cancellables.removeAll()
        self.dependencyListeners.removeAll()
        self.imeListeners.removeAll()
    }

    private func emitCxxEvent(dependencies: [UnistyleDependency], updatedMiniRuntime: UnistylesNativeMiniRuntime) {
        self.dependencyListeners.forEach { $0(dependencies, updatedMiniRuntime) }
    }

    private func emitImeEvent(updatedMiniRuntime: UnistylesNativeMiniRuntime) {
        self.imeListeners.forEach { $0(updatedMiniRuntime) }
    }

    @objc private func onNativePlatformChange() {
        guard let currentMiniRuntime = self.miniRuntime else {
            return
        }
        let newMiniRuntime = self.buildMiniRuntime()
        let changedDependencies = UnistylesNativeMiniRuntime.diff(
            lhs: currentMiniRuntime,
            rhs: newMiniRuntime
        )
        if !changedDependencies.isEmpty {
            self.miniRuntime = newMiniRuntime
            self.emitCxxEvent(
                dependencies: changedDependencies,
                updatedMiniRuntime: newMiniRuntime
            )
        }
    }
}

#endif
