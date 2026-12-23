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
    }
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
