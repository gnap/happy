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
// Put the cache in Application Support too.
patch(
    'node_modules/expo-sqlite/ios/SQLiteModule.swift',
    'applicationSupportDirectory',
    (source) => {
        if (source.includes('applicationSupportDirectory')) {
            return source;
        }
        const block = `      #if os(tvOS)
      return appContext?.config.cacheDirectory?.appendingPathComponent("SQLite").standardized.path
      #else
      return appContext?.config.documentDirectory?.appendingPathComponent("SQLite").standardized.path
      #endif`;
        if (!source.includes(block)) {
            throw new Error('Unexpected expo-sqlite defaultDatabaseDirectory shape');
        }
        return source.replace(
            block,
            `      #if os(macOS)
      let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
      let directory = support.appendingPathComponent("HappyMac").appendingPathComponent("SQLite")
      try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      return directory.standardized.path
      #elseif os(tvOS)
      return appContext?.config.cacheDirectory?.appendingPathComponent("SQLite").standardized.path
      #else
      return appContext?.config.documentDirectory?.appendingPathComponent("SQLite").standardized.path
      #endif`,
        );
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
// beside secure-store.json, where the app always has access.
patch(
    'node_modules/react-native-mmkv/ios/MmkvPlatformContextModule.mm',
    'NSApplicationSupportDirectory',
    (source) => {
        if (source.includes('NSApplicationSupportDirectory')) {
            return source;
        }
        const block = `#if TARGET_OS_TV
  NSArray* paths = NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES);
#else
  NSArray* paths = NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES);
#endif`;
        if (!source.includes(block)) {
            throw new Error('Unexpected react-native-mmkv platform context shape');
        }
        return source.replace(
            block,
            `#if TARGET_OS_OSX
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
#endif`,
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

const unistylesMacSource = path.join(root, 'patches', 'unistyles', 'NativePlatform+macos.swift');
const unistylesMacTarget = path.join(root, 'node_modules', 'react-native-unistyles', 'ios', 'NativePlatform+macos.swift');
fs.copyFileSync(unistylesMacSource, unistylesMacTarget);
console.log('[patches] installed Unistyles macOS NativePlatform');

console.log('[patches] done');
