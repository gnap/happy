import AppKit
import ExpoModulesCore
import SDWebImage

/**
 AppKit-backed image view used as the macOS replacement for expo-image.

 Remote HTTP(S) images use SDWebImage's shared memory+disk cache and animated
 image support. Data, file and bundled-asset URLs are decoded locally. The view
 clips a full-resolution image view to emulate cover/contain/fill/none, and
 applies a simple alpha tint for monochrome icons.
 */
public final class HappyMacOSImageView: ExpoView {
  private let imageView = SDAnimatedImageView(frame: .zero)
  private var loadOperation: SDWebImageCombinedOperation?
  private var loadGeneration = 0
  private var currentSource: String?
  private var sourceImage: NSImage?
  private var contentFit: String = "cover"
  private var tintColor: NSColor?
  private var transitionMs: Double = 0

  let onLoadStart = EventDispatcher()
  let onLoad = EventDispatcher()
  let onError = EventDispatcher()

  /// Keep the SDWebImage disk cache inside the variant's cache directory (like Tauri's
  /// bundle-identifier separation), instead of the shared com.hackemist.SDImageCache root.
  private static let imageCacheConfiguration: Void = {
    guard let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
      return
    }
    let bundleId = Bundle.main.bundleIdentifier ?? "com.slopus.happy.mac"
    SDImageCache.defaultDiskCacheDirectory = caches.appendingPathComponent(bundleId, isDirectory: true).path
  }()

  public required init(appContext: AppContext? = nil) {
    _ = Self.imageCacheConfiguration
    super.init(appContext: appContext)
    wantsLayer = true
    layer?.masksToBounds = true
    imageView.imageScaling = .scaleProportionallyUpOrDown
    imageView.imageAlignment = .alignCenter
    imageView.isEditable = false
    imageView.animates = true
    imageView.autoPlayAnimatedImage = true
    addSubview(imageView)
  }

  override public func layout() {
    super.layout()
    updateImageFrame()
  }

  override public func setFrameSize(_ newSize: NSSize) {
    super.setFrameSize(newSize)
    updateImageFrame()
  }

  func setSource(_ source: String?) {
    let normalized = source?.trimmingCharacters(in: .whitespacesAndNewlines)
    if normalized == currentSource {
      return
    }
    currentSource = normalized
    loadSource(normalized)
  }

  func setContentFit(_ fit: String) {
    contentFit = fit
    updateImageFrame()
  }

  func setTintColor(_ color: NSColor?) {
    tintColor = color
    applyDisplayImage()
  }

  func setTransition(_ transition: Double?) {
    transitionMs = max(0, transition ?? 0)
  }

  private func loadSource(_ source: String?) {
    cancelLoad()
    loadGeneration += 1
    let generation = loadGeneration
    sourceImage = nil
    imageView.image = nil
    imageView.alphaValue = 1

    guard let source, !source.isEmpty else {
      return
    }
    onLoadStart(["url": source])

    guard let url = URL(string: source), let scheme = url.scheme?.lowercased() else {
      loadLocalPath(source, generation: generation)
      return
    }

    switch scheme {
    case "data":
      loadDataURI(source, generation: generation)
    case "file":
      loadLocalURL(url, generation: generation)
    case "http", "https":
      loadRemote(url, generation: generation)
    default:
      loadLocalPath(source, generation: generation)
    }
  }

  private func cancelLoad() {
    loadOperation?.cancel()
    loadOperation = nil
  }

  private func loadRemote(_ url: URL, generation: Int) {
    let options: SDWebImageOptions = [.retryFailed, .handleCookies]
    loadOperation = SDWebImageManager.shared.loadImage(
      with: url,
      options: options,
      context: nil,
      progress: nil,
      completed: { [weak self] image, _, error, cacheType, finished, _ in
        guard let self else { return }
        if let error {
          DispatchQueue.main.async {
            guard generation == self.loadGeneration else { return }
            self.fail("Image load failed: \(error.localizedDescription)")
          }
          return
        }
        guard finished, let image else { return }
        DispatchQueue.main.async {
          guard generation == self.loadGeneration else { return }
          self.display(image, cacheType: cacheType)
        }
      }
    )
  }

  private func loadDataURI(_ source: String, generation: Int) {
    guard let comma = source.firstIndex(of: ",") else {
      fail("Invalid data URI")
      return
    }
    let metadata = String(source[source.index(source.startIndex, offsetBy: 5)..<comma])
    let payload = String(source[source.index(after: comma)...])
    let data: Data?
    if metadata.contains(";base64") {
      data = Data(base64Encoded: payload, options: .ignoreUnknownCharacters)
    } else {
      data = payload.removingPercentEncoding?.data(using: .utf8)
    }
    guard let data else {
      fail("Could not decode data URI")
      return
    }
    decodeAndDisplay(data: data, generation: generation)
  }

  private func loadLocalURL(_ url: URL, generation: Int) {
    let path = url.path
    decodeFile(path: path, generation: generation)
  }

  private func loadLocalPath(_ path: String, generation: Int) {
    let cleaned = path.hasPrefix("file://") ? (URL(string: path)?.path ?? path) : path
    decodeFile(path: cleaned, generation: generation)
  }

  private func decodeFile(path: String, generation: Int) {
    DispatchQueue.global(qos: .userInitiated).async {
      let data = try? Data(contentsOf: URL(fileURLWithPath: path))
      DispatchQueue.main.async {
        guard generation == self.loadGeneration else { return }
        guard let data else {
          self.fail("Could not read image at \(path)")
          return
        }
        self.decodeAndDisplay(data: data, generation: generation)
      }
    }
  }

  private func decodeAndDisplay(data: Data, generation: Int) {
    DispatchQueue.global(qos: .userInitiated).async {
      let image = SDAnimatedImage(data: data) ?? NSImage(data: data)
      DispatchQueue.main.async {
        guard generation == self.loadGeneration else { return }
        guard let image else {
          self.fail("Could not decode image data")
          return
        }
        self.display(image, cacheType: .none)
      }
    }
  }

  private func display(_ image: NSImage, cacheType: SDImageCacheType) {
    sourceImage = image
    applyDisplayImage()
    if transitionMs > 0 {
      imageView.alphaValue = 0
      NSAnimationContext.runAnimationGroup { context in
        context.duration = transitionMs / 1000
        imageView.animator().alphaValue = 1
      }
    } else {
      imageView.alphaValue = 1
    }
    onLoad([
      "width": image.size.width,
      "height": image.size.height,
      "url": currentSource ?? "",
      "cacheType": cacheTypeName(cacheType),
      "contentFit": contentFit,
      "tinted": tintColor != nil,
      "frameWidth": imageView.frame.width,
      "frameHeight": imageView.frame.height,
    ])
  }

  private func applyDisplayImage() {
    guard let sourceImage else {
      imageView.image = nil
      return
    }
    if let tintColor {
      imageView.image = Self.tintedImage(sourceImage, color: tintColor)
    } else {
      imageView.image = sourceImage
    }
    updateImageFrame()
  }

  private func fail(_ message: String) {
    onError(["error": message])
  }

  private func cacheTypeName(_ cacheType: SDImageCacheType) -> String {
    switch cacheType {
    case .none:
      return "none"
    case .memory:
      return "memory"
    case .disk:
      return "disk"
    @unknown default:
      return "unknown"
    }
  }

  private static func tintedImage(_ image: NSImage, color: NSColor) -> NSImage {
    let size = image.size
    guard size.width > 0, size.height > 0 else { return image }
    let tinted = NSImage(size: size)
    tinted.lockFocus()
    let rect = NSRect(origin: .zero, size: size)
    color.set()
    rect.fill()
    image.draw(in: rect, from: .zero, operation: .destinationIn, fraction: 1.0)
    tinted.unlockFocus()
    return tinted
  }

  private func updateImageFrame() {
    let bounds = self.bounds
    guard bounds.width > 0, bounds.height > 0 else { return }
    guard let image = imageView.image, image.size.width > 0, image.size.height > 0 else {
      imageView.frame = bounds
      return
    }

    let imageWidth = image.size.width
    let imageHeight = image.size.height
    let boundsWidth = bounds.width
    let boundsHeight = bounds.height

    switch contentFit {
    case "contain", "scale-down":
      let fitScale = min(boundsWidth / imageWidth, boundsHeight / imageHeight)
      let scale = contentFit == "scale-down" ? min(1, fitScale) : fitScale
      let size = NSSize(width: imageWidth * scale, height: imageHeight * scale)
      imageView.imageScaling = .scaleProportionallyUpOrDown
      imageView.frame = NSRect(
        x: (boundsWidth - size.width) / 2,
        y: (boundsHeight - size.height) / 2,
        width: size.width,
        height: size.height
      )
    case "fill", "stretch":
      imageView.imageScaling = .scaleAxesIndependently
      imageView.frame = bounds
    case "none":
      imageView.imageScaling = .scaleNone
      imageView.frame = NSRect(
        x: (boundsWidth - imageWidth) / 2,
        y: (boundsHeight - imageHeight) / 2,
        width: imageWidth,
        height: imageHeight
      )
    default:
      // cover: enlarge proportionally and let the masked container crop it.
      let coverScale = max(boundsWidth / imageWidth, boundsHeight / imageHeight)
      let size = NSSize(width: imageWidth * coverScale, height: imageHeight * coverScale)
      imageView.imageScaling = .scaleProportionallyUpOrDown
      imageView.frame = NSRect(
        x: (boundsWidth - size.width) / 2,
        y: (boundsHeight - size.height) / 2,
        width: size.width,
        height: size.height
      )
    }
  }
}
