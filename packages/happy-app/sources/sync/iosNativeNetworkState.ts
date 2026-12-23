/**
 * Pure process-lifetime state shared by code that must not import React Native
 * or Expo (for example fetchWithTimeout under Vitest). iosNativeNetwork.ts sets
 * it once at app startup; the setting itself only takes effect after restart.
 */
let applied = false;

export function setIosNativeNetworkAppliedForProcess(value: boolean): void {
    applied = value;
}

export function isIosNativeNetworkingApplied(): boolean {
    return applied;
}

export function getIosNativeNetworkTimeoutMultiplier(): number {
    return applied ? 2 : 1;
}
