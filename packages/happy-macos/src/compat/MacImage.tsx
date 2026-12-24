import React from 'react';
import {
  Image,
  type ImageProps,
  type ImageSourcePropType,
  type StyleProp,
  type ImageStyle,
} from 'react-native';
import { requireNativeViewManager } from 'expo-modules-core';

export type MacImageContentFit = 'cover' | 'contain' | 'fill' | 'none' | 'scale-down';

export type MacImageProps = {
  source: ImageSourcePropType | { uri?: string; headers?: Record<string, string> } | string | null;
  contentFit?: MacImageContentFit;
  tintColor?: string;
  style?: StyleProp<ImageStyle>;
  placeholder?: unknown;
  transition?: number | { duration?: number; effect?: string; timing?: string } | null;
  priority?: 'low' | 'normal' | 'high';
  cachePolicy?: 'memory' | 'memory-disk' | 'disk' | 'none';
  accessibilityLabel?: string;
  testID?: string;
  onLoad?: (event: unknown) => void;
  onError?: (event: unknown) => void;
};

type NativeImageComponent = React.ComponentType<{
  source?: string | null;
  contentFit?: MacImageContentFit;
  tintColor?: string;
  transition?: number;
  style?: StyleProp<ImageStyle>;
  accessibilityLabel?: string;
  testID?: string;
  onLoad?: (event: unknown) => void;
  onError?: (event: unknown) => void;
}>;

let nativeImageComponent: NativeImageComponent | null | undefined;

function getNativeImageComponent(): NativeImageComponent | null {
  if (nativeImageComponent !== undefined) {
    return nativeImageComponent;
  }
  try {
    nativeImageComponent = requireNativeViewManager('HappyMacOSNative', 'HappyMacImage') as NativeImageComponent;
  } catch {
    nativeImageComponent = null;
  }
  return nativeImageComponent;
}

export function getMacImageImplementation(): 'native' | 'rn-image' {
  return getNativeImageComponent() ? 'native' : 'rn-image';
}

function normalizeSourceUri(source: MacImageProps['source']): string | null {
  if (!source) return null;
  if (Array.isArray(source)) {
    return normalizeSourceUri(source[0]);
  }
  if (typeof source === 'string') {
    return source;
  }
  if (typeof source === 'number') {
    const resolved = (Image as any).resolveAssetSource?.(source);
    return typeof resolved?.uri === 'string' ? resolved.uri : null;
  }
  if (typeof source === 'object' && 'uri' in source) {
    const uri = (source as { uri?: string }).uri;
    return typeof uri === 'string' && uri.length > 0 ? uri : null;
  }
  return null;
}

function normalizeSourceObject(source: MacImageProps['source']): ImageSourcePropType | null {
  if (!source) return null;
  if (Array.isArray(source)) {
    return normalizeSourceObject(source[0]);
  }
  if (typeof source === 'string') {
    return { uri: source };
  }
  if (typeof source === 'number') {
    return source;
  }
  if (typeof source === 'object' && 'uri' in source) {
    const { uri, headers } = source as { uri?: string; headers?: Record<string, string> };
    if (!uri) return null;
    return headers ? { uri, headers } : { uri };
  }
  return source as ImageSourcePropType;
}

function resizeModeFor(contentFit: MacImageContentFit | undefined): ImageProps['resizeMode'] {
  switch (contentFit) {
    case 'contain':
      return 'contain';
    case 'cover':
      return 'cover';
    case 'fill':
      return 'stretch';
    case 'none':
      return 'center';
    case 'scale-down':
      return 'contain';
    default:
      return 'cover';
  }
}

function transitionDuration(transition: MacImageProps['transition']): number | undefined {
  if (typeof transition === 'number') return transition;
  if (transition && typeof transition === 'object' && typeof transition.duration === 'number') {
    return transition.duration;
  }
  return undefined;
}

/**
 * macOS replacement for expo-image's Image. Uses the AppKit/SDWebImage view
 * from HappyMacOSNative when linked, falling back to react-native-macos core
 * Image.
 *
 * Supported: remote/data/file/bundled sources, contentFit, tintColor, fade
 * transition duration, load/error callbacks. Placeholder/thumbhash/blurhash,
 * priority and explicit cache-policy behavior are accepted but not yet mapped.
 */
export const MacImage = React.memo(function MacImage({
  source,
  contentFit = 'cover',
  tintColor,
  style,
  placeholder: _placeholder,
  transition,
  priority: _priority,
  cachePolicy: _cachePolicy,
  accessibilityLabel,
  testID,
  onLoad,
  onError,
}: MacImageProps) {
  const NativeImage = getNativeImageComponent();
  if (NativeImage) {
    return (
      <NativeImage
        source={normalizeSourceUri(source)}
        contentFit={contentFit}
        tintColor={typeof tintColor === 'string' ? tintColor : undefined}
        transition={transitionDuration(transition)}
        style={style}
        accessibilityLabel={accessibilityLabel}
        testID={testID}
        onLoad={onLoad}
        onError={onError}
      />
    );
  }

  return (
    <Image
      source={normalizeSourceObject(source) ?? undefined}
      resizeMode={resizeModeFor(contentFit)}
      tintColor={typeof tintColor === 'string' ? tintColor : undefined}
      style={style}
      accessibilityLabel={accessibilityLabel}
      testID={testID}
      onLoad={onLoad}
      onError={onError}
    />
  );
});
