import ExpoModulesCore
import Foundation
import Network
import React

/// Tracks the path exposed by NWPathMonitor so diagnostics can distinguish
/// "no network" from "expensive / constrained" without reaching into JS.
private final class HappyIosPathMonitor {
  static let shared = HappyIosPathMonitor()

  private let monitor = NWPathMonitor()
  private let queue = DispatchQueue(label: "engineering.happy.ios-network.path", qos: .utility)
  private let lock = NSLock()
  private var satisfied = true
  private var interface = "other"
  private var expensive = false
  private var constrained = false
  private var route: String?
  private var moves = 0
  private var lastSignature: String?
  private var observers: [UUID: ([String: Any]) -> Void] = [:]

  private init() {
    monitor.pathUpdateHandler = { [weak self] path in
      self?.update(path)
    }
    monitor.start(queue: queue)
  }

  /// Watch for path changes. The callback runs on the main queue because it forwards to JS.
  func addObserver(_ observer: @escaping ([String: Any]) -> Void) -> UUID {
    let token = UUID()
    lock.lock()
    observers[token] = observer
    lock.unlock()
    return token
  }

  func removeObserver(_ token: UUID) {
    lock.lock()
    observers.removeValue(forKey: token)
    lock.unlock()
  }

  private func update(_ path: NWPath) {
    let interface: String
    if path.status != .satisfied {
      interface = "none"
    } else if path.usesInterfaceType(.wifi) {
      interface = "wifi"
    } else if path.usesInterfaceType(.cellular) {
      interface = "cellular"
    } else if path.usesInterfaceType(.wiredEthernet) {
      interface = "wired"
    } else if path.usesInterfaceType(.loopback) {
      interface = "loopback"
    } else {
      interface = "other"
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
    self.interface = interface
    expensive = path.isExpensive
    constrained = path.isConstrained
    let snapshot = snapshotLocked()
    let signature = "\(satisfied)|\(interface)|\(route ?? "")|\(expensive)|\(constrained)|\(moves)"
    let changed = lastSignature != nil && lastSignature != signature
    lastSignature = signature
    let callbacks = changed ? Array(observers.values) : []
    lock.unlock()

    // NWPathMonitor fires an initial snapshot and then on every path change. Only a real change is
    // forwarded: the receiver treats each one as a TCP-invalidating move, and replaying the same
    // state would reset every live socket for nothing.
    if !callbacks.isEmpty {
      DispatchQueue.main.async {
        for callback in callbacks {
          callback(snapshot)
        }
      }
    }
  }

  private func snapshotLocked() -> [String: Any] {
    return [
      "satisfied": satisfied,
      "interface": interface,
      "expensive": expensive,
      "constrained": constrained,
      "moves": moves,
      "route": route ?? "",
    ]
  }

  func snapshot() -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }
    return snapshotLocked()
  }
}

private final class HappyIosWebSocketEntry {
  let id: String
  let session: URLSession
  let task: URLSessionWebSocketTask
  let delegate: HappyIosWebSocketDelegate
  var finished = false

  init(id: String, session: URLSession, task: URLSessionWebSocketTask, delegate: HappyIosWebSocketDelegate) {
    self.id = id
    self.session = session
    self.task = task
    self.delegate = delegate
  }
}

private final class HappyIosWebSocketDelegate: NSObject, URLSessionWebSocketDelegate {
  weak var owner: HappyIosNetworkModule?
  let id: String

  init(id: String, owner: HappyIosNetworkModule) {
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

public final class HappyIosNetworkModule: Module {
  private let lock = NSLock()
  private var sockets: [String: HappyIosWebSocketEntry] = [:]
  private var configured = false
  private var appliedEnabled = false
  private let pathMonitor = HappyIosPathMonitor.shared
  private var pathObserver: UUID?

  deinit {
    if let token = pathObserver {
      pathMonitor.removeObserver(token)
    }
  }

  public func definition() -> ModuleDefinition {
    Name("HappyIosNetwork")
    Events("onWebSocketEvent", "onPathChange")

    // Called synchronously from the JS bootstrap before the sync engine starts.
    // The RN HTTP handler reads its session configuration lazily, so this must
    // run before the first fetch / XHR. Changing it later requires restart.
    Function("configure") { (enabled: Bool) -> [String: Any] in
      self.observePathIfNeeded()
      return self.configure(enabled: enabled)
    }

    Function("getState") { () -> [String: Any] in
      self.stateSnapshot()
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

  // MARK: - Global NSURLSession policy

  private func observePathIfNeeded() {
    lock.lock()
    let alreadyObserving = pathObserver != nil
    lock.unlock()
    if alreadyObserving {
      return
    }
    let token = pathMonitor.addObserver { [weak self] snapshot in
      self?.sendEvent("onPathChange", snapshot)
    }
    lock.lock()
    if pathObserver == nil {
      pathObserver = token
      lock.unlock()
    } else {
      lock.unlock()
      pathMonitor.removeObserver(token)
    }
  }

  private func configure(enabled: Bool) -> [String: Any] {
    lock.lock()
    defer { lock.unlock() }

    if configured && appliedEnabled != enabled {
      return [
        "enabled": enabled,
        "applied": appliedEnabled,
        "requiresRestart": true,
      ]
    }

    configured = true
    appliedEnabled = enabled

    if enabled {
      RCTSetCustomNSURLSessionConfigurationProvider {
        HappyIosNetworkModule.makeURLSessionConfiguration(
          timeoutIntervalForRequest: 60,
          timeoutIntervalForResource: 300,
          maximumConnectionsPerHost: 6
        )
      }
    }

    return [
      "enabled": enabled,
      "applied": appliedEnabled,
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

  private func stateSnapshot() -> [String: Any] {
    lock.lock()
    let configured = self.configured
    let appliedEnabled = self.appliedEnabled
    let socketCount = sockets.count
    lock.unlock()
    return [
      "configured": configured,
      "enabled": appliedEnabled,
      "sockets": socketCount,
      "path": pathMonitor.snapshot(),
    ]
  }

  // MARK: - URLSessionWebSocketTask bridge

  private func activeEntry(_ id: String) -> HappyIosWebSocketEntry? {
    lock.lock()
    defer { lock.unlock() }
    guard let entry = sockets[id], !entry.finished else { return nil }
    return entry
  }

  private func openWebSocket(id: String, url: String, headers: [String: String], protocols: [String]) -> Bool {
    guard let parsed = URL(string: url), let scheme = parsed.scheme?.lowercased(), scheme == "ws" || scheme == "wss" else {
      emitError(id: id, message: "Invalid WebSocket URL")
      return false
    }

    lock.lock()
    if sockets[id] != nil {
      lock.unlock()
      emitError(id: id, message: "WebSocket id already exists")
      return false
    }
    lock.unlock()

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
    let delegate = HappyIosWebSocketDelegate(id: id, owner: self)
    let session = URLSession(configuration: configuration, delegate: delegate, delegateQueue: nil)
    let task = session.webSocketTask(with: request)
    task.maximumMessageSize = 8 * 1024 * 1024
    let entry = HappyIosWebSocketEntry(id: id, session: session, task: task, delegate: delegate)

    lock.lock()
    if sockets[id] != nil {
      lock.unlock()
      session.invalidateAndCancel()
      emitError(id: id, message: "WebSocket id already exists")
      return false
    }
    sockets[id] = entry
    lock.unlock()

    task.resume()
    receiveWebSocket(id: id, task: task)
    return true
  }

  private func receiveWebSocket(id: String, task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      guard let self else { return }
      switch result {
      case .success(let message):
        guard self.activeEntry(id) != nil else { return }
        switch message {
        case .string(let text):
          self.emit(["id": id, "type": "message", "text": text])
        case .data(let data):
          self.emit(["id": id, "type": "message", "binary": data.base64EncodedString()])
        @unknown default:
          break
        }
        self.receiveWebSocket(id: id, task: task)
      case .failure(let error):
        // Usually the delegate also reports the terminal close; finishWebSocket is idempotent.
        // If the delegate never fires (e.g. after an OS suspension), without this the native entry
        // stays alive and JS waits for a close that will never come.
        self.webSocketCompleted(id: id, error: error)
      }
    }
  }

  private func sendWebSocketText(id: String, text: String) -> Bool {
    guard let entry = activeEntry(id) else { return false }
    entry.task.send(.string(text)) { [weak self] error in
      if let error {
        self?.emitError(id: id, message: error.localizedDescription)
        self?.webSocketCompleted(id: id, error: error)
      }
    }
    return true
  }

  private func sendWebSocketBinary(id: String, base64: String) -> Bool {
    guard let entry = activeEntry(id) else { return false }
    guard let data = Data(base64Encoded: base64) else {
      emitError(id: id, message: "Invalid binary payload")
      return false
    }
    entry.task.send(.data(data)) { [weak self] error in
      if let error {
        self?.emitError(id: id, message: error.localizedDescription)
        self?.webSocketCompleted(id: id, error: error)
      }
    }
    return true
  }

  private func pingWebSocket(id: String) -> Bool {
    guard let entry = activeEntry(id) else { return false }
    entry.task.sendPing { [weak self] error in
      if let error {
        self?.emitError(id: id, message: error.localizedDescription)
        self?.webSocketCompleted(id: id, error: error)
      }
    }
    return true
  }

  @discardableResult
  private func closeWebSocket(id: String, code: Int, reason: String) -> Bool {
    lock.lock()
    guard let entry = sockets[id], !entry.finished else {
      lock.unlock()
      return false
    }
    entry.finished = true
    sockets.removeValue(forKey: id)
    lock.unlock()

    let closeCode = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure
    entry.task.cancel(with: closeCode, reason: reason.data(using: .utf8))
    entry.session.invalidateAndCancel()
    emit([
      "id": id,
      "type": "close",
      "code": code,
      "reason": reason,
      "wasClean": code == 1000,
    ])
    return true
  }

  fileprivate func webSocketOpened(id: String, protocolName: String?) {
    guard activeEntry(id) != nil else { return }
    emit(["id": id, "type": "open", "protocol": protocolName ?? ""])
  }

  fileprivate func webSocketClosed(id: String, code: Int, reason: String) {
    finishWebSocket(id: id) { [weak self] entry in
      entry.session.invalidateAndCancel()
      self?.emit([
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
        self?.emit([
          "id": id,
          "type": "error",
          "message": error.localizedDescription,
        ])
      }
      self?.emit([
        "id": id,
        "type": "close",
        "code": error == nil ? 1000 : 1006,
        "reason": error?.localizedDescription ?? "",
        "wasClean": error == nil,
      ])
    }
  }

  private func finishWebSocket(id: String, body: (HappyIosWebSocketEntry) -> Void) {
    lock.lock()
    guard let entry = sockets.removeValue(forKey: id), !entry.finished else {
      lock.unlock()
      return
    }
    entry.finished = true
    lock.unlock()
    body(entry)
  }

  private func emitError(id: String, message: String) {
    emit(["id": id, "type": "error", "message": message])
  }

  private func emit(_ payload: [String: Any]) {
    sendEvent("onWebSocketEvent", payload)
  }
}
