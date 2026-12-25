// [macOS]

import AppKit
import SwiftUI
import React
import React_RCTAppDelegate
import ReactAppDependencyProvider

@main
struct HappyMacApp: App {
  @NSApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

  var body: some Scene {
    Window("Happy", id: "main") {
      ReactNativeView(factory: appDelegate.reactNativeFactory)
        .background(WindowChromeConfigurator())
        .ignoresSafeArea()
    }
    .windowStyle(.hiddenTitleBar)
    .defaultSize(width: 1280, height: 720)
  }
}

// MARK: - App Delegate

class AppDelegate: NSObject, NSApplicationDelegate {
  private let reactNativeDelegate: ReactNativeDelegate
  let reactNativeFactory: RCTReactNativeFactory

  override init() {
    let delegate = ReactNativeDelegate()
    let factory = RCTReactNativeFactory(delegate: delegate)
    delegate.dependencyProvider = RCTAppDependencyProvider()

    reactNativeDelegate = delegate
    reactNativeFactory = factory
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    installApplicationIcon()
    // Optional visual-verification hook: set HAPPY_MACOS_SNAPSHOT_PATH to write a
    // PNG of the rendered window once the JS app has had time to mount. The delay
    // can be raised with HAPPY_MACOS_SNAPSHOT_DELAY_MS for slower screens.
    guard let snapshotPath = ProcessInfo.processInfo.environment["HAPPY_MACOS_SNAPSHOT_PATH"] else { return }
    let delayMs = Double(ProcessInfo.processInfo.environment["HAPPY_MACOS_SNAPSHOT_DELAY_MS"] ?? "") ?? 8000
    let writeSnapshot = {
      guard let window = NSApp.windows.first(where: { $0.isVisible }) ?? NSApp.windows.first,
            let view = window.contentView else { return }
      view.layoutSubtreeIfNeeded()
      guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
      view.cacheDisplay(in: view.bounds, to: rep)
      if let data = rep.representation(using: .png, properties: [:]) {
        try? data.write(to: URL(fileURLWithPath: snapshotPath))
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + delayMs / 1000) {
      writeSnapshot()
      if let repeatMs = Double(ProcessInfo.processInfo.environment["HAPPY_MACOS_SNAPSHOT_REPEAT_MS"] ?? ""), repeatMs >= 500 {
        Timer.scheduledTimer(withTimeInterval: repeatMs / 1000, repeats: true) { _ in writeSnapshot() }
      }
    }
  }

  /// Explicitly install the bundled icon so the Dock tile is populated even when
  /// LaunchServices still holds an older cached icon for this bundle identifier.
  private func installApplicationIcon() {
    for name in ["Happy", "AppIcon"] {
      if let url = Bundle.main.url(forResource: name, withExtension: "icns"),
         let image = NSImage(contentsOf: url) {
        NSApp.applicationIconImage = image
        return
      }
    }
  }
}

// MARK: - Window chrome

/// Keeps the native traffic lights and window behaviours while letting the shared App draw
/// underneath the titlebar (the AppKit equivalent of a hidden-titlebar desktop window).
struct WindowChromeConfigurator: NSViewRepresentable {
  func makeNSView(context: Context) -> NSView {
    WindowChromeView()
  }

  func updateNSView(_ nsView: NSView, context: Context) {}
}

final class WindowChromeView: NSView {
  /// Matches Happy desktop's integrated 40pt title band; the native AppKit titlebar on current
  /// macOS is 32pt, so we extend the bar and center the traffic lights in the extra height.
  private static let titlebarHeight: CGFloat = 40
  private static let trafficLightTop: CGFloat = 13
  private var observers: [NSObjectProtocol] = []

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    removeObservers()
    guard let window else { return }
    var mask = window.styleMask
    if !mask.contains(.fullSizeContentView) {
      mask.insert(.fullSizeContentView)
      window.styleMask = mask
    }
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.titlebarSeparatorStyle = .none
    window.isMovableByWindowBackground = false
    window.backgroundColor = .windowBackgroundColor
    adjustTrafficLights()
    DispatchQueue.main.async { [weak self] in self?.adjustTrafficLights() }
    let center = NotificationCenter.default
    let names: [Notification.Name] = [
      NSWindow.didResizeNotification,
      NSWindow.didBecomeKeyNotification,
      NSWindow.didExitFullScreenNotification,
      NSWindow.didEndLiveResizeNotification,
    ]
    observers = names.map { name in
      center.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
        DispatchQueue.main.async { self?.adjustTrafficLights() }
      }
    }
  }

  deinit {
    removeObservers()
  }

  private func removeObservers() {
    let center = NotificationCenter.default
    for observer in observers {
      center.removeObserver(observer)
    }
    observers.removeAll()
  }

  private func adjustTrafficLights() {
    guard let window, !window.styleMask.contains(.fullScreen) else { return }
    guard let close = window.standardWindowButton(.closeButton),
          let titlebar = close.superview,
          let container = titlebar.superview else { return }
    let targetHeight = Self.titlebarHeight
    var containerFrame = container.frame
    if abs(containerFrame.height - targetHeight) > 0.5 {
      containerFrame.origin.y = containerFrame.maxY - targetHeight
      containerFrame.size.height = targetHeight
      container.frame = containerFrame
    }
    var titlebarFrame = titlebar.frame
    if abs(titlebarFrame.height - targetHeight) > 0.5 {
      titlebarFrame.size.height = targetHeight
      titlebar.frame = titlebarFrame
    }
    for buttonType in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
      guard let button = window.standardWindowButton(buttonType) else { continue }
      if abs(button.frame.origin.y - Self.trafficLightTop) > 0.5 {
        button.frame.origin.y = Self.trafficLightTop
      }
    }
  }
}

// MARK: - React Native Delegate

class ReactNativeDelegate: RCTDefaultReactNativeFactoryDelegate {
  override func sourceURL(for bridge: RCTBridge) -> URL? {
    bundleURL()
  }

  override func bundleURL() -> URL? {
#if DEBUG
    // Dedicated Metro port for the macOS target (stable Metro uses 8081).
    RCTBundleURLProvider.sharedSettings().jsLocation = "127.0.0.1:8092"
    return RCTBundleURLProvider.sharedSettings().jsBundleURL(forBundleRoot: "index")
#else
    Bundle.main.url(forResource: "main", withExtension: "jsbundle")
#endif
  }
}

// MARK: - React Native SwiftUI View

struct ReactNativeView: NSViewRepresentable {
  let factory: RCTReactNativeFactory

  func makeNSView(context: Context) -> NSView {
    factory.rootViewFactory.view(withModuleName: "main")
  }

  func updateNSView(_ nsView: NSView, context: Context) {}
}
