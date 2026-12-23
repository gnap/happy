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
// inverted lists, but the Fabric ScrollView no longer does that; apply the same
// scale transforms as iOS so FlatList inversion, offset 0, and list headers/
// footers keep their documented visual positions.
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

const unistylesMacSource = path.join(root, 'patches', 'unistyles', 'NativePlatform+macos.swift');
const unistylesMacTarget = path.join(root, 'node_modules', 'react-native-unistyles', 'ios', 'NativePlatform+macos.swift');
fs.copyFileSync(unistylesMacSource, unistylesMacTarget);
console.log('[patches] installed Unistyles macOS NativePlatform');

console.log('[patches] done');
