import AppKit
import AVFoundation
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
