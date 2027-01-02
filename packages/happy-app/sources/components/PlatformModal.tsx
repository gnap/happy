import * as React from 'react';
import { Modal as RNModal, Platform } from 'react-native';
import { OverlayPortal } from './OverlayPortal';

type ModalProps = React.ComponentProps<typeof RNModal>;

/**
 * `Modal` is not implemented by react-native-macos' new architecture: mounting
 * `RCTModalHostView` throws `Exception in HostFunction: <unknown>`. On macOS we
 * render the same content in the root overlay host instead; every other
 * platform keeps the native modal.
 */
export function Modal(props: ModalProps) {
    if (Platform.OS === 'macos') {
        if (!props.visible) {
            return null;
        }
        return <OverlayPortal>{props.children}</OverlayPortal>;
    }
    return <RNModal {...props} />;
}
