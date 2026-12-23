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

  private static let secureStoreService = "app.happymac.auth"
  private static let legacySecureStoreServices = ["app:no-auth", "app:auth", "app"]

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

  private static func secureStoreGet(key: String) throws -> String? {
    let query = secureStoreQuery(service: secureStoreService, key: key)
    if let data = try readSecureStoreData(query) {
      return String(data: data, encoding: .utf8)
    }
    if UserDefaults.standard.bool(forKey: secureStoreDeletedKey(key)) {
      return nil
    }

    // Migrate entries created by expo-secure-store before the macOS target used
    // an app-agnostic keychain ACL. The first read may still require the user to
    // approve keychain access, after which the copy below no longer prompts.
    for service in legacySecureStoreServices {
      let legacyQuery = legacySecureStoreQuery(service: service, key: key)
      if let data = try readSecureStoreData(legacyQuery) {
        try secureStoreWriteData(data, key: key)
        deleteLegacySecureStoreItems(key: key)
        return String(data: data, encoding: .utf8)
      }
    }
    return nil
  }

  private static func secureStoreSet(value: String, key: String) throws {
    guard let data = value.data(using: .utf8) else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(errSecParam), userInfo: nil)
    }
    try secureStoreWriteData(data, key: key)
  }

  private static func secureStoreWriteData(_ data: Data, key: String) throws {
    let query = secureStoreQuery(service: secureStoreService, key: key)
    let updateStatus = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
    if updateStatus == errSecSuccess {
      UserDefaults.standard.removeObject(forKey: secureStoreDeletedKey(key))
      return
    }
    guard updateStatus == errSecItemNotFound else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(updateStatus), userInfo: nil)
    }

    var access: SecAccess?
    let accessStatus = SecAccessCreate(secureStoreService as CFString, nil, &access)
    guard accessStatus == errSecSuccess, let access else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(accessStatus), userInfo: nil)
    }

    var add = query
    add[kSecValueData as String] = data
    add[kSecAttrAccess as String] = access
    let addStatus = SecItemAdd(add as CFDictionary, nil)
    guard addStatus == errSecSuccess || addStatus == errSecDuplicateItem else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(addStatus), userInfo: nil)
    }
    UserDefaults.standard.removeObject(forKey: secureStoreDeletedKey(key))
  }

  private static func deleteLegacySecureStoreItems(key: String) {
    for service in legacySecureStoreServices {
      SecItemDelete(legacySecureStoreQuery(service: service, key: key) as CFDictionary)
    }
  }

  private static func secureStoreDelete(key: String) throws {
    // A logout must not resurrect the legacy item on the next read.
    UserDefaults.standard.set(true, forKey: secureStoreDeletedKey(key))
    let query = secureStoreQuery(service: secureStoreService, key: key)
    let status = SecItemDelete(query as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw NSError(domain: NSOSStatusErrorDomain, code: Int(status), userInfo: nil)
    }
    deleteLegacySecureStoreItems(key: key)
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
