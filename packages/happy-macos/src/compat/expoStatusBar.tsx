import React from 'react';

export function StatusBar(_props: any) {
    return null;
}

export async function setStatusBarStyle(_style?: string, _animated?: boolean): Promise<void> {}
export async function setStatusBarHidden(_hidden?: boolean, _animation?: unknown): Promise<void> {}
export async function setStatusBarBackgroundColor(_color?: string, _animated?: boolean): Promise<void> {}

export default { StatusBar, setStatusBarStyle, setStatusBarHidden, setStatusBarBackgroundColor };
