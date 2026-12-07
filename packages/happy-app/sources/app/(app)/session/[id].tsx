import * as React from 'react';
import { useLocalSearchParams } from "expo-router";
import { SessionView } from '@/-session/SessionView';
import { useLocalSetting } from '@/sync/storage';
import { log } from '@/log';

/**
 * Dev-only whole-screen commit timing. The chat list has its own profiler; this one catches the
 * header, composer and inspector mounts that happen in the same commit, which is where a route
 * transition's long JS block can hide.
 */
const sessionProfilerOnRender: React.ProfilerOnRenderCallback = (_id, phase, actualDuration, baseDuration) => {
    if (actualDuration >= 25) {
        log.log(`🔥 session commit ${phase} actual=${Math.round(actualDuration)}ms base=${Math.round(baseDuration)}ms`);
    }
};

export default React.memo(() => {
    const { id } = useLocalSearchParams<{ id: string }>();
    const perfFrameProbe = useLocalSetting('perfFrameProbe');
    const view = <SessionView id={id!} />;
    return perfFrameProbe && __DEV__
        ? <React.Profiler id="session-screen" onRender={sessionProfilerOnRender}>{view}</React.Profiler>
        : view;
});
