export function getDeviceType(): string {
    return 'Desktop';
}

export function getVersion(): string {
    return '1.6.2';
}

export function getBuildNumber(): string {
    return '0';
}

export function getSystemName(): string {
    return 'macOS';
}

export function getSystemVersion(): string {
    return '14.0';
}

export function isTablet(): boolean {
    return false;
}

export function isEmulatorSync(): boolean {
    return false;
}

export default {
    getDeviceType,
    getVersion,
    getBuildNumber,
    getSystemName,
    getSystemVersion,
    isTablet,
    isEmulatorSync,
};
