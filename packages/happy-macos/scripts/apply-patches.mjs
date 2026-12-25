#!/usr/bin/env node
/**
 * Applies the small dependency patches required to build the macOS host.
 * Run after `npm install` (node_modules is not tracked).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function read(rel) {
    return fs.readFileSync(path.join(root, rel), 'utf8');
}

function write(rel, content) {
    fs.writeFileSync(path.join(root, rel), content);
}

function patch(rel, version, transform) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) {
        throw new Error(`Missing file for patch: ${rel}`);
    }
    let source = fs.readFileSync(file, 'utf8');
    if (source.includes(version)) {
        const repaired = transform(source, rel);
        if (repaired !== source) {
            fs.writeFileSync(file, repaired);
            console.log(`[patches] repaired: ${rel}`);
            return;
        }
        console.log(`[patches] already applied: ${rel}`);
        return;
    }
    source = transform(source, rel);
    fs.writeFileSync(file, source);
    console.log(`[patches] applied: ${rel}`);
}

// React Native macOS already declares UIApplication via RCTUIKitCompat.h.
patch(
    'node_modules/expo-modules-core/ios/Platform/Platform.h',
    'do not add another @compatibility_alias UIApplication',
    (source) => {
        const block = /#ifndef UIApplication\n@compatibility_alias UIApplication NSApplication;\n#endif/;
        if (!block.test(source)) {
            return source;
        }
        return source.replace(
            block,
            `// React Native macOS (RCTUIKitCompat.h) already provides
// \`@compatibility_alias UIApplication NSApplication\`. Re-declaring it here
// fails with "conflicting types for alias 'UIApplication'" on Expo SDK 55.
// do not add another @compatibility_alias UIApplication here.`,
        );
    },
);

patch(
    'node_modules/expo-secure-store/ios/ExpoSecureStore.podspec',
    ":osx => '14.0'",
    (source) => {
        if (source.includes(":osx => '14.0'")) {
            return source;
        }
        const anchor = "    :tvos => '15.1',\n";
        if (!source.includes(anchor)) {
            throw new Error('Unexpected expo-secure-store podspec shape');
        }
        return source.replace(anchor, `${anchor}    :osx => '14.0',\n`);
    },
);

patch(
    'node_modules/@more-tech/react-native-libsodium/react-native-libsodium.podspec',
    ':osx => "14.0"',
    (source) => {
        const platforms = /s\.platforms\s*=\s*\{ :ios => "11\.0"[^}]*\}/;
        if (!platforms.test(source)) {
            throw new Error('Unexpected react-native-libsodium podspec shape');
        }
        let next = source.replace(platforms, 's.platforms    = { :ios => "11.0", :osx => "14.0" }');
        const block = /  # Don't install the dependencies when we run `pod install` in the old architecture\.[\s\S]*?  end\n/;
        if (block.test(next)) {
            next = next.replace(
                block,
                `  # Modern RN 0.83 helper: sets up React-Core, ReactCodegen, folly,
  # ReactCommon/turbomodule, C++ standard and compiler flags for the platform.
  install_modules_dependencies(s)
`,
            );
        }
        // Some 1.5.x releases leave the tail of the legacy if-block behind after
        // replacing the opening lines. Keep only the helper and the podspec end.
        const helperIndex = next.indexOf('  install_modules_dependencies(s)');
        if (helperIndex !== -1) {
            const helperEnd = helperIndex + '  install_modules_dependencies(s)'.length;
            next = `${next.slice(0, helperEnd)}\n\nend\n`;
        }
        return next;
    },
);

// rn-encryption is CryptoKit-based and builds on macOS once the podspec
// declares the platform.
patch(
    'node_modules/rn-encryption/react-native-encryption.podspec',
    ":osx => '14.0'",
    (source) => {
        if (source.includes(":osx => '14.0'")) {
            return source;
        }
        const anchor = 's.platforms    = { :ios => min_ios_version_supported }';
        if (!source.includes(anchor)) {
            throw new Error('Unexpected rn-encryption podspec shape');
        }
        return source.replace(anchor, "s.platforms    = { :ios => min_ios_version_supported, :osx => '14.0' }");
    },
);

// react-native-svg's macOS UIKit shim uses RCTAssert without importing it.
patch(
    'node_modules/react-native-svg/apple/RNSVGUIKit.macos.mm',
    '#import <React/RCTAssert.h>',
    (source) => {
        if (source.includes('#import <React/RCTAssert.h>')) {
            return source;
        }
        const anchor = '#import <objc/runtime.h>\n';
        if (!source.includes(anchor)) {
            throw new Error('Unexpected react-native-svg macOS shim shape');
        }
        return source.replace(anchor, `${anchor}#import <React/RCTAssert.h>\n`);
    },
);

// EnrichedMarkdown aliases UIColor to NSColor on macOS, but the alias was
// file-private while the @objc method using it is public.
patch(
    'node_modules/react-native-enriched-markdown/ios/math/ENRMRaTeXBridge.swift',
    'public typealias UIColor = NSColor',
    (source) => {
        if (source.includes('public typealias UIColor = NSColor')) {
            return source;
        }
        const anchor = 'private typealias UIColor = NSColor';
        if (!source.includes(anchor)) {
            throw new Error('Unexpected EnrichedMarkdown RaTeX bridge shape');
        }
        return source.replace(anchor, 'public typealias UIColor = NSColor');
    },
);

// NitroModules compiles the old-arch bridge file even in new-arch builds. Guard
// its React imports so macOS's RCTBridgeModule.h is not parsed with
// OS_OBJECT_USE_OBJC=0.
patch(
    'node_modules/react-native-nitro-modules/ios/turbomodule/NativeNitroModules+OldArch.mm',
    'guard-imports-for-new-arch',
    (source) => {
        if (source.includes('guard-imports-for-new-arch')) {
            return source;
        }
        const oldHead = `#import "NativeNitroModules.h"

#ifndef RCT_NEW_ARCH_ENABLED`;
        if (!source.includes(oldHead)) {
            throw new Error('Unexpected NitroModules old-arch file shape');
        }
        const next = source.replace(
            oldHead,
            `// guard-imports-for-new-arch
#ifndef RCT_NEW_ARCH_ENABLED
#import "NativeNitroModules.h"`,
        );
        return next;
    },
);

// Some new-arch macOS pods compile with OS_OBJECT_USE_OBJC=0, where dispatch
// queues are C pointers and the strong property in RCTBridgeModule.h is invalid.
patch(
    'node_modules/react-native-macos/React/Base/RCTBridgeModule.h',
    'OS_OBJECT_USE_OBJC_PROPERTY_PATCH',
    (source) => {
        if (source.includes('OS_OBJECT_USE_OBJC_PROPERTY_PATCH')) {
            return source;
        }
        const anchor = '@property (nonatomic, strong, readonly) dispatch_queue_t methodQueue RCT_DEPRECATED;';
        if (!source.includes(anchor)) {
            throw new Error('Unexpected RCTBridgeModule methodQueue declaration');
        }
        return source.replace(
            anchor,
            `// OS_OBJECT_USE_OBJC_PROPERTY_PATCH
#if OS_OBJECT_USE_OBJC
@property (nonatomic, strong, readonly) dispatch_queue_t methodQueue RCT_DEPRECATED;
#else
@property (nonatomic, assign, readonly) dispatch_queue_t methodQueue RCT_DEPRECATED;
#endif`,
        );
    },
);

// RN macOS's forked VirtualizedList assumes the native ScrollView inverts
// inverted lists, but the Fabric ScrollView no longer does that. Apply the same
// scale transforms as iOS; the native patch below turns the ScrollView's
// vertical scaleY(-1) into flipped document coordinates and drops the per-cell
// flips, so AppKit hit testing and scrolling stay aligned and text layers keep
// rendering while the list scrolls.
patch(
    'node_modules/@react-native-macos/virtualized-lists/Lists/VirtualizedList.js',
    'macOS uses scale inversion for FlatList',
    (source) => {
        const newBlock = `    // macOS uses scale inversion for FlatList (Fabric ScrollView does not
    // natively invert list content), matching iOS offset-0 semantics.
    const inversionStyle =
      this.props.inverted
        ? horizontalOrDefault(this.props.horizontal)
          ? styles.horizontallyInverted
          : styles.verticallyInverted
        : null;`;
        if (source.includes(newBlock)) {
            return source;
        }
        const oldBlock = `    // macOS natively supports inverted lists, thus not needing an inversion style
    const inversionStyle =
      this.props.inverted && Platform.OS !== 'macos' // [macOS]
        ? horizontalOrDefault(this.props.horizontal)
          ? styles.horizontallyInverted
          : styles.verticallyInverted
        : null;`;
        if (!source.includes(oldBlock)) {
            throw new Error('Unexpected RN macOS VirtualizedList inversion block');
        }
        return source.replace(oldBlock, newBlock);
    },
);

// Our macOS FlatList patch uses the iOS-style scaleY(-1) transform around
// inverted lists. AppKit scroll-wheel events keep the unflipped sign, so the
// wheel scrolls the opposite way; flip the deltas for scroll views inside an
// inverted transform. Read every original field before mutating: setting
// DeltaAxis1 also rewrites the fixed/point fields, so a one-pass flip would
// flip those twice (leaving the event unchanged).
patch(
    'node_modules/react-native-macos/React/Fabric/Mounting/ComponentViews/ScrollView/RCTEnhancedScrollView.mm',
    'rct_isInsideInvertedTransform',
    (source) => {
        const anchor = '- (void)preserveContentOffsetWithBlock:(void (^)())block';
        if (!source.includes(anchor)) {
            throw new Error('Unexpected RCTEnhancedScrollView implementation shape');
        }
        const method = `#if TARGET_OS_OSX
- (BOOL)rct_isInsideInvertedTransform
{
  for (NSView *view = self; view != nil; view = view.superview) {
    if (view.layer != nil && view.layer.transform.m22 == -1) {
      return YES;
    }
  }
  return NO;
}

- (void)scrollWheel:(NSEvent *)event
{
  if (![self rct_isInsideInvertedTransform]) {
    [super scrollWheel:event];
    return;
  }
  CGEventRef cgEvent = event.CGEvent;
  CGEventRef flippedEvent = cgEvent != NULL ? CGEventCreateCopy(cgEvent) : NULL;
  if (flippedEvent == NULL) {
    [super scrollWheel:event];
    return;
  }
  const CGEventField fields[] = {
      kCGScrollWheelEventDeltaAxis1,
      kCGScrollWheelEventDeltaAxis2,
      kCGScrollWheelEventFixedPtDeltaAxis1,
      kCGScrollWheelEventFixedPtDeltaAxis2,
      kCGScrollWheelEventPointDeltaAxis1,
      kCGScrollWheelEventPointDeltaAxis2,
      kCGScrollWheelEventAcceleratedDeltaAxis1,
      kCGScrollWheelEventAcceleratedDeltaAxis2,
      kCGScrollWheelEventRawDeltaAxis1,
      kCGScrollWheelEventRawDeltaAxis2,
  };
  int64_t original[sizeof(fields) / sizeof(fields[0])];
  for (size_t i = 0; i < sizeof(fields) / sizeof(fields[0]); i++) {
    original[i] = CGEventGetIntegerValueField(flippedEvent, fields[i]);
  }
  for (size_t i = 0; i < sizeof(fields) / sizeof(fields[0]); i++) {
    if (original[i] != 0) {
      CGEventSetIntegerValueField(flippedEvent, fields[i], -original[i]);
    }
  }
  NSEvent *invertedEvent = [NSEvent eventWithCGEvent:flippedEvent];
  CFRelease(flippedEvent);
  [super scrollWheel:invertedEvent ?: event];
}
#endif

`;
        const oldStart = '#if TARGET_OS_OSX\n- (BOOL)rct_isInsideInvertedTransform';
        const oldEnd = '#endif\n\n- (void)preserveContentOffsetWithBlock';
        const startIndex = source.indexOf(oldStart);
        if (startIndex !== -1) {
            const endIndex = source.indexOf(oldEnd, startIndex);
            if (endIndex === -1) {
                throw new Error('Unexpected patched RCTEnhancedScrollView scrollWheel shape');
            }
            const repaired = source.slice(0, startIndex) + method + source.slice(endIndex + '#endif\n\n'.length);
            if (repaired !== source) {
                return repaired;
            }
            return source;
        }
        return source.replace(anchor, method + anchor);
    },
);

// Programmatic animated scrolls on macOS animate an NSClipView property that
// does not move the scroll view's visible rect in Fabric, so jump-to-latest
// stayed where it was. Apply the offset immediately instead.
patch(
    'node_modules/react-native-macos/React/Fabric/Mounting/ComponentViews/ScrollView/RCTEnhancedScrollView.mm',
    'rct_setContentOffset_ignoresAnimated',
    (source) => {
        const replacement = `- (void)setContentOffset:(CGPoint)contentOffset animated:(BOOL)animated
{
  // rct_setContentOffset_ignoresAnimated: AppKit's animator proxy does not
  // reliably move NSScrollView.documentVisibleRect in Fabric.
  self.contentOffset = contentOffset;
}`;
        if (source.includes('rct_setContentOffset_ignoresAnimated')) {
            return source;
        }
        const oldMethod = `- (void)setContentOffset:(CGPoint)contentOffset animated:(BOOL)animated
{
  if (animated) {
    [NSAnimationContext beginGrouping];
    [[NSAnimationContext currentContext] setDuration:0.3];
    [[self.contentView animator] setBoundsOrigin:contentOffset];
    [NSAnimationContext endGrouping];
  } else {
    self.contentOffset = contentOffset;
  }
}`;
        if (!source.includes(oldMethod)) {
            throw new Error('Unexpected RCTEnhancedScrollView animated offset method');
        }
        return source.replace(oldMethod, replacement);
    },
);

// macOS IME composition updates the NSTextView with marked text (raw pinyin)
// before the user commits a candidate. Emitting onChange for marked text feeds
// those letters into the controlled value; pressing send then submits pinyin
// instead of Chinese. Wait until composition commits.
patch(
    'node_modules/react-native-macos/React/Fabric/Mounting/ComponentViews/TextInput/RCTTextInputComponentView.mm',
    'rct_textInputDidChange_skipsMarkedText',
    (source) => {
        const marker = 'rct_textInputDidChange_skipsMarkedText';
        if (source.includes(marker)) {
            return source;
        }
        const anchor = `- (void)textInputDidChange
{
  if (_comingFromJS) {
    return;
  }
`;
        if (!source.includes(anchor)) {
            throw new Error('Unexpected RCTTextInputComponentView textInputDidChange shape');
        }
        return source.replace(
            anchor,
            `- (void)textInputDidChange
{
  if (_comingFromJS) {
    return;
  }
#if TARGET_OS_OSX
  // ${marker}: do not propagate IME marked text into the controlled value.
  if (_backedTextInputView.hasMarkedText) {
    return;
  }
#endif
`,
        );
    },
);

// react-native-macos ships the Fabric Modal host implementation only for
// UIKit (`#if !TARGET_OS_OSX`), so on the macOS New Architecture every `<Modal>`
// creates a native component view with no implementation and throws from
// completeWork (menus/menus-overlays render blank or crash). Provide a small
// AppKit modal: keep the React children in an overlay NSView pinned above the
// window's content view, and relay the window size into the Modal shadow node
// so its root lays out to the window instead of the screen.
patch(
    'node_modules/react-native-macos/React/Fabric/Mounting/ComponentViews/Modal/RCTModalHostViewComponentView.mm',
    'macOverlayModalTouchHandler',
    (source) => {
        if (source.includes('macOverlayModalTouchHandler')) {
            return source;
        }
        let next = source;
        // If an older revision of this patch is present, peel it back to the
        // original iOS implementation before regenerating it below.
        const oldImplStart = next.indexOf(
            '\n#if TARGET_OS_OSX // [macOS]\n+ (ComponentDescriptorProvider)componentDescriptorProvider\n{\n  return concreteComponentDescriptorProvider<ModalHostViewComponentDescriptor>();',
        );
        if (oldImplStart !== -1) {
            const oldEndMarker = '#endif // [macOS]\n\n@end';
            const oldEnd = next.indexOf(oldEndMarker, oldImplStart);
            if (oldEnd === -1) {
                throw new Error('Unexpected existing macOS Modal implementation shape');
            }
            next = next.slice(0, oldImplStart) + '\n@end' + next.slice(oldEnd + oldEndMarker.length);
        }
        // Strip the extra ivars an older revision added so the block below can
        // install them again with the touch handler.
        next = next.replace(
            /  BOOL _modalInPresentation;\n#if TARGET_OS_OSX \/\/ \[macOS\][\s\S]*?#endif \/\/ \[macOS\]\n}/,
            '  BOOL _modalInPresentation;\n}',
        );
        if (!next.includes('#import <React/RCTSurfaceTouchHandler.h>')) {
            const importAnchor = '#import "RCTFabricModalHostViewController.h"';
            if (!next.includes(importAnchor)) {
                throw new Error('Unexpected RCTModalHostViewComponentView imports');
            }
            next = next.replace(
                importAnchor,
                `${importAnchor}\n#import <React/RCTSurfaceTouchHandler.h>`,
            );
        }
        const ivarAnchor = `  BOOL _modalInPresentation;
}`;
        const ivarReplacement = `  BOOL _modalInPresentation;
#if TARGET_OS_OSX // [macOS]
  NSView *_macOverlay;
  RCTSurfaceTouchHandler *_macTouchHandler;
  __weak NSView *_macHostView;
  BOOL _macOverlayAttached;
  BOOL _macVisible;
  BOOL _macTransparent;
  CGSize _macLastScreenSize;
#endif // [macOS]
}`;
        if (!next.includes(ivarAnchor)) {
            throw new Error('Unexpected RCTModalHostViewComponentView ivar shape');
        }
        next = next.replace(ivarAnchor, ivarReplacement);

        const tailAnchor = `#endif // [macOS]

@end`;
        const macImplementation = `#endif // [macOS]

#if TARGET_OS_OSX // [macOS]
// macOverlayModalTouchHandler
+ (ComponentDescriptorProvider)componentDescriptorProvider
{
  return concreteComponentDescriptorProvider<ModalHostViewComponentDescriptor>();
}

- (instancetype)initWithFrame:(CGRect)frame
{
  if ((self = [super initWithFrame:frame])) {
    _props = ModalHostViewShadowNode::defaultSharedProps();
    self.hidden = YES;
    self.wantsLayer = YES;
    self.layer.backgroundColor = NSColor.clearColor.CGColor;
  }
  return self;
}

- (void)dealloc
{
  if (_macOverlay && _macTouchHandler) {
    [_macTouchHandler detachFromView:_macOverlay];
  }
  [[NSNotificationCenter defaultCenter] removeObserver:self];
}

- (NSView *)macEnsureOverlay
{
  if (!_macOverlay) {
    NSView *overlay = [[NSView alloc] initWithFrame:NSZeroRect];
    overlay.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    overlay.wantsLayer = YES;
    overlay.layer.backgroundColor = NSColor.clearColor.CGColor;
    // Modal children live outside the React surface view, so the surface's
    // touch handler does not see them. Attach one to the overlay so AppKit
    // gestures reach the Fabric component views mounted there.
    _macTouchHandler = [RCTSurfaceTouchHandler new];
    [_macTouchHandler attachToView:overlay];
    _macOverlay = overlay;
  }
  return _macOverlay;
}

- (void)macUpdateScreenSize
{
  if (!_state || !self.window || !self.window.contentView) {
    return;
  }
  CGSize size = self.window.contentView.bounds.size;
  if (size.width <= 0 || size.height <= 0) {
    return;
  }
  if (CGSizeEqualToSize(size, _macLastScreenSize)) {
    return;
  }
  _macLastScreenSize = size;
  auto newState = ModalHostViewState{RCTSizeFromCGSize(size)};
  _state->updateState(std::move(newState));
}

- (void)macDetachOverlay
{
  [[NSNotificationCenter defaultCenter] removeObserver:self name:NSViewFrameDidChangeNotification object:_macHostView];
  if (_macOverlayAttached) {
    CALayer *overlayLayer = _macOverlay.layer;
    if (overlayLayer.superlayer != nil) {
      [overlayLayer removeFromSuperlayer];
    }
    [_macOverlay removeFromSuperview];
  }
  _macOverlayAttached = NO;
  _macHostView = nil;
}

- (void)macSyncPresentation
{
  BOOL shouldPresent = _macVisible && self.window != nil && self.window.contentView != nil;
  if (!shouldPresent) {
    if (_macOverlayAttached || _macHostView != nil) {
      [self macDetachOverlay];
    }
    return;
  }

  NSView *host = self.window.contentView;
  NSView *overlay = [self macEnsureOverlay];
  overlay.layer.backgroundColor = (_macTransparent ? NSColor.clearColor : NSColor.whiteColor).CGColor;

  if (_macOverlayAttached && _macHostView == host && overlay.superview == host) {
    if (!CGRectEqualToRect(overlay.frame, host.bounds)) {
      overlay.frame = host.bounds;
      if (overlay.layer.superlayer != nil) {
        overlay.layer.frame = host.bounds;
      }
    }
    [self macUpdateScreenSize];
    return;
  }

  [[NSNotificationCenter defaultCenter] removeObserver:self name:NSViewFrameDidChangeNotification object:_macHostView];
  CALayer *oldLayer = overlay.layer;
  if (oldLayer.superlayer != nil) {
    [oldLayer removeFromSuperlayer];
  }
  [overlay removeFromSuperview];
  overlay.frame = host.bounds;
  [host addSubview:overlay positioned:NSWindowAbove relativeTo:nil];
  // SwiftUI's hosting view owns contentView's layer and does not put newly added
  // raw AppKit subviews into its layer tree automatically. Attach the overlay's
  // backing layer explicitly (AppKit keeps the subview order for hit testing).
  if (overlay.layer != nil && overlay.layer.superlayer == nil && host.layer != nil) {
    overlay.layer.frame = host.bounds;
    overlay.layer.zPosition = 9999;
    [host.layer addSublayer:overlay.layer];
  }
  _macOverlayAttached = YES;
  _macHostView = host;
  host.postsFrameChangedNotifications = YES;
  [[NSNotificationCenter defaultCenter] addObserver:self
                                           selector:@selector(macHostFrameDidChange:)
                                               name:NSViewFrameDidChangeNotification
                                             object:host];
  [self macUpdateScreenSize];
}

- (void)macHostFrameDidChange:(NSNotification *)notification
{
  if (_macOverlay && _macHostView) {
    _macOverlay.frame = _macHostView.bounds;
    if (_macOverlay.layer.superlayer != nil) {
      _macOverlay.layer.frame = _macHostView.bounds;
    }
  }
  [self macUpdateScreenSize];
}

- (void)didMoveToWindow
{
  [super didMoveToWindow];
  [self macSyncPresentation];
}

- (void)updateProps:(const Props::Shared &)props oldProps:(const Props::Shared &)oldProps
{
  const auto &newProps = static_cast<const ModalHostViewProps &>(*props);
  _macVisible = newProps.visible;
  _macTransparent = newProps.transparent;
  [super updateProps:props oldProps:oldProps];
  [self macSyncPresentation];
}

- (void)updateState:(const facebook::react::State::Shared &)state
           oldState:(const facebook::react::State::Shared &)oldState
{
  _state = std::static_pointer_cast<const ModalHostViewShadowNode::ConcreteState>(state);
  [self macUpdateScreenSize];
}

- (void)mountChildComponentView:(RCTUIView<RCTComponentViewProtocol> *)childComponentView index:(NSInteger)index
{
  NSView *overlay = [self macEnsureOverlay];
  NSInteger count = (NSInteger)overlay.subviews.count;
  NSInteger clamped = MAX(0, MIN(index, count));
  if (clamped >= count) {
    [overlay addSubview:childComponentView];
  } else {
    [overlay addSubview:childComponentView positioned:NSWindowBelow relativeTo:overlay.subviews[clamped]];
  }
}

- (void)unmountChildComponentView:(RCTUIView<RCTComponentViewProtocol> *)childComponentView index:(NSInteger)index
{
  [childComponentView removeFromSuperview];
}

- (void)prepareForRecycle
{
  [super prepareForRecycle];
  _state.reset();
  _macVisible = NO;
  _macTransparent = NO;
  _macLastScreenSize = CGSizeZero;
  [self macDetachOverlay];
  if (_macOverlay && _macTouchHandler) {
    [_macTouchHandler detachFromView:_macOverlay];
  }
  _macTouchHandler = nil;
  CALayer *recycleLayer = _macOverlay.layer;
  if (recycleLayer.superlayer != nil) {
    [recycleLayer removeFromSuperlayer];
  }
  [_macOverlay removeFromSuperview];
  _macOverlay = nil;
}
#endif // [macOS]

@end`;
        if (!next.includes(tailAnchor)) {
            throw new Error('Unexpected RCTModalHostViewComponentView tail shape');
        }
        return next.replace(tailAnchor, macImplementation);
    },
);

// expo-sqlite defaults its database directory to DocumentDirectory/SQLite on
// Apple platforms. On macOS that is TCC-protected for the same reason as MMKV:
// an ad-hoc rebuild loses the grant and the first open blocks on the prompt.
// Put the cache in Application Support too, under a directory keyed by the
// bundle identifier so dev/preview/release variants stay isolated (same
// strategy as Tauri's dev/production identifiers).
patch(
    'node_modules/expo-sqlite/ios/SQLiteModule.swift',
    'happy:macos-identifier-storage',
    (source) => {
        const marker = 'happy:macos-identifier-storage';
        const oldCondition = `      let isLegacyRelease = bundleId == "com.slopus.happy.mac"
        && !FileManager.default.fileExists(atPath: canonicalRoot.path)
        && FileManager.default.fileExists(atPath: legacyRoot.path)`;
        const newCondition = `      let isLegacyRelease = bundleId == "com.slopus.happy.mac"
        && FileManager.default.fileExists(atPath: legacyRoot.path)`;
        if (source.includes(newCondition)) {
            return source;
        }
        if (source.includes(oldCondition)) {
            return source.replace(oldCondition, newCondition);
        }
        if (source.includes(marker)) {
            return source;
        }
        const unpatched = `      #if os(tvOS)
      return appContext?.config.cacheDirectory?.appendingPathComponent("SQLite").standardized.path
      #else
      return appContext?.config.documentDirectory?.appendingPathComponent("SQLite").standardized.path
      #endif`;
        const legacyPatched = `      #if os(macOS)
      let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
      let directory = support.appendingPathComponent("HappyMac").appendingPathComponent("SQLite")
      try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      return directory.standardized.path
      #elseif os(tvOS)
      return appContext?.config.cacheDirectory?.appendingPathComponent("SQLite").standardized.path
      #else
      return appContext?.config.documentDirectory?.appendingPathComponent("SQLite").standardized.path
      #endif`;
        const replacement = `      #if os(macOS)
      // ${marker}: key data by bundle identifier like Tauri, while existing release
      // installs keep their legacy HappyMac directory.
      let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
      let bundleId = Bundle.main.bundleIdentifier ?? "com.slopus.happy.mac"
      let legacyRoot = support.appendingPathComponent("HappyMac")
      let canonicalRoot = support.appendingPathComponent(bundleId)
      let isLegacyRelease = bundleId == "com.slopus.happy.mac"
        && FileManager.default.fileExists(atPath: legacyRoot.path)
      let directory = (isLegacyRelease ? legacyRoot : canonicalRoot).appendingPathComponent("SQLite")
      try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      return directory.standardized.path
      #elseif os(tvOS)
      return appContext?.config.cacheDirectory?.appendingPathComponent("SQLite").standardized.path
      #else
      return appContext?.config.documentDirectory?.appendingPathComponent("SQLite").standardized.path
      #endif`;
        if (source.includes(legacyPatched)) {
            return source.replace(legacyPatched, replacement);
        }
        if (source.includes(unpatched)) {
            return source.replace(unpatched, replacement);
        }
        throw new Error('Unexpected expo-sqlite defaultDatabaseDirectory shape');
    },
);

// react-native-unistyles ships an iOS-only NativePlatform implementation.
// Add a small NSWindow/NSApp platform and compile the shared Nitro core for macOS.
patch(
    'node_modules/react-native-unistyles/Unistyles.podspec',
    ":osx => '14.0'",
    (source) => {
        if (source.includes(":osx => '14.0'")) {
            return source;
        }
        const anchor = '  s.platforms    = { :ios => min_ios_version_supported }';
        if (!source.includes(anchor)) {
            throw new Error('Unexpected react-native-unistyles podspec shape');
        }
        return source.replace(
            anchor,
            "  s.platforms    = { :ios => min_ios_version_supported, :osx => '14.0' }",
        );
    },
);

patch(
    'node_modules/react-native-unistyles/ios/NativePlatform.swift',
    'NativeMacOSPlatform()',
    (source) => {
        if (source.includes('NativeMacOSPlatform()')) {
            return source;
        }
        const anchor = `        #if os(iOS)
        let nativePlatform = NativeIOSPlatform()
        #else
        throw PlatformError.UnsupportedPlatform
        #endif`;
        if (!source.includes(anchor)) {
            throw new Error('Unexpected react-native-unistyles NativePlatform.swift shape');
        }
        return source.replace(
            anchor,
            `        #if os(iOS)
        let nativePlatform = NativeIOSPlatform()
        #elseif os(macOS)
        let nativePlatform = NativeMacOSPlatform()
        #else
        throw PlatformError.UnsupportedPlatform
        #endif`,
        );
    },
);

// MMKV defaults its store to ~/Documents/mmkv on Apple platforms. macOS treats
// Documents as TCC-protected, so an ad-hoc development rebuild loses the grant
// and the first synchronous MMKV open blocks on the pending permission prompt
// (the app launches to a white window). Keep the store in Application Support,
// beside secure-store.json, under a directory keyed by the bundle identifier so
// dev/preview/release variants stay isolated.
patch(
    'node_modules/react-native-mmkv/ios/MmkvPlatformContextModule.mm',
    'happy:macos-identifier-storage',
    (source) => {
        const marker = 'happy:macos-identifier-storage';
        const oldCondition = `    BOOL isLegacyRelease = [bundleId isEqualToString:@"com.slopus.happy.mac"]
      && ![fileManager fileExistsAtPath:canonicalRoot]
      && [fileManager fileExistsAtPath:legacyRoot];`;
        const newCondition = `    BOOL isLegacyRelease = [bundleId isEqualToString:@"com.slopus.happy.mac"]
      && [fileManager fileExistsAtPath:legacyRoot];`;
        if (source.includes(newCondition)) {
            return source;
        }
        if (source.includes(oldCondition)) {
            return source.replace(oldCondition, newCondition);
        }
        if (source.includes(marker)) {
            return source;
        }
        const unpatched = `#if TARGET_OS_TV
  NSArray* paths = NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES);
#else
  NSArray* paths = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES);
#endif`;
        const legacyPatched = `#if TARGET_OS_OSX
  NSArray* paths = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES);
  NSString* supportPath = (NSString*)[paths firstObject];
  if (supportPath.length > 0) {
    NSString* appSupport = [supportPath stringByAppendingPathComponent:@"HappyMac"];
    return [appSupport stringByAppendingPathComponent:@"mmkv"];
  }
#elif TARGET_OS_TV
  NSArray* paths = NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES);
#else
  NSArray* paths = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES);
#endif`;
        const replacement = `#if TARGET_OS_OSX
  NSArray* paths = NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES);
  NSString* supportPath = (NSString*)[paths firstObject];
  if (supportPath.length > 0) {
    // ${marker}: key data by bundle identifier like Tauri, while existing release
    // installs keep their legacy HappyMac directory.
    NSString* bundleId = [[NSBundle mainBundle] bundleIdentifier] ?: @"com.slopus.happy.mac";
    NSString* legacyRoot = [supportPath stringByAppendingPathComponent:@"HappyMac"];
    NSString* canonicalRoot = [supportPath stringByAppendingPathComponent:bundleId];
    NSFileManager* fileManager = [NSFileManager defaultManager];
    BOOL isLegacyRelease = [bundleId isEqualToString:@"com.slopus.happy.mac"]
      && [fileManager fileExistsAtPath:legacyRoot];
    NSString* root = isLegacyRelease ? legacyRoot : canonicalRoot;
    return [root stringByAppendingPathComponent:@"mmkv"];
  }
#elif TARGET_OS_TV
  NSArray* paths = NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES);
#else
  NSArray* paths = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES);
#endif`;
        if (source.includes(legacyPatched)) {
            return source.replace(legacyPatched, replacement);
        }
        if (source.includes(unpatched)) {
            return source.replace(unpatched, replacement);
        }
        throw new Error('Unexpected react-native-mmkv platform context shape');
    },
);

// Expo's default cache/document/log directories come from the shared user folders
// (~/Library/Caches, ~/Documents, Application Support root) on unsandboxed macOS.
// Scope them by bundle identifier like Tauri's dev/production identifiers so
// Debug, Preview and Release never share asset caches, downloads, or logs.
patch(
    'node_modules/expo-modules-core/ios/Core/AppContextConfig.swift',
    'happy:macos-identifier-storage',
    (source) => {
        const marker = 'happy:macos-identifier-storage';
        if (source.includes(marker)) {
            return source;
        }
        const anchor = `  public init(documentDirectory: URL?, cacheDirectory: URL?, appGroups: [String]?) {
    self.documentDirectory = documentDirectory ?? FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
    self.cacheDirectory = cacheDirectory ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first`;
        if (!source.includes(anchor)) {
            throw new Error('Unexpected AppContextConfig.swift shape');
        }
        return source.replace(
            anchor,
            `  public init(documentDirectory: URL?, cacheDirectory: URL?, appGroups: [String]?) {
    // ${marker}: scope Expo cache/document dirs by bundle id (Tauri-style isolation).
    #if os(macOS)
    let bundleId = Bundle.main.bundleIdentifier ?? "com.slopus.happy.mac"
    let scopedDocument = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first?.appendingPathComponent(bundleId, isDirectory: true)
    let scopedCache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?.appendingPathComponent(bundleId, isDirectory: true)
    self.documentDirectory = documentDirectory ?? scopedDocument
    self.cacheDirectory = cacheDirectory ?? scopedCache
    #else
    self.documentDirectory = documentDirectory ?? FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
    self.cacheDirectory = cacheDirectory ?? FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first
    #endif`,
        );
    },
);

patch(
    'node_modules/expo-modules-core/ios/FileSystemUtilities/FileSystemManager.swift',
    'happy:macos-identifier-storage',
    (source) => {
        const marker = 'happy:macos-identifier-storage';
        if (source.includes(marker)) {
            return source;
        }
        const anchor = `  required public override init() {
    let documentPaths = NSSearchPathForDirectoriesInDomains(.documentDirectory, .userDomainMask, true)
    self.documentDirectory = documentPaths[0]

    let cachesPaths = NSSearchPathForDirectoriesInDomains(.cachesDirectory, .userDomainMask, true)
    self.cachesDirectory = cachesPaths[0]

    let applicationSupportDirectoryPaths =
    NSSearchPathForDirectoriesInDomains(.applicationSupportDirectory, .userDomainMask, true)
    self.applicationSupportDirectory = applicationSupportDirectoryPaths[0]`;
        if (!source.includes(anchor)) {
            throw new Error('Unexpected FileSystemManager.swift shape');
        }
        return source.replace(
            anchor,
            `  required public override init() {
    let documentPaths = NSSearchPathForDirectoriesInDomains(.documentDirectory, .userDomainMask, true)
    let cachesPaths = NSSearchPathForDirectoriesInDomains(.cachesDirectory, .userDomainMask, true)
    let applicationSupportDirectoryPaths =
    NSSearchPathForDirectoriesInDomains(.applicationSupportDirectory, .userDomainMask, true)
    // ${marker}: scope legacy Expo file-system roots by bundle id too.
    #if os(macOS)
    let bundleId = Bundle.main.bundleIdentifier ?? "com.slopus.happy.mac"
    self.documentDirectory = (documentPaths[0] as NSString).appendingPathComponent(bundleId)
    self.cachesDirectory = (cachesPaths[0] as NSString).appendingPathComponent(bundleId)
    self.applicationSupportDirectory = (applicationSupportDirectoryPaths[0] as NSString).appendingPathComponent(bundleId)
    #else
    self.documentDirectory = documentPaths[0]
    self.cachesDirectory = cachesPaths[0]
    self.applicationSupportDirectory = applicationSupportDirectoryPaths[0]
    #endif`,
        );
    },
);

patch(
    'node_modules/expo-modules-core/ios/Core/Modules/CoreModule.swift',
    'happy:macos-identifier-storage',
    (source) => {
        const marker = 'happy:macos-identifier-storage';
        if (source.includes(marker)) {
            return source;
        }
        const anchor = `    Constant("cacheDir") {
      FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?.path ?? ""
    }

    Constant("documentsDir") {
      FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first?.path ?? ""
    }`;
        if (!source.includes(anchor)) {
            throw new Error('Unexpected CoreModule.swift shape');
        }
        return source.replace(
            anchor,
            `    // ${marker}: expose bundle-scoped cache/document roots on macOS.
    Constant("cacheDir") {
      let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?.path ?? ""
      #if os(macOS)
      return base.isEmpty ? base : (base as NSString).appendingPathComponent(Bundle.main.bundleIdentifier ?? "com.slopus.happy.mac")
      #else
      return base
      #endif
    }

    Constant("documentsDir") {
      let base = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first?.path ?? ""
      #if os(macOS)
      return base.isEmpty ? base : (base as NSString).appendingPathComponent(Bundle.main.bundleIdentifier ?? "com.slopus.happy.mac")
      #else
      return base
      #endif
    }`,
        );
    },
);

patch(
    'node_modules/expo-modules-core/ios/Core/Logging/PersistentFileLog.swift',
    'happy:macos-identifier-storage',
    (source) => {
        const marker = 'happy:macos-identifier-storage';
        if (source.includes(marker)) {
            return source;
        }
        const anchor = `    // Execution aborts if no application support directory
    self.filePath = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!.appendingPathComponent(fileName).path`;
        if (!source.includes(anchor)) {
            throw new Error('Unexpected PersistentFileLog.swift shape');
        }
        return source.replace(
            anchor,
            `    // Execution aborts if no application support directory
    let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
    // ${marker}: keep Expo persisted logs inside the variant's directory.
    let directory = support.appendingPathComponent(Bundle.main.bundleIdentifier ?? "com.slopus.happy.mac", isDirectory: true)
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    self.filePath = directory.appendingPathComponent(fileName).path`,
        );
    },
);

patch(
    'node_modules/expo-file-system/ios/Legacy/NetworkingHelpers.swift',
    'happy:macos-identifier-storage',
    (source) => {
        const marker = 'happy:macos-identifier-storage';
        if (source.includes(marker)) {
            return source;
        }
        const anchor = `  let tempDir = cachesDir.appendingPathComponent("uploads")`;
        if (!source.includes(anchor)) {
            throw new Error('Unexpected NetworkingHelpers.swift shape');
        }
        return source.replace(
            anchor,
            `  // ${marker}: upload scratch files stay inside the variant's cache directory.
  let tempDir = cachesDir
    .appendingPathComponent(Bundle.main.bundleIdentifier ?? "com.slopus.happy.mac", isDirectory: true)
    .appendingPathComponent("uploads")`,
        );
    },
);

// React Native macOS's Fabric RCTViewComponentView implements wantsUpdateLayer = YES,
// so AppKit calls updateLayer instead of drawRect. RNSVGSvgView draws its children in
// drawRect, which therefore never runs and Svg views stay blank on macOS. Opt out of
// layer-update drawing for the SVG host view so drawRect is invoked.
patch(
    'node_modules/react-native-svg/apple/Elements/RNSVGSvgView.mm',
    'happy:macos-svg-draw-rect',
    (source) => {
        const marker = 'happy:macos-svg-draw-rect';
        if (source.includes(marker)) {
            return source;
        }
        const anchor = `- (void)drawRect:(CGRect)rect
{
  RNSVGPlatformView *parent = self.superview;`;
        if (!source.includes(anchor)) {
            throw new Error('Unexpected RNSVGSvgView.mm shape');
        }
        return source.replace(
            anchor,
            `#if TARGET_OS_OSX
// ${marker}: Fabric's RCTViewComponentView returns YES for wantsUpdateLayer, which makes
// AppKit skip drawRect; force the classic draw path so the SVG children are rendered.
- (BOOL)wantsUpdateLayer
{
  return NO;
}
#endif

${anchor}`,
        );
    },
);

for (const rel of [
    'node_modules/react-native-unistyles/ios/NativePlatformListener+ios.swift',
    'node_modules/react-native-unistyles/ios/NativePlatform+keyboard.swift',
    'node_modules/react-native-unistyles/ios/Extensions.swift',
]) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) {
        throw new Error(`Missing file for Unistyles patch: ${rel}`);
    }
    const source = fs.readFileSync(file, 'utf8');
    if (!source.startsWith('#if os(iOS)')) {
        fs.writeFileSync(file, `#if os(iOS)\n${source}\n#endif\n`);
        console.log(`[patches] guarded for iOS: ${rel}`);
    }
}

// AppKit hit-tests, tracks the pointer and scrolls in view coordinates that ignore
// layer transforms, so an inverted FlatList cannot be flipped with scaleY(-1) as on
// iOS. Its ScrollView takes that transform as a signal instead: the document view
// lays content out from the bottom, and each cell's own scaleY(-1) is suppressed.
// (Ported from microsoft/react-native-macos#3148.)
patch(
    'node_modules/react-native-macos/React/Fabric/Mounting/ComponentViews/ScrollView/RCTScrollViewComponentView.mm',
    'RCTNativeInversionPatch',
    (source) => {
        if (source.includes('RCTNativeInversionPatch')) {
            return source;
        }
        let next = source;

        const interfaceAnchor = '@interface RCTScrollViewComponentView () <';
        if (!next.includes(interfaceAnchor)) {
            throw new Error('Unexpected RCTScrollViewComponentView interface shape');
        }
        next = next.replace(
            interfaceAnchor,
            `#if TARGET_OS_OSX // [macOS]
// RCTNativeInversionPatch
// AppKit works out where a view's layer goes, flipped or not, when the view's frame is set.
static void RCTRelayoutLayer(RCTPlatformView *view)
{
  NSPoint origin = view.frame.origin;
  [view setFrameOrigin:NSMakePoint(origin.x + 1, origin.y)];
  [view setFrameOrigin:origin];
}

// The document view, which counts from the bottom while the list is inverted.
@interface RCTScrollViewContainerView : RCTUIView
@property (nonatomic, assign) BOOL inverted;
@end

@implementation RCTScrollViewContainerView

- (BOOL)isFlipped
{
  return !_inverted;
}

- (void)setInverted:(BOOL)inverted
{
  _inverted = inverted;
  RCTRelayoutLayer(self);
  for (RCTPlatformView *subview in self.subviews) {
    RCTRelayoutLayer(subview);
  }
}

@end
#endif // macOS]

${interfaceAnchor}`,
        );

        const ivarAnchor = `@implementation RCTScrollViewComponentView {
  ScrollViewShadowNode::ConcreteState::Shared _state;`;
        if (!next.includes(ivarAnchor)) {
            throw new Error('Unexpected RCTScrollViewComponentView ivar shape');
        }
        next = next.replace(
            ivarAnchor,
            `@implementation RCTScrollViewComponentView {
#if TARGET_OS_OSX // [macOS]
  BOOL _isInverted;
#endif // macOS]
  ScrollViewShadowNode::ConcreteState::Shared _state;`,
        );

        const initOld = `    _containerView = [[RCTUIView alloc] initWithFrame:CGRectZero]; // [macOS]
#if !TARGET_OS_OSX // [macOS]
    [_scrollView addSubview:_containerView];
#else // [macOS
    // Force overlay scrollbar style to avoid layout issues with legacy scrollbars.`;
        const initNew = `#if !TARGET_OS_OSX // [macOS]
    _containerView = [[RCTUIView alloc] initWithFrame:CGRectZero];
    [_scrollView addSubview:_containerView];
#else // [macOS
    _containerView = [[RCTScrollViewContainerView alloc] initWithFrame:CGRectZero];
    // Force overlay scrollbar style to avoid layout issues with legacy scrollbars.`;
        if (!next.includes(initOld)) {
            throw new Error('Unexpected RCTScrollViewComponentView init shape');
        }
        next = next.replace(initOld, initNew);

        const invertAnchor = `- (bool)isInverted
{
  // Look into the entry at position 2,2 to check if scaleY is applied`;
        if (!next.includes(invertAnchor)) {
            throw new Error('Unexpected RCTScrollViewComponentView isInverted shape');
        }
        next = next.replace(
            invertAnchor,
            `#if TARGET_OS_OSX // [macOS]
// An inverted list gives its ScrollView scaleY(-1), as on iOS. Here the document view and the
// content count from the bottom instead (see RCTViewComponentView's invertsSubviewsVertically),
// so AppKit's scrolling, hit-testing and pointer tracking match what is drawn, and a content
// offset still counts from the list's first item.
- (void)setTransform3D:(CATransform3D)transform3D
{
  BOOL isInverted = CATransform3DEqualToTransform(transform3D, CATransform3DMakeScale(1, -1, 1));
  [super setTransform3D:isInverted ? CATransform3DIdentity : transform3D];
  [self applyInversion:isInverted];
}

- (void)applyInversion:(BOOL)isInverted
{
  if (_isInverted == isInverted) {
    return;
  }
  _isInverted = isInverted;

  CGPoint contentOffset = _scrollView.contentOffset;
  ((RCTScrollViewContainerView *)_containerView).inverted = isInverted;
  if ([_contentView isKindOfClass:[RCTViewComponentView class]]) {
    ((RCTViewComponentView *)_contentView).invertsSubviewsVertically = isInverted;
  }
  // The clip view takes in its document's flippedness when the document is set. Scroll events
  // sent while it is swapped carry offsets from part-way through, so send the settled one after.
  _scrollView.documentView = nil;
  _scrollView.documentView = _containerView;
  _scrollView.contentOffset = contentOffset;
  [self _forceDispatchNextScrollEvent];
  [self scrollViewDidScroll:_scrollView];
}
#endif // macOS]

${invertAnchor}`,
        );

        const mountOld = `- (void)mountChildComponentView:(RCTUIView<RCTComponentViewProtocol> *)childComponentView index:(NSInteger)index // [macOS]
{
  [_containerView insertSubview:childComponentView atIndex:index];
  if (![childComponentView conformsToProtocol:@protocol(RCTCustomPullToRefreshViewProtocol)]) {
    _contentView = childComponentView;
  }
}

- (void)unmountChildComponentView:(RCTUIView<RCTComponentViewProtocol> *)childComponentView index:(NSInteger)index // [macOS]
{
  [childComponentView removeFromSuperview];
  if (![childComponentView conformsToProtocol:@protocol(RCTCustomPullToRefreshViewProtocol)] &&
      _contentView == childComponentView) {
    _contentView = nil;
  }
}`;
        const mountNew = `- (void)mountChildComponentView:(RCTUIView<RCTComponentViewProtocol> *)childComponentView index:(NSInteger)index // [macOS]
{
  [_containerView insertSubview:childComponentView atIndex:index];
  if (![childComponentView conformsToProtocol:@protocol(RCTCustomPullToRefreshViewProtocol)]) {
    _contentView = childComponentView;
#if TARGET_OS_OSX // [macOS]
    if ([childComponentView isKindOfClass:[RCTViewComponentView class]]) {
      ((RCTViewComponentView *)childComponentView).invertsSubviewsVertically = _isInverted;
    }
#endif // macOS]
  }
}

- (void)unmountChildComponentView:(RCTUIView<RCTComponentViewProtocol> *)childComponentView index:(NSInteger)index // [macOS]
{
#if TARGET_OS_OSX // [macOS]
  if ([childComponentView isKindOfClass:[RCTViewComponentView class]]) {
    ((RCTViewComponentView *)childComponentView).invertsSubviewsVertically = NO;
  }
#endif // macOS]
  [childComponentView removeFromSuperview];
  if (![childComponentView conformsToProtocol:@protocol(RCTCustomPullToRefreshViewProtocol)] &&
      _contentView == childComponentView) {
    _contentView = nil;
  }
}`;
        if (!next.includes(mountOld)) {
            throw new Error('Unexpected RCTScrollViewComponentView mount shape');
        }
        next = next.replace(mountOld, mountNew);

        return next;
    },
);

// Companion state for native inverted ScrollView content (microsoft/react-native-macos#3148).
patch(
    'node_modules/react-native-macos/React/Fabric/Mounting/ComponentViews/View/RCTViewComponentView.h',
    'invertsSubviewsVertically',
    (source) => {
        if (source.includes('invertsSubviewsVertically')) {
            return source;
        }
        const anchor = `- (facebook::react::DataTransfer)dataTransferForPasteboard:(NSPasteboard *)pasteboard;
#endif // macOS]`;
        if (!source.includes(anchor)) {
            throw new Error('Unexpected RCTViewComponentView header shape');
        }
        return source.replace(
            anchor,
            `- (facebook::react::DataTransfer)dataTransferForPasteboard:(NSPasteboard *)pasteboard;

/*
 * Lays the subviews out from the bottom, for an inverted ScrollView's content. A subview's own
 * scaleY(-1), which an inverted list gives each cell, is then left off.
 */
@property (nonatomic, assign) BOOL invertsSubviewsVertically;
#endif // macOS]`,
        );
    },
);

patch(
    'node_modules/react-native-macos/React/Fabric/Mounting/ComponentViews/View/RCTViewComponentView.mm',
    'RCTInvertedSubviewsPatch',
    (source) => {
        if (source.includes('RCTInvertedSubviewsPatch')) {
            return source;
        }
        let next = source;

        const ivarOld = `  NSTrackingArea *_trackingArea;
  BOOL _allowsVibrancy;
#endif // macOS]`;
        const ivarNew = `  NSTrackingArea *_trackingArea;
  BOOL _allowsVibrancy;
  CATransform3D _requestedTransform3D;
#endif // macOS]`;
        if (!next.includes(ivarOld)) {
            throw new Error('Unexpected RCTViewComponentView ivar shape');
        }
        next = next.replace(ivarOld, ivarNew);

        const initOld = `    _allowsVibrancy = NO;
    self.mouseDownCanMoveWindow = YES;`;
        const initNew = `    _allowsVibrancy = NO;
    _requestedTransform3D = CATransform3DIdentity;
    self.mouseDownCanMoveWindow = YES;`;
        if (!next.includes(initOld)) {
            throw new Error('Unexpected RCTViewComponentView init shape');
        }
        next = next.replace(initOld, initNew);

        const moveOld = `- (void)viewDidMoveToWindow
{
  [self updateClipViewBoundsObserverIfNeeded];
  [super viewDidMoveToWindow];
}`;
        if (!next.includes(moveOld)) {
            throw new Error('Unexpected RCTViewComponentView viewDidMoveToWindow shape');
        }
        next = next.replace(
            moveOld,
            `${moveOld}

#pragma mark - Inverted ScrollView content

// RCTInvertedSubviewsPatch
// AppKit hit-tests, tracks the pointer and scrolls in view coordinates, which leave out layer
// transforms, so an inverted list can't be flipped with scaleY(-1) as on iOS. Its ScrollView lays
// the content out from the bottom instead (RCTScrollViewComponentView), and the cells' flips are
// left off. The flips stay in the props, so layout and measurement see what iOS sees.

static BOOL RCTIsVerticalFlip(CATransform3D transform)
{
  return CATransform3DEqualToTransform(transform, CATransform3DMakeScale(1, -1, 1));
}

// AppKit works out where a view's layer goes, flipped or not, when the view's frame is set.
static void RCTRelayoutLayer(RCTPlatformView *view)
{
  NSPoint origin = view.frame.origin;
  [view setFrameOrigin:NSMakePoint(origin.x + 1, origin.y)];
  [view setFrameOrigin:origin];
}

- (BOOL)isFlipped
{
  return !_invertsSubviewsVertically;
}

- (CATransform3D)transform3DForSuperview
{
  BOOL isInvertedCell = RCTIsVerticalFlip(_requestedTransform3D) &&
      [self.superview isKindOfClass:[RCTViewComponentView class]] &&
      ((RCTViewComponentView *)self.superview).invertsSubviewsVertically;
  return isInvertedCell ? CATransform3DIdentity : _requestedTransform3D;
}

- (void)applyTransform3DForSuperview
{
  if (RCTIsVerticalFlip(_requestedTransform3D)) {
    [super setTransform3D:[self transform3DForSuperview]];
  }
}

- (void)setTransform3D:(CATransform3D)transform3D
{
  _requestedTransform3D = transform3D;
  [super setTransform3D:[self transform3DForSuperview]];
}

- (void)setInvertsSubviewsVertically:(BOOL)invertsSubviewsVertically
{
  if (_invertsSubviewsVertically == invertsSubviewsVertically) {
    return;
  }
  _invertsSubviewsVertically = invertsSubviewsVertically;
  RCTRelayoutLayer(self);
  for (RCTPlatformView *subview in self.subviews) {
    if ([subview isKindOfClass:[RCTViewComponentView class]]) {
      [(RCTViewComponentView *)subview applyTransform3DForSuperview];
    }
    RCTRelayoutLayer(subview);
  }
}

- (void)viewDidMoveToSuperview
{
  [super viewDidMoveToSuperview];
  [self applyTransform3DForSuperview];
}`,
        );
        return next;
    },
);

// Bridgeless macOS has RCTNativeAnimatedTurboModule linked, but the upstream selector only
// picks it for iOS. Without the turbo module, Animated's native driver uses the legacy
// RCTNativeAnimatedModule — which documents itself as incompatible with bridgeless — so native
// animations silently never start. That made our shimmer fall back to JS/Fabric work or freeze.
patch(
    'node_modules/react-native-macos/Libraries/Animated/shouldUseTurboAnimatedModule.js',
    'macos-bridgeless-turbo-animated',
    (source) => {
        const marker = 'macos-bridgeless-turbo-animated';
        const patchedLine = "return (Platform.OS === 'ios' || Platform.OS === 'macos') && global.RN$Bridgeless === true;";
        const originalLine = "return Platform.OS === 'ios' && global.RN$Bridgeless === true;";
        const insert = `    // ${marker}: macOS bridgeless uses RCTNativeAnimatedTurboModule too.\n    ${patchedLine}`;
        if (source.includes(marker)) {
            return source;
        }
        if (source.includes(originalLine)) {
            return source.replace(originalLine, insert);
        }
        if (source.includes(patchedLine)) {
            return source.replace(patchedLine, insert);
        }
        throw new Error('Unexpected shouldUseTurboAnimatedModule shape');
    },
);

// ---------------------------------------------------------------------------
// Incremental native builds: keep generated file mtimes stable and stop
// redundant script phases from invalidating the build graph.
// ---------------------------------------------------------------------------

// Codegen runs in one Node process and rewrites every generated header/source with
// `fs.writeFileSync`. Touching unchanged headers forces Xcode to recompile every pod that
// includes the ReactCodegen headers. Skip writes whose contents are identical.
patch(
    'node_modules/react-native-macos/scripts/generate-codegen-artifacts.js',
    'happy:incremental-codegen-writes',
    (source) => {
        const marker = 'happy:incremental-codegen-writes';
        if (source.includes(marker)) {
            return source;
        }
        const anchor = "'use strict';\n\nconst executor = require('./codegen/generate-artifacts-executor');";
        if (!source.includes(anchor)) {
            throw new Error('Unexpected generate-codegen-artifacts.js shape');
        }
        const injected = `'use strict';

// ${marker}: preserve mtimes of unchanged generated files so Xcode's incremental
// build does not recompile every pod after codegen reruns.
const __happyFs = require('fs');
const __happyWriteFileSync = __happyFs.writeFileSync;
__happyFs.writeFileSync = function (file, data, options) {
  try {
    const current = __happyFs.readFileSync(file);
    const encoding = typeof options === 'string' ? options : options && options.encoding;
    const next = typeof data === 'string' ? Buffer.from(data, encoding || 'utf8') : Buffer.from(data);
    if (current.equals(next)) {
      return;
    }
  } catch (error) {
    // Missing or unreadable destination: fall through to the real write.
  }
  return __happyWriteFileSync.call(this, file, data, options);
};

const executor = require('./codegen/generate-artifacts-executor');`;
        return source.replace(anchor, injected);
    },
);

// Per-library native code generation writes into a temp dir and copies it over the output
// tree with fs.cpSync, which overwrites every file even when byte-identical.
patch(
    'node_modules/react-native-macos/scripts/codegen/generate-artifacts-executor/generateNativeCode.js',
    'happy:incremental-codegen-copy',
    (source) => {
        const marker = 'happy:incremental-codegen-copy';
        if (source.includes(marker)) {
            return source;
        }
        const callAnchor = '  fs.cpSync(tmpOutputDir, outputDir, {recursive: true});';
        const exportAnchor = 'module.exports = {\n  generateNativeCode,';
        if (!source.includes(callAnchor) || !source.includes(exportAnchor)) {
            throw new Error('Unexpected generateNativeCode.js shape');
        }
        const helper = `// ${marker}: copy only files whose contents changed, preserving mtimes.
function copyTreeIfChanged(sourceDir, targetDir) {
  fs.mkdirSync(targetDir, {recursive: true});
  for (const entry of fs.readdirSync(sourceDir, {withFileTypes: true})) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeIfChanged(sourcePath, targetPath);
    } else if (entry.isFile()) {
      const next = fs.readFileSync(sourcePath);
      let current = null;
      try {
        current = fs.readFileSync(targetPath);
      } catch (error) {
        // Missing destination: write it below.
      }
      if (current && current.equals(next)) {
        continue;
      }
      fs.writeFileSync(targetPath, next);
    } else {
      fs.cpSync(sourcePath, targetPath, {recursive: true});
    }
  }
}

`;
        return source
            .replace(callAnchor, `  // ${marker}: skip rewriting unchanged files.\n  copyTreeIfChanged(tmpOutputDir, outputDir);`)
            .replace(exportAnchor, `${helper}${exportAnchor}`);
    },
);

// EXConstants rewrites app.config on every build; an unchanged file should keep its mtime so
// the Copy Pods Resources phase and app signing stay up to date.
patch(
    'node_modules/expo-constants/scripts/build/getAppConfig.js',
    'happy:skip-unchanged-app-config',
    (source) => {
        const marker = 'happy:skip-unchanged-app-config';
        if (source.includes(marker)) {
            return source;
        }
        const anchor = "fs_1.default.writeFileSync(path_1.default.join(destinationDir, 'app.config'), JSON.stringify(exp));";
        if (!source.includes(anchor)) {
            throw new Error('Unexpected getAppConfig.js shape');
        }
        return source.replace(
            anchor,
            `// ${marker}: avoid bumping app.config mtime when the config did not change.
const __happyAppConfigPath = path_1.default.join(destinationDir, 'app.config');
const __happyAppConfigContent = JSON.stringify(exp);
let __happyAppConfigCurrent = null;
try {
    __happyAppConfigCurrent = fs_1.default.readFileSync(__happyAppConfigPath, 'utf8');
}
catch (error) {
    // Missing output: write it below.
}
if (__happyAppConfigCurrent !== __happyAppConfigContent) {
    fs_1.default.writeFileSync(__happyAppConfigPath, __happyAppConfigContent);
}`,
        );
    },
);

// Expo's configure-project phase regenerates ExpoModulesProvider.swift on every build. Keep
// the file's mtime when the generated content is unchanged so Swift doesn't recompile/link.
patch(
    'node_modules/expo-modules-autolinking/build/platforms/apple/apple.js',
    'happy:skip-unchanged-modules-provider',
    (source) => {
        const marker = 'happy:skip-unchanged-modules-provider';
        if (source.includes(marker)) {
            return source;
        }
        const anchor = `    await fs_1.default.promises.mkdir(parentPath, { recursive: true });
    await fs_1.default.promises.writeFile(targetPath, generatedFileContent, 'utf8');`;
        if (!source.includes(anchor)) {
            throw new Error('Unexpected apple.js modules provider shape');
        }
        return source.replace(
            anchor,
            `    await fs_1.default.promises.mkdir(parentPath, { recursive: true });
    // ${marker}: avoid touching the provider file when its content is unchanged.
    let __happyExistingProvider = null;
    try {
        __happyExistingProvider = await fs_1.default.promises.readFile(targetPath, 'utf8');
    }
    catch (error) {
        // Missing provider: write it below.
    }
    if (__happyExistingProvider !== generatedFileContent) {
        await fs_1.default.promises.writeFile(targetPath, generatedFileContent, 'utf8');
    }`,
        );
    },
);

// Expo's project integrator marks its configure-project phase always-out-of-date. It already
// declares input_files and output_files, so let Xcode's dependency analysis skip it when the
// inputs (including the regenerated support script) and provider are unchanged.
patch(
    'node_modules/expo-modules-autolinking/scripts/ios/project_integrator.rb',
    'happy:incremental-expo-configure-phase',
    (source) => {
        const marker = 'happy:incremental-expo-configure-phase';
        if (source.includes(marker)) {
            return source;
        }
        const anchor = `      # Force the build phase script to run on each build (including incremental builds)
      xcode_build_script.always_out_of_date = '1'`;
        if (!source.includes(anchor)) {
            throw new Error('Unexpected Expo project_integrator.rb shape');
        }
        return source.replace(
            anchor,
            `      # ${marker}: use Xcode's dependency analysis with the declared inputs/output
      # instead of rerunning the provider generator on every build.
      xcode_build_script.always_out_of_date = nil`,
        );
    },
);

// EnrichedMarkdown's RaTeX phases run on every build and touch build outputs even when there
// is nothing to do. Guard the modulemap edit and mark both phases as intentionally
// always-out-of-date so Xcode stops warning about missing outputs.
patch(
    'node_modules/react-native-enriched-markdown/ReactNativeEnrichedMarkdown.podspec',
    'happy:incremental-rattex-script-phases',
    (source) => {
        const marker = 'happy:incremental-rattex-script-phases';
        if (source.includes(marker)) {
            return source;
        }
        const lines = source.split('\n');
        const sedLine = lines.findIndex((line) => line.includes("sed -i '' -E '/^(framework )?module RaTeXFFI "));
        if (sedLine === -1) {
            throw new Error('Unexpected RaTeX modulemap script shape');
        }
        const indent = lines[sedLine].match(/^\s*/)[0];
        lines.splice(
            sedLine,
            1,
            `${indent}if grep -q -E '^(framework )?module RaTeXFFI ' "$MODULEMAP"; then`,
            `${indent}  sed -i '' -E '/^(framework )?module RaTeXFFI /,/^\\}/d' "$MODULEMAP"`,
            `${indent}fi`,
        );
        let next = `# ${marker}\n${lines.join('\n')}`;
        for (const name of ['Fix RaTeXFFI Module Redefinition', 'Dedupe RaTeX XCFramework Signature']) {
            const nameLine = `name: '${name}',`;
            if (!next.includes(nameLine)) {
                throw new Error(`Missing RaTeX script phase: ${name}`);
            }
            next = next.replace(nameLine, `${nameLine}\n        always_out_of_date: '1',`);
        }
        return next;
    },
);

// Hermes's prebuilt-tarball phase invokes node + yargs on every build just to compare the
// current configuration with .last_build_configuration. Short-circuit in shell before paying
// for node startup, and mark the phase as intentionally always-out-of-date to silence Xcode.
patch(
    'node_modules/react-native-macos/sdks/hermes-engine/hermes-engine.podspec',
    'happy:incremental-hermes-phase',
    (source) => {
        const marker = 'happy:incremental-hermes-phase';
        if (source.includes(marker)) {
            return source;
        }
        const scriptAnchor = `        if echo $GCC_PREPROCESSOR_DEFINITIONS | grep -q "DEBUG=1"; then
          CONFIG="Debug"
        fi

        "$NODE_BINARY" "$REACT_NATIVE_PATH/sdks/hermes-engine/utils/replace_hermes_version.js" -c "$CONFIG" -r "#{version}" -p "$PODS_ROOT"`;
        const phaseAnchor = `        :name => "[Hermes] Replace Hermes for the right configuration, if needed",
        :execution_position => :before_compile,`;
        if (!source.includes(scriptAnchor) || !source.includes(phaseAnchor)) {
            throw new Error('Unexpected hermes-engine.podspec shape');
        }
        return source
            .replace(
                phaseAnchor,
                `        :name => "[Hermes] Replace Hermes for the right configuration, if needed",
        :execution_position => :before_compile,
        # ${marker}: always runs, but the shell guard below exits before node for matching builds.
        :always_out_of_date => '1',`,
            )
            .replace(
                scriptAnchor,
                `        if echo $GCC_PREPROCESSOR_DEFINITIONS | grep -q "DEBUG=1"; then
          CONFIG="Debug"
        fi

        # ${marker}: mirror replace_hermes_version.js's same-config check without spawning node.
        if [ -f "$PODS_ROOT/.last_build_configuration" ]; then
          if [ "$(cat "$PODS_ROOT/.last_build_configuration")" = "$CONFIG" ]; then
            echo "Hermes already configured for $CONFIG"
            exit 0
          fi
        elif [ "$CONFIG" = "Debug" ]; then
          echo "Hermes already configured for Debug"
          exit 0
        fi

        "$NODE_BINARY" "$REACT_NATIVE_PATH/sdks/hermes-engine/utils/replace_hermes_version.js" -c "$CONFIG" -r "#{version}" -p "$PODS_ROOT"`,
            );
    },
);

// The FBReactNativeSpec check is a one-time presence check. Give it an output stamp and let
// dependency analysis skip it once it has passed instead of running on every build.
patch(
    'node_modules/react-native-macos/React/React-RCTFBReactNativeSpec.podspec',
    'happy:incremental-fb-spec-check',
    (source) => {
        const marker = 'happy:incremental-fb-spec-check';
        if (source.includes(marker)) {
            return source;
        }
        const oldPhase = `    {
      :name => '[RN]Check FBReactNativeSpec',
      :execution_position => :before_compile,
      :always_out_of_date => '1',
      :script => <<-EOS
echo "Checking whether Codegen has run..."
fbReactNativeSpecPath="$REACT_NATIVE_PATH/React/FBReactNativeSpec"

if [[ ! -d "$fbReactNativeSpecPath" ]]; then
  echo 'error: Codegen did not run properly in your project. Please reinstall cocoapods with \`bundle exec pod install\`.'
  exit 1
fi
      EOS
    }`;
        if (!source.includes(oldPhase)) {
            throw new Error('Unexpected React-RCTFBReactNativeSpec.podspec shape');
        }
        return source.replace(
            oldPhase,
            `    {
      # ${marker}: put the check in an output stamp so it only runs when missing.
      :name => '[RN]Check FBReactNativeSpec',
      :execution_position => :before_compile,
      :output_files => ["\${DERIVED_FILE_DIR}/fb-react-native-spec.ok"],
      :script => <<-EOS
echo "Checking whether Codegen has run..."
fbReactNativeSpecPath="$REACT_NATIVE_PATH/React/FBReactNativeSpec"

if [[ ! -d "$fbReactNativeSpecPath" ]]; then
  echo 'error: Codegen did not run properly in your project. Please reinstall cocoapods with \`bundle exec pod install\`.'
  exit 1
fi
mkdir -p "$DERIVED_FILE_DIR"
touch "$DERIVED_FILE_DIR/fb-react-native-spec.ok"
      EOS
    }`,
        );
    },
);

const unistylesMacSource = path.join(root, 'patches', 'unistyles', 'NativePlatform+macos.swift');
const unistylesMacTarget = path.join(root, 'node_modules', 'react-native-unistyles', 'ios', 'NativePlatform+macos.swift');
fs.copyFileSync(unistylesMacSource, unistylesMacTarget);
console.log('[patches] installed Unistyles macOS NativePlatform');

console.log('[patches] done');
