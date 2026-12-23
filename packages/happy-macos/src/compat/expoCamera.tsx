import React from 'react';
import { View } from 'react-native';

type PermissionResult = {
    granted: boolean;
    canAskAgain: boolean;
    status: 'granted' | 'denied' | 'undetermined';
};

const denied: PermissionResult = { granted: false, canAskAgain: true, status: 'undetermined' };

function CameraViewImpl(props: any) {
    const { children, ...rest } = props;
    return React.createElement(View, rest, children);
}

export const CameraView = Object.assign(CameraViewImpl, {
    isModernBarcodeScannerAvailable: false,
    launchScanner: (_options?: unknown) => {},
    dismissScanner: async () => {},
    onModernBarcodeScanned: (_listener: (event: { data: string }) => void) => ({
        remove: () => {},
    }),
});

export const Camera = CameraView;

export function useCameraPermissions(): [PermissionResult, () => Promise<PermissionResult>] {
    return [denied, async () => denied];
}
