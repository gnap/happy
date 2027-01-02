import AppKit
import AVFoundation
import Darwin
import Dispatch
import ExpoModulesCore
import Foundation
import ImageIO
import Network
import React
import Security
import UniformTypeIdentifiers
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

private final class HappyMacOSPathMonitor {
  static let shared = HappyMacOSPathMonitor()

  private let monitor = NWPathMonitor()
  private let queue = DispatchQueue(label: "engineering.happy.macos-network.path", qos: .utility)
  private let lock = NSLock()
  private var satisfied = true
  private var interface = "other"
  private var expensive = false
  private var constrained = false
  private var route: String?
  private var moves = 0

  private init() {
    monitor.pathUpdateHandler = { [weak self] path in
      self?.update(path)
    }
    monitor.start(queue: queue)
  }

  private func update(_ path: NWPath) {
    let nextInterface: String
    if path.status != .satisfied {
      nextInterface = "none"
    } else if path.usesInterfaceType(.wifi) {
      nextInterface = "wifi"
    } else if path.usesInterfaceType(.cellular) {
      nextInterface = "cellular"
    } else if path.usesInterfaceType(.wiredEthernet) {
      nextInterface = "wired"
    } else if path.usesInterfaceType(.loopback) {
      nextInterface = "loopback"
    } else {
      nextInterface = "other"
    }
    let nextRoute = path.status == .satisfied ? path.availableInterfaces.first?.name : nil

    lock.lock()
    if let old = route, let nextRoute, old != nextRoute {
      moves += 1
    }
    if let nextRoute {
      route = nextRoute
    }
    satisfied = path.status == .satisfied
    interface = nextInterface
    expensive = path.isExpensive
    constrained = path.isConstrained
    lock.unlock()
  }

  func snapshot() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    return [
      "satisfied": satisfied,
      "interface": interface,
      "expensive": expensive,
      "constrained": constrained,
      "moves": moves,
    ]
  }
}

private final class HappyMacOSWebSocketEntry {
  let id: String
  let session: URLSession
  let task: URLSessionWebSocketTask
  let delegate: HappyMacOSWebSocketDelegate
  var finished = false

  init(id: String, session: URLSession, task: URLSessionWebSocketTask, delegate: HappyMacOSWebSocketDelegate) {
    self.id = id
    self.session = session
    self.task = task
    self.delegate = delegate
  }
}

private final class HappyMacOSWebSocketDelegate: NSObject, URLSessionWebSocketDelegate {
  weak var owner: HappyMacOSNativeModule?
  let id: String

  init(id: String, owner: HappyMacOSNativeModule) {
    self.id = id
    self.owner = owner
    super.init()
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didOpenWithProtocol protocolName: String?
  ) {
    owner?.webSocketOpened(id: id, protocolName: protocolName)
  }

  func urlSession(
    _ session: URLSession,
    webSocketTask: URLSessionWebSocketTask,
    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
    reason: Data?
  ) {
    let text = reason.flatMap { String(data: $0, encoding: .utf8) } ?? ""
    owner?.webSocketClosed(id: id, code: closeCode.rawValue, reason: text)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    owner?.webSocketCompleted(id: id, error: error)
  }
}

public final class HappyMacOSNativeModule: Module {
  private let notificationDelegate = HappyMacNotificationDelegate()
  private let lock = NSLock()
  private var audioMode: [String: Any] = [:]
  private let networkLock = NSLock()
  private var networkConfigured = false
  private var networkEnabled = false
  private var networkSockets: [String: HappyMacOSWebSocketEntry] = [:]
  private let pathMonitor = HappyMacOSPathMonitor.shared
  private let oauthLock = NSLock()
  private var codexLoginSession: HappyMacCodexLoginSession?
  private var agyLoginSession: HappyMacAgyLoginSession?
  private var grokLoginSession: HappyMacGrokLoginSession?
  private var codexBrowserSession: HappyMacBrowserSession?
  private var grokBrowserSession: HappyMacBrowserSession?

  public func definition() -> ModuleDefinition {
    Name("HappyMacOSNative")
    Events("onNotificationResponse", "onWebSocketEvent")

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

    // MARK: - Image / file pickers

    AsyncFunction("pickImage") { (options: [String: Any], promise: Promise) in
      self.pickImage(options: options, promise: promise)
    }

    AsyncFunction("pickFile") { (options: [String: Any], promise: Promise) in
      self.pickFile(options: options, promise: promise)
    }

    // MARK: - Profile OAuth (Codex device auth + Antigravity Google)

    AsyncFunction("codexLoginPreflight") { (route: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        promise.resolve(self.performCodexLoginPreflight(route: route))
      }
    }

    AsyncFunction("codexLoginStart") { (route: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          promise.resolve(try self.performCodexLoginStart(route: route))
        } catch {
          promise.reject("E_CODEX_LOGIN", Self.oauthErrorMessage(error))
        }
      }
    }

    AsyncFunction("codexLoginFinish") { (promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          promise.resolve(try self.performCodexLoginFinish())
        } catch {
          promise.reject("E_CODEX_LOGIN", Self.oauthErrorMessage(error))
        }
      }
    }

    AsyncFunction("codexLoginCancel") { (promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        self.performCodexLoginCancel()
        promise.resolve()
      }
    }

    AsyncFunction("codexLoginOpenWindow") { (url: String, proxyUrl: String, code: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          try self.performCodexLoginOpenWindow(url: url, proxyUrl: proxyUrl, code: code)
          promise.resolve()
        } catch {
          promise.reject("E_CODEX_LOGIN", Self.oauthErrorMessage(error))
        }
      }
    }

    AsyncFunction("codexLoginCloseWindow") { (promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        self.performCodexLoginCloseWindow()
        promise.resolve()
      }
    }

    AsyncFunction("grokLoginPreflight") { (route: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        promise.resolve(self.performGrokLoginPreflight(route: route))
      }
    }

    AsyncFunction("grokLoginStart") { (route: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          promise.resolve(try self.performGrokLoginStart(route: route))
        } catch {
          promise.reject("E_GROK_LOGIN", Self.oauthErrorMessage(error))
        }
      }
    }

    AsyncFunction("grokLoginFinish") { (promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          promise.resolve(try self.performGrokLoginFinish())
        } catch {
          promise.reject("E_GROK_LOGIN", Self.oauthErrorMessage(error))
        }
      }
    }

    AsyncFunction("grokLoginCancel") { (promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        self.performGrokLoginCancel()
        promise.resolve()
      }
    }

    AsyncFunction("grokLoginOpenWindow") { (url: String, proxyUrl: String, code: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          try self.performGrokLoginOpenWindow(url: url, proxyUrl: proxyUrl, code: code)
          promise.resolve()
        } catch {
          promise.reject("E_GROK_LOGIN", Self.oauthErrorMessage(error))
        }
      }
    }

    AsyncFunction("grokLoginCloseWindow") { (promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        self.performGrokLoginCloseWindow()
        promise.resolve()
      }
    }

    AsyncFunction("agyLoginPreflight") { (route: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        promise.resolve(self.performAgyLoginPreflight(route: route))
      }
    }

    AsyncFunction("agyLoginStart") { (route: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          promise.resolve(try self.performAgyLoginStart(route: route))
        } catch {
          promise.reject("E_AGY_LOGIN", Self.oauthErrorMessage(error))
        }
      }
    }

    AsyncFunction("agyLoginFinish") { (promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          promise.resolve(try self.performAgyLoginFinish())
        } catch {
          promise.reject("E_AGY_LOGIN", Self.oauthErrorMessage(error))
        }
      }
    }

    AsyncFunction("agyLoginCancel") { (promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        self.performAgyLoginCancel()
        promise.resolve()
      }
    }

    AsyncFunction("agyLoginSubmitCode") { (code: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          try self.performAgyLoginSubmitCode(code: code)
          promise.resolve()
        } catch {
          promise.reject("E_AGY_LOGIN", Self.oauthErrorMessage(error))
        }
      }
    }

    AsyncFunction("agyLoginOpenWindow") { (url: String, proxyUrl: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          try self.performAgyLoginOpenWindow(url: url, proxyUrl: proxyUrl)
          promise.resolve()
        } catch {
          promise.reject("E_AGY_LOGIN", Self.oauthErrorMessage(error))
        }
      }
    }

    AsyncFunction("agyLoginCloseWindow") { (promise: Promise) in
      promise.resolve()
    }

    // MARK: - Native network (NSURLSession + URLSessionWebSocketTask)

    Function("configure") { (enabled: Bool) -> [String: Any] in
      self.configureNativeNetwork(enabled: enabled)
    }

    Function("getState") { () -> [String: Any] in
      self.nativeNetworkStateSnapshot()
    }

    Function("getPathState") { () -> [String: Any] in
      self.pathMonitor.snapshot()
    }

    AsyncFunction("connectWebSocket") { (
      id: String,
      url: String,
      headers: [String: String],
      protocols: [String]
    ) -> Bool in
      self.openWebSocket(id: id, url: url, headers: headers, protocols: protocols)
    }

    Function("sendWebSocketText") { (id: String, text: String) -> Bool in
      self.sendWebSocketText(id: id, text: text)
    }

    Function("sendWebSocketBinary") { (id: String, base64: String) -> Bool in
      self.sendWebSocketBinary(id: id, base64: base64)
    }

    Function("closeWebSocket") { (id: String, code: Int, reason: String) -> Bool in
      self.closeWebSocket(id: id, code: code, reason: reason)
    }

    Function("pingWebSocket") { (id: String) -> Bool in
      self.pingWebSocket(id: id)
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

  // MARK: - Image / file pickers

  private struct PreparedImage {
    let data: Data
    let mimeType: String
    let fileName: String
    let width: Int
    let height: Int
  }

  private func pickImage(options: [String: Any], promise: Promise) {
    DispatchQueue.main.async {
      NSApp.activate(ignoringOtherApps: true)
      let panel = NSOpenPanel()
      panel.title = "Choose Image"
      panel.canChooseFiles = true
      panel.canChooseDirectories = false
      panel.allowsMultipleSelection = false
      panel.allowedContentTypes = [.image]
      panel.begin { response in
        guard response == .OK, let url = panel.url else {
          promise.resolve(["canceled": true, "assets": NSNull()])
          return
        }
        let quality = (options["quality"] as? NSNumber)?.doubleValue ?? 0.8
        let includeBase64 = (options["base64"] as? Bool) ?? true
        DispatchQueue.global(qos: .userInitiated).async {
          let result = Self.readPickedImage(url: url, quality: quality, includeBase64: includeBase64)
          DispatchQueue.main.async { promise.resolve(result) }
        }
      }
    }
  }

  private func pickFile(options: [String: Any], promise: Promise) {
    DispatchQueue.main.async {
      NSApp.activate(ignoringOtherApps: true)
      let panel = NSOpenPanel()
      panel.title = "Choose File"
      panel.canChooseFiles = true
      panel.canChooseDirectories = false
      panel.allowsMultipleSelection = false
      panel.allowedContentTypes = [.item]
      panel.begin { response in
        guard response == .OK, let url = panel.url else {
          promise.resolve(["canceled": true, "assets": NSNull()])
          return
        }
        let includeBase64 = (options["base64"] as? Bool) ?? true
        DispatchQueue.global(qos: .userInitiated).async {
          let result = Self.readPickedDocument(url: url, includeBase64: includeBase64)
          DispatchQueue.main.async { promise.resolve(result) }
        }
      }
    }
  }

  private static func mimeType(for url: URL) -> String {
    let contentType = (try? url.resourceValues(forKeys: [.contentTypeKey]).contentType)
      ?? UTType(filenameExtension: url.pathExtension)
    return contentType?.preferredMIMEType ?? "application/octet-stream"
  }

  private static func readPickedImage(url: URL, quality: Double, includeBase64: Bool) -> [String: Any] {
    let accessed = url.startAccessingSecurityScopedResource()
    defer { if accessed { url.stopAccessingSecurityScopedResource() } }
    do {
      let originalData = try Data(contentsOf: url)
      let originalMime = Self.mimeType(for: url)
      let prepared = Self.prepareImageForUpload(
        data: originalData,
        sourceURL: url,
        mimeType: originalMime,
        quality: quality
      )
      var asset: [String: Any] = [
        "uri": url.absoluteString,
        "mimeType": prepared.mimeType,
        "width": prepared.width,
        "height": prepared.height,
        "fileName": prepared.fileName,
        "fileSize": prepared.data.count,
      ]
      if includeBase64 {
        asset["base64"] = prepared.data.base64EncodedString()
      }
      return ["canceled": false, "assets": [asset]]
    } catch {
      return ["canceled": true, "assets": NSNull(), "error": error.localizedDescription]
    }
  }

  private static func readPickedDocument(url: URL, includeBase64: Bool) -> [String: Any] {
    let accessed = url.startAccessingSecurityScopedResource()
    defer { if accessed { url.stopAccessingSecurityScopedResource() } }
    do {
      let data = try Data(contentsOf: url)
      var asset: [String: Any] = [
        "uri": url.absoluteString,
        "name": url.lastPathComponent,
        "size": data.count,
        "mimeType": Self.mimeType(for: url),
      ]
      if includeBase64 {
        asset["base64"] = data.base64EncodedString()
      }
      return ["canceled": false, "assets": [asset]]
    } catch {
      return ["canceled": true, "assets": NSNull(), "error": error.localizedDescription]
    }
  }

  private static func imageDimensions(data: Data) -> (width: Int, height: Int) {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else {
      return (0, 0)
    }
    let width = (properties[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue ?? 0
    let height = (properties[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue ?? 0
    return (width, height)
  }

  private static func hasAlpha(_ image: CGImage) -> Bool {
    switch image.alphaInfo {
    case .none, .noneSkipFirst, .noneSkipLast:
      return false
    case .premultipliedFirst, .premultipliedLast, .first, .last, .alphaOnly:
      return true
    @unknown default:
      return true
    }
  }

  private static func prepareImageForUpload(
    data: Data,
    sourceURL: URL,
    mimeType: String,
    quality: Double
  ) -> PreparedImage {
    let sourceName = sourceURL.lastPathComponent
    let lowerMime = mimeType.lowercased()
    let originalDimensions = Self.imageDimensions(data: data)

    if lowerMime == "image/gif" {
      return PreparedImage(
        data: data,
        mimeType: "image/gif",
        fileName: sourceName,
        width: originalDimensions.width,
        height: originalDimensions.height
      )
    }

    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else {
      return PreparedImage(
        data: data,
        mimeType: mimeType,
        fileName: sourceName,
        width: originalDimensions.width,
        height: originalDimensions.height
      )
    }

    let width = originalDimensions.width
    let height = originalDimensions.height
    let longest = Double(max(width, height))
    let maxDimension = 2048.0
    let scale = longest > maxDimension ? maxDimension / longest : 1.0
    let targetMaxPixelSize = max(1, Int((longest * scale).rounded()))

    let thumbnailOptions: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: targetMaxPixelSize,
      kCGImageSourceShouldCacheImmediately: true,
    ]
    let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions as CFDictionary)
      ?? CGImageSourceCreateImageAtIndex(source, 0, nil)

    guard let cgImage else {
      return PreparedImage(
        data: data,
        mimeType: mimeType,
        fileName: sourceName,
        width: width,
        height: height
      )
    }

    let preserveAlpha = Self.hasAlpha(cgImage)
    let outputMime = preserveAlpha ? "image/png" : "image/jpeg"
    let outputUTI = (preserveAlpha ? UTType.png : UTType.jpeg).identifier as CFString
    let outputData = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(outputData as CFMutableData, outputUTI, 1, nil) else {
      return PreparedImage(
        data: data,
        mimeType: mimeType,
        fileName: sourceName,
        width: width,
        height: height
      )
    }

    var properties: [CFString: Any] = [:]
    if !preserveAlpha {
      properties[kCGImageDestinationLossyCompressionQuality] = max(0.0, min(1.0, quality))
    }
    CGImageDestinationAddImage(destination, cgImage, properties as CFDictionary)
    guard CGImageDestinationFinalize(destination) else {
      return PreparedImage(
        data: data,
        mimeType: mimeType,
        fileName: sourceName,
        width: width,
        height: height
      )
    }

    let stem = sourceURL.deletingPathExtension().lastPathComponent
    let fileName = preserveAlpha ? "\(stem).png" : "\(stem).jpg"
    return PreparedImage(
      data: outputData as Data,
      mimeType: outputMime,
      fileName: fileName,
      width: cgImage.width,
      height: cgImage.height
    )
  }

  // MARK: - Native network helpers

  private func configureNativeNetwork(enabled: Bool) -> [String: Any] {
    networkLock.lock()
    defer { networkLock.unlock() }

    if networkConfigured && networkEnabled != enabled {
      return [
        "enabled": enabled,
        "applied": networkEnabled,
        "requiresRestart": true,
      ]
    }

    networkConfigured = true
    networkEnabled = enabled

    if enabled {
      RCTSetCustomNSURLSessionConfigurationProvider {
        Self.makeURLSessionConfiguration(
          timeoutIntervalForRequest: 60,
          timeoutIntervalForResource: 300,
          maximumConnectionsPerHost: 6
        )
      }
    }

    return [
      "enabled": enabled,
      "applied": networkEnabled,
      "requiresRestart": false,
    ]
  }

  private static func makeURLSessionConfiguration(
    timeoutIntervalForRequest: TimeInterval,
    timeoutIntervalForResource: TimeInterval,
    maximumConnectionsPerHost: Int
  ) -> URLSessionConfiguration {
    let configuration = URLSessionConfiguration.default
    configuration.waitsForConnectivity = true
    configuration.timeoutIntervalForRequest = timeoutIntervalForRequest
    configuration.timeoutIntervalForResource = timeoutIntervalForResource
    configuration.httpMaximumConnectionsPerHost = maximumConnectionsPerHost
    configuration.allowsCellularAccess = true
    configuration.allowsExpensiveNetworkAccess = true
    configuration.allowsConstrainedNetworkAccess = true
    return configuration
  }

  private func nativeNetworkStateSnapshot() -> [String: Any] {
    networkLock.lock()
    let configured = networkConfigured
    let enabled = networkEnabled
    let socketCount = networkSockets.count
    networkLock.unlock()
    return [
      "configured": configured,
      "enabled": enabled,
      "sockets": socketCount,
      "path": pathMonitor.snapshot(),
    ]
  }

  private func activeWebSocketEntry(_ id: String) -> HappyMacOSWebSocketEntry? {
    networkLock.lock()
    defer { networkLock.unlock() }
    guard let entry = networkSockets[id], !entry.finished else { return nil }
    return entry
  }

  private func openWebSocket(id: String, url: String, headers: [String: String], protocols: [String]) -> Bool {
    guard let parsed = URL(string: url), let scheme = parsed.scheme?.lowercased(), scheme == "ws" || scheme == "wss" else {
      emitWebSocketError(id: id, message: "Invalid WebSocket URL")
      return false
    }

    networkLock.lock()
    if networkSockets[id] != nil {
      networkLock.unlock()
      emitWebSocketError(id: id, message: "WebSocket id already exists")
      return false
    }
    networkLock.unlock()

    var request = URLRequest(url: parsed)
    for (name, value) in headers {
      request.setValue(value, forHTTPHeaderField: name)
    }
    if !protocols.isEmpty {
      request.setValue(protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
    }

    let configuration = Self.makeURLSessionConfiguration(
      timeoutIntervalForRequest: 60,
      timeoutIntervalForResource: 3600,
      maximumConnectionsPerHost: 6
    )
    let delegate = HappyMacOSWebSocketDelegate(id: id, owner: self)
    let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
    let task = session.webSocketTask(with: request)
    task.maximumMessageSize = 8 * 1024 * 1024
    let entry = HappyMacOSWebSocketEntry(id: id, session: session, task: task, delegate: delegate)

    networkLock.lock()
    if networkSockets[id] != nil {
      networkLock.unlock()
      session.invalidateAndCancel()
      emitWebSocketError(id: id, message: "WebSocket id already exists")
      return false
    }
    networkSockets[id] = entry
    networkLock.unlock()

    task.resume()
    receiveWebSocket(id: id, task: task)
    return true
  }

  private func receiveWebSocket(id: String, task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        guard self.activeWebSocketEntry(id) != nil else { return }
        switch message {
        case .string(let text):
          self.emitWebSocketEvent(["id": id, "type": "message", "text": text])
        case .data(let data):
          self.emitWebSocketEvent(["id": id, "type": "message", "binary": data.base64EncodedString()])
        @unknown default:
          break
        }
        self.receiveWebSocket(id: id, task: task)
      case .failure(let error):
        self.webSocketCompleted(id: id, error: error)
      }
    }
  }

  private func sendWebSocketText(id: String, text: String) -> Bool {
    guard let entry = activeWebSocketEntry(id) else { return false }
    entry.task.send(.string(text)) { [weak self] error in
      if let error {
        self?.emitWebSocketError(id: id, message: error.localizedDescription)
        self?.webSocketCompleted(id: id, error: error)
      }
    }
    return true
  }

  private func sendWebSocketBinary(id: String, base64: String) -> Bool {
    guard let entry = activeWebSocketEntry(id) else { return false }
    guard let data = Data(base64Encoded: base64) else {
      emitWebSocketError(id: id, message: "Invalid binary payload")
      return false
    }
    entry.task.send(.data(data)) { [weak self] error in
      if let error {
        self?.emitWebSocketError(id: id, message: error.localizedDescription)
        self?.webSocketCompleted(id: id, error: error)
      }
    }
    return true
  }

  private func pingWebSocket(id: String) -> Bool {
    guard let entry = activeWebSocketEntry(id) else { return false }
    entry.task.sendPing { [weak self] error in
      if let error {
        self?.emitWebSocketError(id: id, message: error.localizedDescription)
        self?.webSocketCompleted(id: id, error: error)
      }
    }
    return true
  }

  @discardableResult
  private func closeWebSocket(id: String, code: Int, reason: String) -> Bool {
    networkLock.lock()
    guard let entry = networkSockets[id], !entry.finished else {
      networkLock.unlock()
      return false
    }
    entry.finished = true
    networkSockets.removeValue(forKey: id)
    networkLock.unlock()

    let closeCode = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure
    entry.task.cancel(with: closeCode, reason: reason.data(using: .utf8))
    entry.session.invalidateAndCancel()
    emitWebSocketEvent([
      "id": id,
      "type": "close",
      "code": code,
      "reason": reason,
      "wasClean": code == 1000,
    ])
    return true
  }

  fileprivate func webSocketOpened(id: String, protocolName: String?) {
    guard activeWebSocketEntry(id) != nil else { return }
    emitWebSocketEvent(["id": id, "type": "open", "protocol": protocolName ?? ""])
  }

  fileprivate func webSocketClosed(id: String, code: Int, reason: String) {
    finishWebSocket(id: id) { [weak self] entry in
      entry.session.invalidateAndCancel()
      self?.emitWebSocketEvent([
        "id": id,
        "type": "close",
        "code": code,
        "reason": reason,
        "wasClean": code == 1000,
      ])
    }
  }

  fileprivate func webSocketCompleted(id: String, error: Error?) {
    finishWebSocket(id: id) { [weak self] entry in
      entry.session.invalidateAndCancel()
      if let error {
        self?.emitWebSocketEvent([
          "id": id,
          "type": "error",
          "message": error.localizedDescription,
        ])
      }
      self?.emitWebSocketEvent([
        "id": id,
        "type": "close",
        "code": error == nil ? 1000 : 1006,
        "reason": error?.localizedDescription ?? "",
        "wasClean": error == nil,
      ])
    }
  }

  private func finishWebSocket(id: String, body: (HappyMacOSWebSocketEntry) -> Void) {
    networkLock.lock()
    guard let entry = networkSockets.removeValue(forKey: id), !entry.finished else {
      networkLock.unlock()
      return
    }
    entry.finished = true
    networkLock.unlock()
    body(entry)
  }

  private func emitWebSocketError(id: String, message: String) {
    emitWebSocketEvent(["id": id, "type": "error", "message": message])
  }

  private func emitWebSocketEvent(_ payload: [String: Any]) {
    sendEvent("onWebSocketEvent", payload)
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

// MARK: - Profile OAuth (Codex device authorization and Antigravity Google login)

private final class HappyMacOAuthError: LocalizedError {
  let message: String

  init(_ message: String) {
    self.message = message
  }

  var errorDescription: String? {
    message
  }
}

private final class HappyMacOAuthOutput {
  private let lock = NSLock()
  private var buffer = ""

  func append(_ data: Data) {
    guard !data.isEmpty else { return }
    let chunk = String(data: data, encoding: .utf8) ?? String(decoding: data, as: UTF8.self)
    lock.lock()
    buffer.append(chunk)
    lock.unlock()
  }

  func snapshot() -> String {
    lock.lock()
    defer { lock.unlock() }
    return buffer
  }
}

private class HappyMacOAuthLoginSession {
  let process: Process
  let directory: URL
  let output: HappyMacOAuthOutput
  let stdoutPipe: Pipe
  let stderrPipe: Pipe
  private let stateLock = NSLock()
  private let waitLock = NSLock()
  private var cancelled = false

  init(process: Process, directory: URL, output: HappyMacOAuthOutput, stdoutPipe: Pipe, stderrPipe: Pipe) {
    self.process = process
    self.directory = directory
    self.output = output
    self.stdoutPipe = stdoutPipe
    self.stderrPipe = stderrPipe
  }

  func markCancelled() {
    stateLock.lock()
    cancelled = true
    stateLock.unlock()
  }

  var isCancelled: Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return cancelled
  }

  func terminate() {
    if process.isRunning {
      kill(process.processIdentifier, SIGKILL)
    }
  }

  func waitUntilExit() {
    waitLock.lock()
    defer { waitLock.unlock() }
    if process.isRunning {
      process.waitUntilExit()
    }
  }

  func cleanup() {
    stdoutPipe.fileHandleForReading.readabilityHandler = nil
    stderrPipe.fileHandleForReading.readabilityHandler = nil
    try? FileManager.default.removeItem(at: directory)
  }
}

private final class HappyMacCodexLoginSession: HappyMacOAuthLoginSession {}
private final class HappyMacGrokLoginSession: HappyMacOAuthLoginSession {}

private final class HappyMacAgyLoginSession: HappyMacOAuthLoginSession {
  let stdinPipe: Pipe

  init(process: Process, directory: URL, output: HappyMacOAuthOutput, stdoutPipe: Pipe, stderrPipe: Pipe, stdinPipe: Pipe) {
    self.stdinPipe = stdinPipe
    super.init(process: process, directory: directory, output: output, stdoutPipe: stdoutPipe, stderrPipe: stderrPipe)
  }

  func submit(code: String) throws {
    try stdinPipe.fileHandleForWriting.write(contentsOf: Data((code + "\n").utf8))
  }
}

private final class HappyMacBrowserSession {
  let process: Process
  let directory: URL

  init(process: Process, directory: URL) {
    self.process = process
    self.directory = directory
  }
}

private enum HappyMacOAuthRedirect {
  case code(String)
  case denied(String)
}

extension HappyMacOSNativeModule {
  private static let oauthWaitForURLSeconds: TimeInterval = 30
  private static let oauthRouteConnectTimeout: TimeInterval = 0.4
  private static let oauthTokenTrimCharacters = CharacterSet(charactersIn: "\"'()<>,;.[]:")

  private static func nowMs() -> Int {
    Int((Date().timeIntervalSince1970 * 1000).rounded())
  }

  private static func happyHome() -> URL {
    let environment = ProcessInfo.processInfo.environment
    if let value = environment["HAPPY_HOME_DIR"], !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return URL(fileURLWithPath: value)
    }
    let home = environment["HOME"] ?? NSHomeDirectory()
    return URL(fileURLWithPath: home).appendingPathComponent(".happy")
  }

  private static func oauthErrorMessage(_ error: Error) -> String {
    if let oauth = error as? HappyMacOAuthError {
      return oauth.message
    }
    return error.localizedDescription
  }

  private static func optionalValue(_ value: String?) -> Any {
    if let value {
      return value
    }
    return NSNull()
  }

  private static func isExecutableFile(_ path: String) -> Bool {
    guard !path.isEmpty else { return false }
    var isDirectory: ObjCBool = false
    let manager = FileManager.default
    guard manager.fileExists(atPath: path, isDirectory: &isDirectory), !isDirectory.boolValue else {
      return false
    }
    return manager.isExecutableFile(atPath: path)
  }

  private static func pathComponents(_ value: String?) -> [String] {
    guard let value else { return [] }
    return value.split(separator: ":").map(String.init).filter { !$0.isEmpty }
  }

  private static func joinPath(_ directory: String, _ name: String) -> String {
    URL(fileURLWithPath: directory).appendingPathComponent(name).path
  }

  private static func findCodexExecutable() throws -> URL {
    let environment = ProcessInfo.processInfo.environment
    if let explicit = environment["HAPPY_CODEX_BIN"] {
      if isExecutableFile(explicit) {
        return URL(fileURLWithPath: explicit)
      }
      throw HappyMacOAuthError("HAPPY_CODEX_BIN points at \(explicit), which is not an executable file")
    }
    let home = environment["HOME"] ?? NSHomeDirectory()
    let candidates = [
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
      "/usr/bin/codex",
      joinPath(home, ".bun/bin/codex"),
      joinPath(home, ".local/bin/codex"),
      joinPath(home, ".npm-global/bin/codex"),
    ]
    for candidate in candidates where isExecutableFile(candidate) {
      return URL(fileURLWithPath: candidate)
    }
    for directory in pathComponents(environment["PATH"]) {
      let candidate = joinPath(directory, "codex")
      if isExecutableFile(candidate) {
        return URL(fileURLWithPath: candidate)
      }
    }
    throw HappyMacOAuthError("Codex CLI not found. Install it (npm i -g @openai/codex, or brew install codex) or set HAPPY_CODEX_BIN.")
  }

  private static func findAgyExecutable() throws -> URL {
    let environment = ProcessInfo.processInfo.environment
    for key in ["HAPPY_AGY_BIN", "ANTIGRAVITY_CLI_PATH"] {
      if let explicit = environment[key] {
        let trimmed = explicit.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
          continue
        }
        if isExecutableFile(trimmed) {
          return URL(fileURLWithPath: trimmed)
        }
        throw HappyMacOAuthError("\(key) points at \(trimmed), which is not an executable file")
      }
    }
    let home = environment["HOME"] ?? NSHomeDirectory()
    let candidates = [
      joinPath(home, ".local/bin/agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
    ]
    for candidate in candidates where isExecutableFile(candidate) {
      return URL(fileURLWithPath: candidate)
    }
    for directory in pathComponents(environment["PATH"]) {
      let candidate = joinPath(directory, "agy")
      if isExecutableFile(candidate) {
        return URL(fileURLWithPath: candidate)
      }
    }
    throw HappyMacOAuthError("Antigravity CLI not found. Install it from https://antigravity.google/cli/install.sh or set HAPPY_AGY_BIN.")
  }

  private static func findGrokExecutable() throws -> URL {
    let environment = ProcessInfo.processInfo.environment
    for key in ["HAPPY_GROK_BIN", "GROK_CLI_PATH"] {
      if let explicit = environment[key] {
        let trimmed = explicit.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
          continue
        }
        if isExecutableFile(trimmed) {
          return URL(fileURLWithPath: trimmed)
        }
        throw HappyMacOAuthError("\(key) points at \(trimmed), which is not an executable file")
      }
    }
    let home = environment["HOME"] ?? NSHomeDirectory()
    let candidates = [
      joinPath(home, ".local/bin/grok"),
      "/opt/homebrew/bin/grok",
      "/usr/local/bin/grok",
      joinPath(home, ".bun/bin/grok"),
      "/usr/bin/grok",
    ]
    for candidate in candidates where isExecutableFile(candidate) {
      return URL(fileURLWithPath: candidate)
    }
    for directory in pathComponents(environment["PATH"]) {
      let candidate = joinPath(directory, "grok")
      if isExecutableFile(candidate) {
        return URL(fileURLWithPath: candidate)
      }
    }
    throw HappyMacOAuthError("Grok CLI not found. Install the official Grok Build CLI (installer writes ~/.local/bin/grok) or set HAPPY_GROK_BIN.")
  }

  private static func chromeCandidates() -> [String] {
    let home = ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory()
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      joinPath(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
    ]
  }

  private static func findChromeOptional() -> URL? {
    let environment = ProcessInfo.processInfo.environment
    if let explicit = environment["HAPPY_CHROME_BIN"], isExecutableFile(explicit) {
      return URL(fileURLWithPath: explicit)
    }
    for candidate in chromeCandidates() where isExecutableFile(candidate) {
      return URL(fileURLWithPath: candidate)
    }
    for directory in pathComponents(environment["PATH"]) {
      for name in ["google-chrome", "google-chrome-stable", "chrome"] {
        let candidate = joinPath(directory, name)
        if isExecutableFile(candidate) {
          return URL(fileURLWithPath: candidate)
        }
      }
    }
    return nil
  }

  private static func findChromeExecutable() throws -> URL {
    let environment = ProcessInfo.processInfo.environment
    if let explicit = environment["HAPPY_CHROME_BIN"] {
      let trimmed = explicit.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty {
        if isExecutableFile(trimmed) {
          return URL(fileURLWithPath: trimmed)
        }
        throw HappyMacOAuthError("HAPPY_CHROME_BIN points at \(trimmed), which is not an executable file")
      }
    }
    if let found = findChromeOptional() {
      return found
    }
    throw HappyMacOAuthError("Google Chrome not found. Install Chrome or set HAPPY_CHROME_BIN.")
  }

  private static func canConnectTcp(port: Int, timeout: TimeInterval) -> Bool {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { return false }
    defer { close(fd) }
    let flags = fcntl(fd, F_GETFL, 0)
    if flags >= 0 {
      _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK)
    }
    var address = sockaddr_in()
    address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    address.sin_family = sa_family_t(AF_INET)
    address.sin_port = in_port_t(port).bigEndian
    _ = "127.0.0.1".withCString { inet_pton(AF_INET, $0, &address.sin_addr) }
    let result = withUnsafePointer(to: &address) { pointer in
      pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { socketPointer in
        connect(fd, socketPointer, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    if result == 0 {
      return true
    }
    if errno != EINPROGRESS {
      return false
    }
    var descriptor = pollfd(fd: fd, events: Int16(POLLOUT), revents: 0)
    let polled = poll(&descriptor, 1, Int32(timeout * 1000))
    if polled <= 0 {
      return false
    }
    var soError: Int32 = 0
    var length = socklen_t(MemoryLayout<Int32>.size)
    let optionResult = getsockopt(fd, SOL_SOCKET, SO_ERROR, &soError, &length)
    return optionResult == 0 && soError == 0
  }

  private static func routePortValue(_ raw: Any?) -> Int? {
    guard let raw, !(raw is Bool) else { return nil }
    if let number = raw as? NSNumber {
      guard String(cString: number.objCType) != "c" else { return nil }
      let port = number.intValue
      guard number.doubleValue == Double(port) else { return nil }
      return port
    }
    if let spec = raw as? [String: Any] {
      if let only = spec["only"] {
        guard let hosts = only as? [String] else { return nil }
        guard hosts.allSatisfy({ !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) else {
          return nil
        }
      }
      return routePortValue(spec["port"])
    }
    return nil
  }

  private static func routeProxy(route: String) throws -> String? {
    let name = route.trimmingCharacters(in: .whitespacesAndNewlines)
    if name.isEmpty || name == "direct" {
      return nil
    }
    let table = happyHome().appendingPathComponent("proxy-routes.json")
    let text: String
    do {
      text = try String(contentsOf: table, encoding: .utf8)
    } catch {
      throw HappyMacOAuthError("route \"\(name)\" was selected, but this machine has no route table (\(table.path))")
    }
    let parsed: Any
    do {
      parsed = try JSONSerialization.jsonObject(with: Data(text.utf8))
    } catch {
      throw HappyMacOAuthError("\(table.path) is not valid JSON: \(error.localizedDescription)")
    }
    guard let dictionary = parsed as? [String: Any],
          let raw = dictionary[name],
          let port = routePortValue(raw),
          (1...65535).contains(port) else {
      throw HappyMacOAuthError("route \"\(name)\" is not served by this machine")
    }
    if !canConnectTcp(port: port, timeout: oauthRouteConnectTimeout) {
      throw HappyMacOAuthError("route \"\(name)\" is not reachable on 127.0.0.1:\(port); start the daemon that serves it")
    }
    return "http://127.0.0.1:\(port)"
  }

  private static func applyProxyEnvironment(_ environment: inout [String: String], proxyUrl: String?, direct: Bool) {
    let keys = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"]
    if let proxyUrl {
      for key in keys {
        environment[key] = proxyUrl
      }
      environment["NO_PROXY"] = "localhost,127.0.0.1,::1"
      environment["no_proxy"] = "localhost,127.0.0.1,::1"
    } else if direct {
      for key in keys {
        environment.removeValue(forKey: key)
      }
    }
  }

  private static func makeLoginDirectory(name: String) throws -> URL {
    let directory = happyHome()
      .appendingPathComponent("tmp")
      .appendingPathComponent(name)
      .appendingPathComponent("\(ProcessInfo.processInfo.processIdentifier)-\(nowMs())")
    do {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    } catch {
      throw HappyMacOAuthError("could not create \(directory.path): \(error.localizedDescription)")
    }
    try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
    return directory
  }

  private static func attachReader(_ pipe: Pipe, to output: HappyMacOAuthOutput) {
    pipe.fileHandleForReading.readabilityHandler = { handle in
      let data = handle.availableData
      if data.isEmpty {
        handle.readabilityHandler = nil
        return
      }
      output.append(data)
    }
  }

  private static func exitStatus(_ process: Process) -> String {
    if process.terminationReason == .exit {
      return "exit status: \(process.terminationStatus)"
    }
    return "signal: \(process.terminationStatus)"
  }

  private static func splitLines(_ text: String) -> [String] {
    let normalized = text
      .replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n")
    var lines = normalized.components(separatedBy: "\n")
    if lines.last == "" {
      lines.removeLast()
    }
    return lines
  }

  private static func stripAnsi(_ input: String) -> String {
    var out = String()
    var iterator = input.unicodeScalars.makeIterator()
    while let scalar = iterator.next() {
      if scalar.value != 0x1B {
        out.unicodeScalars.append(scalar)
        continue
      }
      guard let next = iterator.next() else { break }
      if next.value == 0x5B {
        while let inner = iterator.next() {
          if inner.value >= 0x40 && inner.value <= 0x7E {
            break
          }
        }
      }
    }
    return out
  }

  private static func trimmedToken(_ token: String) -> String {
    token.trimmingCharacters(in: oauthTokenTrimCharacters)
  }

  private static func looksLikeUserCode(_ value: String) -> Bool {
    let scalars = Array(value.unicodeScalars)
    let compact = scalars.filter { $0.value != 0x2D }
    guard compact.count >= 4 && compact.count <= 16 else { return false }
    let isAlphanumeric = compact.allSatisfy { scalar in
      let value = scalar.value
      return (value >= 0x30 && value <= 0x39)
        || (value >= 0x41 && value <= 0x5A)
        || (value >= 0x61 && value <= 0x7A)
    }
    guard isAlphanumeric else { return false }
    let hasDigit = compact.contains { $0.value >= 0x30 && $0.value <= 0x39 }
    let allLowercase = scalars.allSatisfy { $0.value >= 0x61 && $0.value <= 0x7A }
    return (hasDigit || value.contains("-")) && !allLowercase
  }

  private static func parseCodexLoginOutput(_ input: String) -> (String, String?)? {
    let text = stripAnsi(input)
    let allTokens = text.split(whereSeparator: { $0.isWhitespace }).map(String.init)
    var foundURL: String?
    for token in allTokens {
      let candidate = trimmedToken(token)
      if candidate.hasPrefix("https://") && (candidate.contains("openai.com") || candidate.contains("chatgpt.com")) {
        foundURL = candidate
        break
      }
    }
    guard let url = foundURL else { return nil }

    var code: String?
    let lines = splitLines(text)
    for (index, line) in lines.enumerated() {
      if !line.lowercased().contains("code") {
        continue
      }
      let tokens = line.split(whereSeparator: { $0.isWhitespace }).map(String.init)
      for (position, token) in tokens.enumerated() where trimmedToken(token).lowercased() == "code" {
        if position + 1 < tokens.count {
          let next = trimmedToken(tokens[position + 1])
          if looksLikeUserCode(next) {
            code = next
          }
        }
      }
      if code != nil {
        break
      }
      for nextLine in lines.dropFirst(index + 1) {
        let trimmed = nextLine.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
          continue
        }
        let firstToken = trimmed.split(whereSeparator: { $0.isWhitespace }).first.map(String.init) ?? ""
        let candidate = trimmedToken(firstToken)
        if looksLikeUserCode(candidate) {
          code = candidate
        }
        break
      }
      if code != nil {
        break
      }
    }

    if code == nil, let questionMark = url.firstIndex(of: "?") {
      let query = String(url[url.index(after: questionMark)...])
      for pair in query.split(separator: "&", omittingEmptySubsequences: false) {
        let pieces = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
        if pieces.count == 2 {
          let key = String(pieces[0])
          let value = String(pieces[1])
          if (key == "user_code" || key == "code") && !value.isEmpty {
            code = value
            break
          }
        }
      }
    }

    if code == nil {
      for token in allTokens {
        let candidate = trimmedToken(token)
        let hasUppercase = candidate.unicodeScalars.contains { $0.value >= 0x41 && $0.value <= 0x5A }
        if candidate.contains("-"), hasUppercase, looksLikeUserCode(candidate) {
          code = candidate
          break
        }
      }
    }

    return (url, code)
  }

  private static func parseAgyLoginOutput(_ input: String) -> String? {
    let text = stripAnsi(input)
    for token in text.split(whereSeparator: { $0.isWhitespace }).map(String.init) {
      let candidate = trimmedToken(token)
      if candidate.hasPrefix("https://")
        && (candidate.contains("accounts.google.com") || candidate.contains("antigravity.google/oauth")) {
        return candidate
      }
    }
    return nil
  }

  private static func isGrokSignInURL(_ value: String) -> Bool {
    guard value.hasPrefix("https://") else { return false }
    guard let hostEnd = value.dropFirst("https://".count).firstIndex(where: { $0 == "/" || $0 == ":" }) else {
      return false
    }
    let host = String(value[value.index(value.startIndex, offsetBy: "https://".count)..<hostEnd]).lowercased()
    return host == "x.ai" || host.hasSuffix(".x.ai")
  }

  private static func withGrokUserCode(_ url: String, code: String?) -> String {
    guard let code, !code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return url }
    if queryParam(url, key: "user_code") != nil { return url }
    let separator = url.contains("?") ? "&" : "?"
    return "\(url)\(separator)user_code=\(code.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? code)"
  }

  private static func parseGrokLoginOutput(_ input: String) -> (String, String?)? {
    let text = stripAnsi(input)
    let allTokens = text.split(whereSeparator: { $0.isWhitespace }).map(String.init)
    var foundURL: String?
    for token in allTokens {
      let candidate = trimmedToken(token)
      if isGrokSignInURL(candidate) && (candidate.contains("device") || candidate.contains("oauth")) {
        foundURL = candidate
        break
      }
    }
    if foundURL == nil {
      for token in allTokens {
        let candidate = trimmedToken(token)
        if isGrokSignInURL(candidate) {
          foundURL = candidate
          break
        }
      }
    }
    guard let url = foundURL else { return nil }
    var code = queryParam(url, key: "user_code") ?? queryParam(url, key: "code")
    if code == nil {
      let lines = splitLines(text)
      for (index, line) in lines.enumerated() {
        if !line.lowercased().contains("code") { continue }
        let tokens = line.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        for (position, token) in tokens.enumerated() where trimmedToken(token).lowercased() == "code" {
          if position + 1 < tokens.count {
            let next = trimmedToken(tokens[position + 1])
            if looksLikeUserCode(next) { code = next }
          }
        }
        if code != nil { break }
        for nextLine in lines.dropFirst(index + 1) {
          let trimmed = nextLine.trimmingCharacters(in: .whitespacesAndNewlines)
          if trimmed.isEmpty { continue }
          let firstToken = trimmed.split(whereSeparator: { $0.isWhitespace }).first.map(String.init) ?? ""
          let candidate = trimmedToken(firstToken)
          if looksLikeUserCode(candidate) { code = candidate }
          break
        }
        if code != nil { break }
      }
    }
    if code == nil {
      for token in allTokens {
        let candidate = trimmedToken(token)
        let hasUppercase = candidate.unicodeScalars.contains { $0.value >= 0x41 && $0.value <= 0x5A }
        if candidate.contains("-"), hasUppercase, looksLikeUserCode(candidate) {
          code = candidate
          break
        }
      }
    }
    return (url, code)
  }

  private static func hexNibble(_ byte: UInt8) -> UInt8? {
    switch byte {
    case 48...57:
      return byte - 48
    case 65...70:
      return byte - 55
    case 97...102:
      return byte - 87
    default:
      return nil
    }
  }

  private static func percentDecode(_ value: String) -> String {
    let bytes = Array(value.utf8)
    var out = [UInt8]()
    out.reserveCapacity(bytes.count)
    var index = 0
    while index < bytes.count {
      if bytes[index] == 0x25, index + 2 < bytes.count,
         let high = hexNibble(bytes[index + 1]), let low = hexNibble(bytes[index + 2]) {
        out.append((high << 4) | low)
        index += 3
        continue
      }
      if bytes[index] == 0x2B {
        out.append(0x20)
      } else {
        out.append(bytes[index])
      }
      index += 1
    }
    return String(decoding: out, as: UTF8.self)
  }

  private static func queryParam(_ url: String, key: String) -> String? {
    guard let questionMark = url.firstIndex(of: "?") else { return nil }
    let afterQuestionMark = url[url.index(after: questionMark)...]
    let query = afterQuestionMark.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
    for pair in query.split(separator: "&", omittingEmptySubsequences: false) {
      let pieces = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
      if pieces.count == 2, String(pieces[0]) == key {
        return percentDecode(String(pieces[1]))
      }
    }
    return nil
  }

  private static func parseOAuthRedirect(_ url: String) -> HappyMacOAuthRedirect? {
    guard url.hasPrefix("https://") else { return nil }
    let rest = String(url.dropFirst("https://".count))
    let authorityAndPath = rest.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? rest
    if authorityAndPath.lowercased() != "antigravity.google/oauth-callback" {
      return nil
    }
    if let error = queryParam(url, key: "error"), !error.isEmpty {
      return .denied(error)
    }
    if let code = queryParam(url, key: "code"), !code.isEmpty {
      return .code(code)
    }
    return .denied("the sign-in callback carried no authorization code")
  }

  private static func normalizeAgyCodeInput(_ input: String) throws -> String {
    let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty {
      throw HappyMacOAuthError("enter the authorization code")
    }
    if trimmed.contains("://") || trimmed.contains("code=") {
      switch parseOAuthRedirect(trimmed) {
      case .code(let code):
        return code
      case .denied(let error):
        throw HappyMacOAuthError("sign-in failed: \(error)")
      case nil:
        throw HappyMacOAuthError("that URL is not an Antigravity sign-in callback")
      }
    }
    return trimmed
  }

  private static func parseJsonObject(_ value: String) -> [String: Any]? {
    guard let data = value.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data),
          let dictionary = object as? [String: Any] else {
      return nil
    }
    return dictionary
  }

  private static func nonEmptyString(_ value: Any?) -> String? {
    guard let string = value as? String, !string.isEmpty else { return nil }
    return string
  }

  private static func isUsableCodexAuth(_ value: String) -> Bool {
    guard let parsed = parseJsonObject(value) else { return false }
    if nonEmptyString(parsed["OPENAI_API_KEY"]) != nil {
      return true
    }
    guard let tokens = parsed["tokens"] as? [String: Any] else { return false }
    return nonEmptyString(tokens["access_token"]) != nil || nonEmptyString(tokens["refresh_token"]) != nil
  }

  private static func isUsableAgyToken(_ value: String) -> Bool {
    guard let parsed = parseJsonObject(value), let token = parsed["token"] as? [String: Any] else {
      return false
    }
    return nonEmptyString(token["access_token"]) != nil || nonEmptyString(token["refresh_token"]) != nil
  }

  private static func isUsableGrokAuth(_ value: String) -> Bool {
    let scope = "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828"
    guard let parsed = parseJsonObject(value), let record = parsed[scope] as? [String: Any] else {
      return false
    }
    if let mode = nonEmptyString(record["auth_mode"]), mode != "oidc" {
      return false
    }
    return nonEmptyString(record["key"]) != nil || nonEmptyString(record["refresh_token"]) != nil
  }

  private static func agyTokenMetadata(_ value: String) -> (String?, String?) {
    guard let parsed = parseJsonObject(value) else { return (nil, nil) }
    let emailValue: Any? = parsed.keys.contains("id_token_email") ? parsed["id_token_email"] : parsed["email"]
    let tierValue: Any? = parsed.keys.contains("tier_display_name") ? parsed["tier_display_name"] : parsed["user_tier"]
    return (nonEmptyString(emailValue), nonEmptyString(tierValue))
  }

  private static func tail(_ output: String, lines: Int) -> String {
    let all = splitLines(stripAnsi(output))
    let suffix = all.suffix(lines)
    return suffix.joined(separator: "\n")
  }

  private func claimCodexSession(_ session: HappyMacCodexLoginSession) -> Bool {
    oauthLock.lock()
    defer { oauthLock.unlock() }
    guard codexLoginSession === session else { return false }
    codexLoginSession = nil
    return true
  }

  private func claimAgySession(_ session: HappyMacAgyLoginSession) -> Bool {
    oauthLock.lock()
    defer { oauthLock.unlock() }
    guard agyLoginSession === session else { return false }
    agyLoginSession = nil
    return true
  }

  private func isCodexSessionActive(_ session: HappyMacCodexLoginSession) -> Bool {
    oauthLock.lock()
    defer { oauthLock.unlock() }
    return codexLoginSession === session && !session.isCancelled
  }

  private func isAgySessionActive(_ session: HappyMacAgyLoginSession) -> Bool {
    oauthLock.lock()
    defer { oauthLock.unlock() }
    return agyLoginSession === session && !session.isCancelled
  }

  func performCodexLoginPreflight(route: String) -> [String: Any] {
    do {
      _ = try Self.findCodexExecutable()
      let proxy = try Self.routeProxy(route: route)
      return ["ok": true, "proxyUrl": Self.optionalValue(proxy), "error": NSNull()]
    } catch {
      return ["ok": false, "proxyUrl": NSNull(), "error": Self.oauthErrorMessage(error)]
    }
  }

  func performCodexLoginStart(route: String) throws -> [String: Any] {
    oauthLock.lock()
    let alreadyRunning = codexLoginSession != nil
    oauthLock.unlock()
    if alreadyRunning {
      throw HappyMacOAuthError("a sign-in is already in progress")
    }

    let codex = try Self.findCodexExecutable()
    let direct = route.trimmingCharacters(in: .whitespacesAndNewlines) == "direct"
    let proxyUrl = try Self.routeProxy(route: route)
    let directory = try Self.makeLoginDirectory(name: "codex-login")

    var environment = ProcessInfo.processInfo.environment
    environment["CODEX_HOME"] = directory.path
    Self.applyProxyEnvironment(&environment, proxyUrl: proxyUrl, direct: direct)

    let process = Process()
    process.executableURL = codex
    process.arguments = ["login", "--device-auth"]
    process.environment = environment
    process.standardInput = FileHandle.nullDevice
    let stdoutPipe = Pipe()
    let stderrPipe = Pipe()
    process.standardOutput = stdoutPipe
    process.standardError = stderrPipe
    do {
      try process.run()
    } catch {
      try? FileManager.default.removeItem(at: directory)
      throw HappyMacOAuthError("could not start \(codex.path): \(error.localizedDescription)")
    }

    let output = HappyMacOAuthOutput()
    Self.attachReader(stdoutPipe, to: output)
    Self.attachReader(stderrPipe, to: output)
    let session = HappyMacCodexLoginSession(
      process: process,
      directory: directory,
      output: output,
      stdoutPipe: stdoutPipe,
      stderrPipe: stderrPipe
    )

    oauthLock.lock()
    if codexLoginSession != nil {
      oauthLock.unlock()
      session.markCancelled()
      session.terminate()
      session.waitUntilExit()
      session.cleanup()
      throw HappyMacOAuthError("a sign-in is already in progress")
    }
    codexLoginSession = session
    oauthLock.unlock()

    let deadline = Date().addingTimeInterval(Self.oauthWaitForURLSeconds)
    while true {
      if !isCodexSessionActive(session) {
        // Cancellation took the session and owns process termination and cleanup.
        throw HappyMacOAuthError("sign-in was cancelled")
      }
      if let parsed = Self.parseCodexLoginOutput(output.snapshot()) {
        if !isCodexSessionActive(session) {
          throw HappyMacOAuthError("sign-in was cancelled")
        }
        return ["url": parsed.0, "code": Self.optionalValue(parsed.1), "proxyUrl": Self.optionalValue(proxyUrl)]
      }
      if !process.isRunning {
        session.waitUntilExit()
        guard claimCodexSession(session) else {
          throw HappyMacOAuthError("sign-in was cancelled")
        }
        let status = Self.exitStatus(process)
        let tail = Self.tail(output.snapshot(), lines: 8)
        session.cleanup()
        throw HappyMacOAuthError("codex login exited (\(status)) before printing a sign-in URL:\n\(tail)")
      }
      if Date() >= deadline {
        guard claimCodexSession(session) else {
          throw HappyMacOAuthError("sign-in was cancelled")
        }
        let tail = Self.tail(output.snapshot(), lines: 8)
        session.terminate()
        session.waitUntilExit()
        session.cleanup()
        throw HappyMacOAuthError("codex login did not print a sign-in URL within \(Int(Self.oauthWaitForURLSeconds))s:\n\(tail)")
      }
      Thread.sleep(forTimeInterval: 0.12)
    }
  }

  func performCodexLoginFinish() throws -> [String: Any] {
    oauthLock.lock()
    let session = codexLoginSession
    oauthLock.unlock()
    guard let session else {
      throw HappyMacOAuthError("no sign-in is in progress")
    }

    session.waitUntilExit()

    guard claimCodexSession(session) else {
      throw HappyMacOAuthError("sign-in was cancelled")
    }

    let process = session.process
    let succeeded = process.terminationReason == .exit && process.terminationStatus == 0
    var result: [String: Any]?
    var failure: HappyMacOAuthError?
    if succeeded {
      let path = session.directory.appendingPathComponent("auth.json")
      do {
        let authJson = try String(contentsOf: path, encoding: .utf8)
        if Self.isUsableCodexAuth(authJson) {
          result = ["authJson": authJson, "savedAt": Self.nowMs()]
        } else {
          failure = HappyMacOAuthError("codex login succeeded but auth.json is not a usable credential")
        }
      } catch {
        failure = HappyMacOAuthError("codex login succeeded but auth.json could not be read: \(error.localizedDescription)")
      }
    } else {
      let tail = Self.tail(session.output.snapshot(), lines: 8)
      failure = HappyMacOAuthError("codex login exited (\(Self.exitStatus(process))):\n\(tail)")
    }
    session.cleanup()
    if let failure {
      throw failure
    }
    return result ?? [:]
  }

  func performCodexLoginCancel() {
    oauthLock.lock()
    let session = codexLoginSession
    codexLoginSession = nil
    session?.markCancelled()
    oauthLock.unlock()
    guard let session else { return }
    session.terminate()
    session.waitUntilExit()
    session.cleanup()
  }

  func performCodexLoginOpenWindow(url: String, proxyUrl: String, code: String) throws {
    _ = code
    performCodexLoginCloseWindow()
    guard let target = URL(string: url), let scheme = target.scheme?.lowercased() else {
      throw HappyMacOAuthError("invalid sign-in URL")
    }
    if scheme != "https" {
      throw HappyMacOAuthError("the sign-in URL must use https")
    }
    let trimmedProxy = proxyUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    let effectiveProxy = trimmedProxy.isEmpty ? nil : trimmedProxy

    if let chrome = Self.findChromeOptional() {
      let profile = FileManager.default.temporaryDirectory
        .appendingPathComponent("happy-codex-login-\(ProcessInfo.processInfo.processIdentifier)-\(Self.nowMs())")
      do {
        try FileManager.default.createDirectory(at: profile, withIntermediateDirectories: true)
      } catch {
        throw HappyMacOAuthError("could not create browser profile: \(error.localizedDescription)")
      }
      let process = Process()
      process.executableURL = chrome
      var arguments = [
        "--user-data-dir=\(profile.path)",
        "--no-first-run",
        "--no-default-browser-check",
        "--new-window",
      ]
      if let effectiveProxy {
        arguments.append("--proxy-server=\(effectiveProxy)")
      }
      arguments.append(target.absoluteString)
      process.arguments = arguments
      process.standardInput = FileHandle.nullDevice
      process.standardOutput = FileHandle.nullDevice
      process.standardError = FileHandle.nullDevice
      do {
        try process.run()
      } catch {
        try? FileManager.default.removeItem(at: profile)
        throw HappyMacOAuthError("could not open browser: \(error.localizedDescription)")
      }
      let browser = HappyMacBrowserSession(process: process, directory: profile)
      oauthLock.lock()
      codexBrowserSession = browser
      oauthLock.unlock()
      return
    }

    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = [target.absoluteString]
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    do {
      try process.run()
    } catch {
      throw HappyMacOAuthError("could not open browser: \(error.localizedDescription)")
    }
    DispatchQueue.global(qos: .utility).async {
      process.waitUntilExit()
    }
  }

  func performCodexLoginCloseWindow() {
    oauthLock.lock()
    let browser = codexBrowserSession
    codexBrowserSession = nil
    oauthLock.unlock()
    guard let browser else { return }
    DispatchQueue.global(qos: .utility).async {
      if browser.process.isRunning {
        browser.process.terminate()
      }
      let deadline = Date().addingTimeInterval(1.0)
      while browser.process.isRunning && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.05)
      }
      if browser.process.isRunning {
        kill(browser.process.processIdentifier, SIGKILL)
      }
      browser.process.waitUntilExit()
      try? FileManager.default.removeItem(at: browser.directory)
    }
  }

  private func claimGrokSession(_ session: HappyMacGrokLoginSession) -> Bool {
    oauthLock.lock()
    defer { oauthLock.unlock() }
    guard grokLoginSession === session else { return false }
    grokLoginSession = nil
    return true
  }

  private func isGrokSessionActive(_ session: HappyMacGrokLoginSession) -> Bool {
    oauthLock.lock()
    defer { oauthLock.unlock() }
    return grokLoginSession === session && !session.isCancelled
  }

  func performGrokLoginPreflight(route: String) -> [String: Any] {
    do {
      _ = try Self.findGrokExecutable()
      let proxy = try Self.routeProxy(route: route)
      if proxy != nil && Self.findChromeOptional() == nil {
        throw HappyMacOAuthError("Google Chrome not found. Install Chrome or set HAPPY_CHROME_BIN to route the sign-in window through the selected route.")
      }
      return ["ok": true, "proxyUrl": Self.optionalValue(proxy), "error": NSNull()]
    } catch {
      return ["ok": false, "proxyUrl": NSNull(), "error": Self.oauthErrorMessage(error)]
    }
  }

  func performGrokLoginStart(route: String) throws -> [String: Any] {
    oauthLock.lock()
    let alreadyRunning = grokLoginSession != nil
    oauthLock.unlock()
    if alreadyRunning {
      throw HappyMacOAuthError("a sign-in is already in progress")
    }

    let grok = try Self.findGrokExecutable()
    let direct = route.trimmingCharacters(in: .whitespacesAndNewlines) == "direct"
    let proxyUrl = try Self.routeProxy(route: route)
    let directory = try Self.makeLoginDirectory(name: "grok-login")

    var environment = ProcessInfo.processInfo.environment
    environment["GROK_HOME"] = directory.path
    environment["GROK_DISABLE_AUTOUPDATER"] = "1"
    Self.applyProxyEnvironment(&environment, proxyUrl: proxyUrl, direct: direct)

    let process = Process()
    process.executableURL = grok
    process.arguments = ["login", "--device-auth"]
    process.environment = environment
    process.standardInput = FileHandle.nullDevice
    let stdoutPipe = Pipe()
    let stderrPipe = Pipe()
    process.standardOutput = stdoutPipe
    process.standardError = stderrPipe
    do {
      try process.run()
    } catch {
      try? FileManager.default.removeItem(at: directory)
      throw HappyMacOAuthError("could not start \(grok.path): \(error.localizedDescription)")
    }

    let output = HappyMacOAuthOutput()
    Self.attachReader(stdoutPipe, to: output)
    Self.attachReader(stderrPipe, to: output)
    let session = HappyMacGrokLoginSession(
      process: process,
      directory: directory,
      output: output,
      stdoutPipe: stdoutPipe,
      stderrPipe: stderrPipe
    )

    oauthLock.lock()
    if grokLoginSession != nil {
      oauthLock.unlock()
      session.markCancelled()
      session.terminate()
      session.waitUntilExit()
      session.cleanup()
      throw HappyMacOAuthError("a sign-in is already in progress")
    }
    grokLoginSession = session
    oauthLock.unlock()

    let deadline = Date().addingTimeInterval(Self.oauthWaitForURLSeconds)
    while true {
      if !isGrokSessionActive(session) {
        throw HappyMacOAuthError("sign-in was cancelled")
      }
      if let parsed = Self.parseGrokLoginOutput(output.snapshot()) {
        if !isGrokSessionActive(session) {
          throw HappyMacOAuthError("sign-in was cancelled")
        }
        return [
          "url": Self.withGrokUserCode(parsed.0, code: parsed.1),
          "code": Self.optionalValue(parsed.1),
          "proxyUrl": Self.optionalValue(proxyUrl),
        ]
      }
      if !process.isRunning {
        session.waitUntilExit()
        guard claimGrokSession(session) else {
          throw HappyMacOAuthError("sign-in was cancelled")
        }
        let status = Self.exitStatus(process)
        let tail = Self.tail(output.snapshot(), lines: 8)
        session.cleanup()
        throw HappyMacOAuthError("grok login exited (\(status)) before printing a sign-in URL:\n\(tail)")
      }
      if Date() >= deadline {
        guard claimGrokSession(session) else {
          throw HappyMacOAuthError("sign-in was cancelled")
        }
        let tail = Self.tail(output.snapshot(), lines: 8)
        session.terminate()
        session.waitUntilExit()
        session.cleanup()
        throw HappyMacOAuthError("grok login did not print a sign-in URL within \(Int(Self.oauthWaitForURLSeconds))s:\n\(tail)")
      }
      Thread.sleep(forTimeInterval: 0.12)
    }
  }

  func performGrokLoginFinish() throws -> [String: Any] {
    oauthLock.lock()
    let session = grokLoginSession
    oauthLock.unlock()
    guard let session else {
      throw HappyMacOAuthError("no sign-in is in progress")
    }

    session.waitUntilExit()
    guard claimGrokSession(session) else {
      throw HappyMacOAuthError("sign-in was cancelled")
    }

    let process = session.process
    let succeeded = process.terminationReason == .exit && process.terminationStatus == 0
    var result: [String: Any]?
    var failure: HappyMacOAuthError?
    if succeeded {
      let path = session.directory.appendingPathComponent("auth.json")
      do {
        let authJson = try String(contentsOf: path, encoding: .utf8)
        if Self.isUsableGrokAuth(authJson) {
          result = ["authJson": authJson, "savedAt": Self.nowMs()]
        } else {
          failure = HappyMacOAuthError("grok login succeeded but auth.json does not contain a usable xAI OAuth session")
        }
      } catch {
        failure = HappyMacOAuthError("grok login succeeded but auth.json could not be read: \(error.localizedDescription)")
      }
    } else {
      let tail = Self.tail(session.output.snapshot(), lines: 8)
      failure = HappyMacOAuthError("grok login exited (\(Self.exitStatus(process))):\n\(tail)")
    }
    session.cleanup()
    if let failure {
      throw failure
    }
    return result ?? [:]
  }

  func performGrokLoginCancel() {
    oauthLock.lock()
    let session = grokLoginSession
    grokLoginSession = nil
    session?.markCancelled()
    oauthLock.unlock()
    guard let session else { return }
    session.terminate()
    session.waitUntilExit()
    session.cleanup()
  }

  func performGrokLoginOpenWindow(url: String, proxyUrl: String, code: String) throws {
    performGrokLoginCloseWindow()
    let effectiveURL = Self.withGrokUserCode(url, code: code)
    guard let target = URL(string: effectiveURL), let scheme = target.scheme?.lowercased() else {
      throw HappyMacOAuthError("invalid sign-in URL")
    }
    if scheme != "https" {
      throw HappyMacOAuthError("the sign-in URL must use https")
    }
    let trimmedProxy = proxyUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    let effectiveProxy = trimmedProxy.isEmpty ? nil : trimmedProxy

    if let chrome = Self.findChromeOptional() {
      let profile = FileManager.default.temporaryDirectory
        .appendingPathComponent("happy-grok-login-\(ProcessInfo.processInfo.processIdentifier)-\(Self.nowMs())")
      do {
        try FileManager.default.createDirectory(at: profile, withIntermediateDirectories: true)
      } catch {
        throw HappyMacOAuthError("could not create browser profile: \(error.localizedDescription)")
      }
      let process = Process()
      process.executableURL = chrome
      var arguments = [
        "--user-data-dir=\(profile.path)",
        "--no-first-run",
        "--no-default-browser-check",
        "--new-window",
      ]
      if let effectiveProxy {
        arguments.append("--proxy-server=\(effectiveProxy)")
      }
      arguments.append(target.absoluteString)
      process.arguments = arguments
      process.standardInput = FileHandle.nullDevice
      process.standardOutput = FileHandle.nullDevice
      process.standardError = FileHandle.nullDevice
      do {
        try process.run()
      } catch {
        try? FileManager.default.removeItem(at: profile)
        throw HappyMacOAuthError("could not open browser: \(error.localizedDescription)")
      }
      let browser = HappyMacBrowserSession(process: process, directory: profile)
      oauthLock.lock()
      grokBrowserSession = browser
      oauthLock.unlock()
      return
    }

    if effectiveProxy != nil {
      throw HappyMacOAuthError("Google Chrome not found; cannot route the sign-in window through the selected route.")
    }
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = [target.absoluteString]
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    do {
      try process.run()
    } catch {
      throw HappyMacOAuthError("could not open browser: \(error.localizedDescription)")
    }
    DispatchQueue.global(qos: .utility).async {
      process.waitUntilExit()
    }
  }

  func performGrokLoginCloseWindow() {
    oauthLock.lock()
    let browser = grokBrowserSession
    grokBrowserSession = nil
    oauthLock.unlock()
    guard let browser else { return }
    DispatchQueue.global(qos: .utility).async {
      if browser.process.isRunning {
        browser.process.terminate()
      }
      let deadline = Date().addingTimeInterval(1.0)
      while browser.process.isRunning && Date() < deadline {
        Thread.sleep(forTimeInterval: 0.05)
      }
      if browser.process.isRunning {
        kill(browser.process.processIdentifier, SIGKILL)
      }
      browser.process.waitUntilExit()
      try? FileManager.default.removeItem(at: browser.directory)
    }
  }

  func performAgyLoginPreflight(route: String) -> [String: Any] {
    do {
      _ = try Self.findAgyExecutable()
      _ = try Self.findChromeExecutable()
      let proxy = try Self.routeProxy(route: route)
      return ["ok": true, "proxyUrl": Self.optionalValue(proxy), "error": NSNull()]
    } catch {
      return ["ok": false, "proxyUrl": NSNull(), "error": Self.oauthErrorMessage(error)]
    }
  }

  func performAgyLoginStart(route: String) throws -> [String: Any] {
    oauthLock.lock()
    let alreadyRunning = agyLoginSession != nil
    oauthLock.unlock()
    if alreadyRunning {
      throw HappyMacOAuthError("a sign-in is already in progress")
    }

    let agy = try Self.findAgyExecutable()
    _ = try Self.findChromeExecutable()
    let direct = route.trimmingCharacters(in: .whitespacesAndNewlines) == "direct"
    let proxyUrl = try Self.routeProxy(route: route)
    let directory = try Self.makeLoginDirectory(name: "agy-login")

    var environment = ProcessInfo.processInfo.environment
    environment["HOME"] = directory.path
    environment["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "1"
    environment.removeValue(forKey: "GEMINI_API_KEY")
    environment.removeValue(forKey: "AGY_ADC_AUTH")
    Self.applyProxyEnvironment(&environment, proxyUrl: proxyUrl, direct: direct)

    let process = Process()
    process.executableURL = agy
    process.arguments = ["login", "--no-browser"]
    process.environment = environment
    let stdinPipe = Pipe()
    let stdoutPipe = Pipe()
    let stderrPipe = Pipe()
    process.standardInput = stdinPipe
    process.standardOutput = stdoutPipe
    process.standardError = stderrPipe
    do {
      try process.run()
    } catch {
      try? FileManager.default.removeItem(at: directory)
      throw HappyMacOAuthError("could not start \(agy.path): \(error.localizedDescription)")
    }

    let output = HappyMacOAuthOutput()
    Self.attachReader(stdoutPipe, to: output)
    Self.attachReader(stderrPipe, to: output)
    let session = HappyMacAgyLoginSession(
      process: process,
      directory: directory,
      output: output,
      stdoutPipe: stdoutPipe,
      stderrPipe: stderrPipe,
      stdinPipe: stdinPipe
    )

    oauthLock.lock()
    if agyLoginSession != nil {
      oauthLock.unlock()
      session.markCancelled()
      session.terminate()
      session.waitUntilExit()
      session.cleanup()
      throw HappyMacOAuthError("a sign-in is already in progress")
    }
    agyLoginSession = session
    oauthLock.unlock()

    let deadline = Date().addingTimeInterval(Self.oauthWaitForURLSeconds)
    while true {
      if !isAgySessionActive(session) {
        // Cancellation took the session and owns process termination and cleanup.
        throw HappyMacOAuthError("sign-in was cancelled")
      }
      if let url = Self.parseAgyLoginOutput(output.snapshot()) {
        if !isAgySessionActive(session) {
          throw HappyMacOAuthError("sign-in was cancelled")
        }
        return ["url": url, "proxyUrl": Self.optionalValue(proxyUrl)]
      }
      if !process.isRunning {
        session.waitUntilExit()
        guard claimAgySession(session) else {
          throw HappyMacOAuthError("sign-in was cancelled")
        }
        let status = Self.exitStatus(process)
        let tail = Self.tail(output.snapshot(), lines: 8)
        session.cleanup()
        throw HappyMacOAuthError("agy login exited (\(status)) before printing a sign-in URL:\n\(tail)")
      }
      if Date() >= deadline {
        guard claimAgySession(session) else {
          throw HappyMacOAuthError("sign-in was cancelled")
        }
        let tail = Self.tail(output.snapshot(), lines: 8)
        session.terminate()
        session.waitUntilExit()
        session.cleanup()
        throw HappyMacOAuthError("agy login did not print a sign-in URL within \(Int(Self.oauthWaitForURLSeconds))s:\n\(tail)")
      }
      Thread.sleep(forTimeInterval: 0.12)
    }
  }

  func performAgyLoginFinish() throws -> [String: Any] {
    oauthLock.lock()
    let session = agyLoginSession
    oauthLock.unlock()
    guard let session else {
      throw HappyMacOAuthError("no sign-in is in progress")
    }

    session.waitUntilExit()

    guard claimAgySession(session) else {
      throw HappyMacOAuthError("sign-in was cancelled")
    }

    let process = session.process
    let succeeded = process.terminationReason == .exit && process.terminationStatus == 0
    var result: [String: Any]?
    var failure: HappyMacOAuthError?
    if succeeded {
      let path = session.directory
        .appendingPathComponent(".gemini")
        .appendingPathComponent("antigravity-cli")
        .appendingPathComponent("antigravity-oauth-token-unified")
      do {
        let tokenJson = try String(contentsOf: path, encoding: .utf8)
        if Self.isUsableAgyToken(tokenJson) {
          let metadata = Self.agyTokenMetadata(tokenJson)
          result = [
            "tokenJson": tokenJson,
            "savedAt": Self.nowMs(),
            "email": Self.optionalValue(metadata.0),
            "tier": Self.optionalValue(metadata.1),
          ]
        } else {
          failure = HappyMacOAuthError("agy login succeeded but the token file is not a usable credential")
        }
      } catch {
        failure = HappyMacOAuthError("agy login succeeded but the token file could not be read: \(error.localizedDescription)")
      }
    } else {
      let tail = Self.tail(session.output.snapshot(), lines: 8)
      failure = HappyMacOAuthError("agy login exited (\(Self.exitStatus(process))):\n\(tail)")
    }
    session.cleanup()
    if let failure {
      throw failure
    }
    return result ?? [:]
  }

  func performAgyLoginSubmitCode(code: String) throws {
    let normalized = try Self.normalizeAgyCodeInput(code)
    oauthLock.lock()
    guard let session = agyLoginSession else {
      oauthLock.unlock()
      throw HappyMacOAuthError("no sign-in is in progress")
    }
    do {
      try session.submit(code: normalized)
      oauthLock.unlock()
    } catch {
      oauthLock.unlock()
      throw HappyMacOAuthError("no sign-in is in progress")
    }
  }

  func performAgyLoginCancel() {
    oauthLock.lock()
    let session = agyLoginSession
    agyLoginSession = nil
    session?.markCancelled()
    oauthLock.unlock()
    guard let session else { return }
    session.terminate()
    session.waitUntilExit()
    session.cleanup()
  }

  func performAgyLoginOpenWindow(url: String, proxyUrl: String) throws {
    guard let target = URL(string: url), let scheme = target.scheme?.lowercased() else {
      throw HappyMacOAuthError("invalid sign-in URL")
    }
    if scheme != "https" {
      throw HappyMacOAuthError("the sign-in URL must use https")
    }
    let chrome = try Self.findChromeExecutable()
    let trimmedProxy = proxyUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    let effectiveProxy = trimmedProxy.isEmpty ? nil : trimmedProxy
    let profileKey: String
    if let effectiveProxy {
      var key = ""
      for scalar in effectiveProxy.unicodeScalars {
        let value = scalar.value
        if (value >= 0x30 && value <= 0x39)
          || (value >= 0x41 && value <= 0x5A)
          || (value >= 0x61 && value <= 0x7A) {
          key.append(Character(String(scalar)))
        } else {
          key.append("_")
        }
      }
      profileKey = key
    } else {
      profileKey = "direct"
    }
    let profile = Self.happyHome()
      .appendingPathComponent("chrome-login")
      .appendingPathComponent(profileKey)
    do {
      try FileManager.default.createDirectory(at: profile, withIntermediateDirectories: true)
    } catch {
      throw HappyMacOAuthError("could not create \(profile.path): \(error.localizedDescription)")
    }
    try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: profile.path)

    let process = Process()
    process.executableURL = chrome
    var arguments = [
      "--user-data-dir=\(profile.path)",
      "--no-first-run",
      "--no-default-browser-check",
      "--new-window",
    ]
    if let effectiveProxy {
      arguments.append("--proxy-server=\(effectiveProxy)")
    }
    arguments.append(target.absoluteString)
    process.arguments = arguments
    process.standardInput = FileHandle.nullDevice
    process.standardOutput = FileHandle.nullDevice
    process.standardError = FileHandle.nullDevice
    do {
      try process.run()
    } catch {
      throw HappyMacOAuthError("could not open Google Chrome: \(error.localizedDescription)")
    }
    DispatchQueue.global(qos: .utility).async {
      process.waitUntilExit()
    }
  }
}
