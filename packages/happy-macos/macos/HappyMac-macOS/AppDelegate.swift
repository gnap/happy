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
  private var titlebarDragMonitor: Any?

  override func viewDidMoveToWindow() {
    super.viewDidMoveToWindow()
    guard let window else {
      removeTitlebarDragMonitor()
      return
    }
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
    installTitlebarDragMonitor(for: window)
  }

  deinit {
    removeTitlebarDragMonitor()
  }

  /// The React root extends under the titlebar, so the top strip has no native titlebar view to
  /// drag. Intercept mouse-downs in that strip and hand them to AppKit's window drag tracker,
  /// leaving the traffic lights and fullscreen untouched.
  private func installTitlebarDragMonitor(for window: NSWindow) {
    guard titlebarDragMonitor == nil else { return }
    titlebarDragMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown]) { [weak self, weak window] event in
      guard let self, let window, event.window === window else { return event }
      return self.handleTitlebarMouseDown(event, in: window) ? nil : event
    }
  }

  private func removeTitlebarDragMonitor() {
    if let monitor = titlebarDragMonitor {
      NSEvent.removeMonitor(monitor)
      titlebarDragMonitor = nil
    }
  }

  /// True when a pointer location is in the custom titlebar strip and not on the traffic lights.
  static func isTitlebarDragLocation(_ location: NSPoint, in window: NSWindow) -> Bool {
    guard !window.styleMask.contains(.fullScreen) else { return false }
    let titlebarHeight = max(0, window.frame.height - window.contentLayoutRect.height)
    guard titlebarHeight > 0 else { return false }
    guard location.y >= window.frame.height - titlebarHeight else { return false }
    for buttonType in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
      if let button = window.standardWindowButton(buttonType) {
        let frame = button.convert(button.bounds, to: nil)
        if frame.contains(location) {
          return false
        }
      }
    }
    return true
  }

  private func handleTitlebarMouseDown(_ event: NSEvent, in window: NSWindow) -> Bool {
    guard Self.isTitlebarDragLocation(event.locationInWindow, in: window) else { return false }
    if event.clickCount == 2 {
      switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
      case "Minimize":
        window.miniaturize(nil)
      case "None":
        break
      default:
        window.performZoom(nil)
      }
    } else {
      window.performDrag(with: event)
    }
    return true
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
