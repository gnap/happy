import AppKit
import AVFoundation
import ExpoModulesCore
import Foundation
import Security
import UserNotifications

private final class HappyMacNotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
  weak var owner: HappyMacOSNativeModule?

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) {
    completionHandler([.banner, .list, .sound, .badge])
  }

  func userNotificationCenter(
    _ center: UNUserNotificationCenter,
    didReceive response: UNNotificationResponse,
    withCompletionHandler completionHandler: @escaping () -> Void
  ) {
    owner?.emitNotificationResponse([
      "identifier": response.notification.request.identifier,
      "actionIdentifier": response.actionIdentifier,
    ])
    completionHandler()
  }
}

public final class HappyMacOSNativeModule: Module {
  private let notificationDelegate = HappyMacNotificationDelegate()
  private let lock = NSLock()
  private var audioMode: [String: Any] = [:]

  public func definition() -> ModuleDefinition {
    Name("HappyMacOSNative")
    Events("onNotificationResponse")

    View(HappyMacOSImageView.self) {
      ViewName("HappyMacImage")
      Events("onLoadStart", "onLoad", "onError")

      Prop("source") { (view: HappyMacOSImageView, source: String?) in
        view.setSource(source)
      }
      Prop("contentFit", "cover") { (view: HappyMacOSImageView, contentFit: String) in
        view.setContentFit(contentFit)
      }
      Prop("tintColor") { (view: HappyMacOSImageView, tintColor: NSColor?) in
        view.setTintColor(tintColor)
      }
      Prop("transition") { (view: HappyMacOSImageView, transition: Double?) in
        view.setTransition(transition)
      }
    }

    OnCreate {
      self.notificationDelegate.owner = self
      DispatchQueue.main.async {
        UNUserNotificationCenter.current().delegate = self.notificationDelegate
        HappyMacTitlebarDragController.shared.install()
      }
    }

    // MARK: - Window chrome

    Function("getWindowChrome") { () -> [String: Any] in
      self.onMain {
        HappyMacTitlebarDragController.shared.install()
        guard let window = NSApp.keyWindow ?? NSApp.mainWindow ?? NSApp.windows.first(where: { $0.isVisible }) else {
          return ["titlebarHeight": 0.0, "trafficLightRight": 0.0, "fullScreen": false]
        }
        let fullScreen = window.styleMask.contains(.fullScreen)
        let titlebarHeight: CGFloat = fullScreen ? 0 : max(0, window.frame.height - window.contentLayoutRect.height)
        var trafficLightRight: CGFloat = 0
        if !fullScreen, let contentView = window.contentView {
          for buttonType in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
            if let button = window.standardWindowButton(buttonType), let superview = button.superview {
              let frame = contentView.convert(button.frame, from: superview)
              trafficLightRight = max(trafficLightRight, frame.maxX)
            }
          }
        }
        return [
          "titlebarHeight": Double(titlebarHeight),
          "trafficLightRight": Double(trafficLightRight),
          "fullScreen": fullScreen,
        ]
      }
    }

    Function("setTitlebarInteractiveRects") { (json: String) in
      self.onMain {
        HappyMacTitlebarDragController.shared.setInteractiveRects(json: json)
      }
    }

    // MARK: - Clipboard (NSPasteboard)

    Function("clipboardGetString") { () -> String? in
      self.onMain {
        NSPasteboard.general.string(forType: .string)
      }
    }

    Function("clipboardSetString") { (text: String) -> Bool in
      self.onMain {
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        return pasteboard.setString(text, forType: .string)
      }
    }

    Function("clipboardClear") { () -> Bool in
      self.onMain {
        NSPasteboard.general.clearContents()
        return true
      }
    }

    Function("clipboardGetChangeCount") { () -> Int in
      self.onMain {
        NSPasteboard.general.changeCount
      }
    }

    // MARK: - Local notifications (UNUserNotificationCenter)

    AsyncFunction("getNotificationPermission") { (promise: Promise) in
      UNUserNotificationCenter.current().getNotificationSettings { settings in
        promise.resolve(Self.settingsDictionary(settings))
      }
    }

    AsyncFunction("requestNotificationPermission") { (promise: Promise) in
      let center = UNUserNotificationCenter.current()
      center.requestAuthorization(options: [.alert, .sound, .badge]) { _, error in
        if let error {
          promise.reject("E_NOTIFICATION_PERMISSION", error.localizedDescription)
          return
        }
        center.getNotificationSettings { settings in
          promise.resolve(Self.settingsDictionary(settings))
        }
      }
    }

    AsyncFunction("scheduleNotification") { (
      title: String,
      body: String,
      timeInterval: Double,
      sound: Bool,
      badge: Int,
      promise: Promise
    ) in
      let content = UNMutableNotificationContent()
      content.title = title
      content.body = body
      if sound {
        content.sound = .default
      }
      if badge >= 0 {
        content.badge = NSNumber(value: badge)
      }

      let trigger: UNNotificationTrigger?
      if timeInterval > 0 {
        trigger = UNTimeIntervalNotificationTrigger(timeInterval: max(1, timeInterval), repeats: false)
      } else {
        trigger = nil
      }

      let identifier = UUID().uuidString
      let request = UNNotificationRequest(identifier: identifier, content: content, trigger: trigger)
      UNUserNotificationCenter.current().add(request) { error in
        if let error {
          promise.reject("E_NOTIFICATION_SCHEDULE", error.localizedDescription)
        } else {
          promise.resolve(identifier)
        }
      }
    }

    AsyncFunction("getPendingNotifications") { (promise: Promise) in
      UNUserNotificationCenter.current().getPendingNotificationRequests { requests in
        promise.resolve(requests.map { request in
          [
            "identifier": request.identifier,
            "title": request.content.title,
            "body": request.content.body,
          ]
        })
      }
    }

    Function("cancelNotification") { (identifier: String) in
      let center = UNUserNotificationCenter.current()
      center.removePendingNotificationRequests(withIdentifiers: [identifier])
      center.removeDeliveredNotifications(withIdentifiers: [identifier])
    }

    Function("cancelAllNotifications") {
      let center = UNUserNotificationCenter.current()
      center.removeAllPendingNotificationRequests()
      center.removeAllDeliveredNotifications()
    }

    Function("setDockBadge") { (count: Int) -> Bool in
      self.onMain {
        NSApplication.shared.dockTile.badgeLabel = count > 0 ? String(count) : nil
        return true
      }
    }

    // MARK: - Microphone permission (AVFoundation; AVAudioSession is macOS-unavailable)

    Function("getAudioPermission") { () -> String in
      Self.audioAuthorizationString(AVCaptureDevice.authorizationStatus(for: .audio))
    }

    AsyncFunction("requestAudioPermission") { (promise: Promise) in
      AVCaptureDevice.requestAccess(for: .audio) { _ in
        promise.resolve(Self.audioAuthorizationString(AVCaptureDevice.authorizationStatus(for: .audio)))
      }
    }

    Function("setAudioMode") { (mode: [String: Any]) -> Bool in
      self.lock.lock()
      self.audioMode = mode
      self.lock.unlock()
      return true
    }

    // MARK: - Secure store (Keychain)

    AsyncFunction("secureStoreGet") { (key: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          let value = try Self.secureStoreGet(key: key)
          promise.resolve(value)
        } catch {
          promise.reject("E_SECURE_STORE_GET", error.localizedDescription)
        }
      }
    }

    AsyncFunction("secureStoreSet") { (value: String, key: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          try Self.secureStoreSet(value: value, key: key)
          promise.resolve(true)
        } catch {
          promise.reject("E_SECURE_STORE_SET", error.localizedDescription)
        }
      }
    }

    AsyncFunction("secureStoreDelete") { (key: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          try Self.secureStoreDelete(key: key)
          promise.resolve(true)
        } catch {
          promise.reject("E_SECURE_STORE_DELETE", error.localizedDescription)
        }
      }
    }
  }

  // MARK: - Keychain helpers

  private static let releaseBundleIdentifier = "com.slopus.happy.mac"
  private static let legacyDataDirectoryName = "HappyMac"
  private static let legacySecureStoreServices = ["app:no-auth", "app:auth", "app"]

  private static var bundleIdentifier: String {
    Bundle.main.bundleIdentifier ?? releaseBundleIdentifier
  }

  private static var secureStoreService: String {
    let bundleId = bundleIdentifier
    return bundleId == releaseBundleIdentifier ? "app.happymac.auth" : "app.happymac.auth.\(bundleId)"
  }

  private static var allowsLegacySecureStoreMigration: Bool {
    bundleIdentifier == releaseBundleIdentifier
  }

  // Mirror Tauri's dev/production identifier split: each bundle id gets its own
  // Application Support directory. Keep the legacy HappyMac directory for an
  // existing production install so it retains its data after the upgrade.
  private static func dataDirectoryURL() -> URL? {
    guard let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
      return nil
    }
    let bundleId = bundleIdentifier
    let canonical = support.appendingPathComponent(bundleId, isDirectory: true)
    let legacy = support.appendingPathComponent(legacyDataDirectoryName, isDirectory: true)
    // Do not gate on the canonical directory being absent: Expo's own filesystem/log
    // helpers may create Application Support/<bundle id> before the store is opened.
    if bundleId == releaseBundleIdentifier,
       FileManager.default.fileExists(atPath: legacy.path) {
      return legacy
    }
    return canonical
  }

  private static func secureStoreQuery(service: String, key: String) -> [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: key,
    ]
  }

  private static func legacySecureStoreQuery(service: String, key: String) -> [String: Any] {
    let encodedKey = Data(key.utf8)
    return [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrGeneric as String: encodedKey,
      kSecAttrAccount as String: encodedKey,
    ]
  }

  private static func readSecureStoreData(_ query: [String: Any]) throws -> Data? {
    var lookup = query
    lookup[kSecMatchLimit as String] = kSecMatchLimitOne
    lookup[kSecReturnData as String] = kCFBooleanTrue
    var item: CFTypeRef?
    let status = SecItemCopyMatching(lookup as CFDictionary, &item)
    if status == errSecItemNotFound {
      return nil
    }
    guard status == errSecSuccess, let data = item as? Data else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: nil)
    }
    return data
  }

  private static func secureStoreDeletedKey(_ key: String) -> String {
    "HappyMacSecureStoreDeleted.\(key)"
  }

  private static func secureStoreFilePath() -> URL? {
    guard let directory = dataDirectoryURL() else {
      return nil
    }
    try? FileManager.default.createDirectory(
      at: directory,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    return directory.appendingPathComponent("secure-store.json")
  }

  private static func readSecureStoreFile() -> [String: String] {
    guard let url = secureStoreFilePath(),
          let data = try? Data(contentsOf: url),
          let map = try? JSONSerialization.jsonObject(with: data) as? [String: String] else {
      return [:]
    }
    return map
  }

  private static func writeSecureStoreFile(_ map: [String: String]) throws {
    guard let url = secureStoreFilePath() else {
      throw NSError(domain: NSPOSIXErrorDomain, code: Int(ENOENT), userInfo: nil)
    }
    if map.isEmpty {
      try? FileManager.default.removeItem(at: url)
      return
    }
    let data = try JSONSerialization.data(withJSONObject: map)
    try data.write(to: url, options: [.atomic])
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
  }

  private static func writeSecureStoreValue(_ value: String, key: String) throws {
    var map = readSecureStoreFile()
    map[key] = value
    try writeSecureStoreFile(map)
    UserDefaults.standard.removeObject(forKey: secureStoreDeletedKey(key))
  }

  private static func deleteSecureStoreValue(key: String) throws {
    var map = readSecureStoreFile()
    if map.removeValue(forKey: key) != nil {
      try writeSecureStoreFile(map)
    }
    UserDefaults.standard.set(true, forKey: secureStoreDeletedKey(key))
  }

  private static func secureStoreGet(key: String) throws -> String? {
    // The file is the steady-state store. Ad-hoc Debug builds change code signature on every
    // rebuild, so a keychain ACL prompts again after each build; with the file first, the one-time
    // keychain migration below is the last time the user is asked.
    if let value = readSecureStoreFile()[key] {
      return value
    }
    if UserDefaults.standard.bool(forKey: secureStoreDeletedKey(key)) {
      return nil
    }

    let query = secureStoreQuery(service: secureStoreService, key: key)
    if let data = try readSecureStoreData(query) {
      let value = String(data: data, encoding: .utf8)
      if let value {
        try? writeSecureStoreValue(value, key: key)
      }
      return value
    }

    // Migrate entries created by expo-secure-store before the macOS target used
    // an app-agnostic keychain ACL. The first read may still require the user to
    // approve keychain access, after which the file copy no longer prompts.
    // Only the production identifier migrates these shared legacy entries; dev
    // and preview must not inherit production's login.
    if allowsLegacySecureStoreMigration {
      for service in legacySecureStoreServices {
        let legacyQuery = legacySecureStoreQuery(service: service, key: key)
        if let data = try readSecureStoreData(legacyQuery) {
          let value = String(data: data, encoding: .utf8)
          if let value {
            try? writeSecureStoreValue(value, key: key)
          }
          deleteLegacySecureStoreItems(key: key)
          return value
        }
      }
    }
    return nil
  }

  private static func secureStoreSet(value: String, key: String) throws {
    try writeSecureStoreValue(value, key: key)
  }

  private static func deleteLegacySecureStoreItems(key: String) {
    for service in legacySecureStoreServices {
      SecItemDelete(legacySecureStoreQuery(service: service, key: key) as CFDictionary)
    }
  }

  private static func secureStoreDelete(key: String) throws {
    try deleteSecureStoreValue(key: key)
    // A logout must not resurrect an old keychain entry on the next read.
    let query = secureStoreQuery(service: secureStoreService, key: key)
    SecItemDelete(query as CFDictionary)
    if allowsLegacySecureStoreMigration {
      deleteLegacySecureStoreItems(key: key)
    }
  }

  fileprivate func emitNotificationResponse(_ payload: [String: Any]) {
    sendEvent("onNotificationResponse", payload)
  }

  private func onMain<T>(_ body: () -> T) -> T {
    if Thread.isMainThread {
      return body()
    }
    return DispatchQueue.main.sync(execute: body)
  }

  private static func audioAuthorizationString(_ status: AVAuthorizationStatus) -> String {
    switch status {
    case .authorized:
      return "granted"
    case .denied:
      return "denied"
    case .restricted:
      return "restricted"
    case .notDetermined:
      return "undetermined"
    @unknown default:
      return "unknown"
    }
  }

  private static func authorizationStatusString(_ status: UNAuthorizationStatus) -> String {
    switch status {
    case .notDetermined:
      return "notDetermined"
    case .denied:
      return "denied"
    case .authorized:
      return "authorized"
    case .provisional:
      return "provisional"
    @unknown default:
      return "unknown"
    }
  }

  private static func settingsDictionary(_ settings: UNNotificationSettings) -> [String: Any] {
    let status = settings.authorizationStatus
    return [
      "status": authorizationStatusString(status),
      "authorized": status == .authorized || status == .provisional,
      "soundEnabled": settings.soundSetting == .enabled,
      "alertEnabled": settings.alertSetting == .enabled,
      "badgeEnabled": settings.badgeSetting == .enabled,
    ]
  }
}


// MARK: - Titlebar drag

/// Handles dragging the hidden-titlebar window from the area React draws under the traffic lights.
/// It lives in the native module so the module can also publish which titlebar rectangles belong
/// to React controls (chat tabs, future titlebar buttons) and must receive clicks instead of
/// starting a window drag.
private final class HappyMacTitlebarDragController {
  static let shared = HappyMacTitlebarDragController()

  private var monitor: Any?
  // Coordinates are from the top-left of the window content, matching RN measureInWindow.
  private var interactiveRectsFromTop: [CGRect] = []

  func install() {
    guard monitor == nil else { return }
    monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown]) { [weak self] event in
      guard let self, let window = event.window else { return event }
      return self.handleTitlebarMouseDown(event, in: window) ? nil : event
    }
  }

  func setInteractiveRects(json: String) {
    guard let data = json.data(using: .utf8),
          let raw = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
      interactiveRectsFromTop = []
      return
    }
    interactiveRectsFromTop = raw.compactMap { entry in
      guard let x = (entry["x"] as? NSNumber)?.doubleValue,
            let y = (entry["y"] as? NSNumber)?.doubleValue,
            let width = (entry["width"] as? NSNumber)?.doubleValue,
            let height = (entry["height"] as? NSNumber)?.doubleValue else {
        return nil
      }
      return CGRect(x: x, y: y, width: width, height: height)
    }
  }

  /// True when a pointer location is in the custom titlebar strip, clear of the traffic lights,
  /// and outside any interactive React rectangle.
  static func isTitlebarDragLocation(
    _ location: NSPoint,
    in window: NSWindow,
    interactiveRectsFromTop: [CGRect]
  ) -> Bool {
    guard window.styleMask.contains(.fullSizeContentView) else { return false }
    guard !window.styleMask.contains(.fullScreen) else { return false }
    let titlebarHeight = max(40, window.frame.height - window.contentLayoutRect.height)
    guard titlebarHeight > 0 else { return false }
    for buttonType in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton] {
      if let button = window.standardWindowButton(buttonType) {
        let frame = button.convert(button.bounds, to: nil)
        if frame.contains(location) {
          return false
        }
      }
    }
    let pointFromTop = NSPoint(x: location.x, y: window.frame.height - location.y)
    guard pointFromTop.y >= 0, pointFromTop.y <= titlebarHeight else { return false }
    for rect in interactiveRectsFromTop where rect.contains(pointFromTop) {
      return false
    }
    return true
  }

  private func handleTitlebarMouseDown(_ event: NSEvent, in window: NSWindow) -> Bool {
    guard !window.isSheet else { return false }
    guard Self.isTitlebarDragLocation(
      event.locationInWindow,
      in: window,
      interactiveRectsFromTop: interactiveRectsFromTop
    ) else {
      return false
    }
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
