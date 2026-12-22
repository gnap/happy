import React from 'react';
import { ItemList } from '@/components/ItemList';
import { UsageOverviewView } from '@/components/usage/UsageOverviewView';
import type { UsageActivityDayModel, UsageOverviewModel } from '@/components/usage/usageModel';

function pad(value: number): string {
    return String(value).padStart(2, '0');
}

function dayString(date: Date): string {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function buildDays(nowMs: number, days: number, seed: number): UsageActivityDayModel[] {
    const end = new Date(nowMs);
    end.setHours(12, 0, 0, 0);
    const result: UsageActivityDayModel[] = [];
    for (let i = days - 1; i >= 0; i -= 1) {
        const date = new Date(end);
        date.setDate(end.getDate() - i);
        const weekday = date.getDay();
        const weekend = weekday === 0 || weekday === 6;
        const value = (Math.sin((i + seed) * 1.37) + 1) / 2;
        const active = i === 0 || Math.cos((i + seed) * 0.41) > (weekend ? 0.15 : -0.78);
        const tokens = active ? Math.round(120_000 + value * value * 700_000 + (i % 11) * 25_000) : 0;
        result.push({ date: dayString(date), tokens });
    }
    return result;
}

const NOW = new Date(2026, 11, 22, 15, 30, 0).getTime();

const FIXTURE: UsageOverviewModel = (() => {
    const activityDays = buildDays(NOW, 365, 7);
    const activityTokens = activityDays.reduce((sum, day) => sum + day.tokens, 0);
    const codexStrip = buildDays(NOW, 30, 17);
    const codexTokens = codexStrip.reduce((sum, day) => sum + day.tokens, 0);
    return {
        activity: { days: activityDays, tokens: activityTokens },
        vendors: [
            {
                id: 'codex',
                name: 'Codex',
                accounts: [
                    {
                        id: 'codex:work',
                        profileId: 'work',
                        name: 'Codex Work',
                        accountName: 'work@example.com',
                        planName: 'Pro Max',
                        harness: 'codex',
                        windows: [
                            {
                                id: 'primary',
                                kind: 'week',
                                usedPercent: 40,
                                left: 60,
                                resetsAt: NOW + 3 * 24 * 60 * 60 * 1000 + 4 * 60 * 60 * 1000,
                                windowDurationMins: 10080,
                                blocking: false,
                            },
                        ],
                        strip: codexStrip,
                        tokens: codexTokens,
                        refreshedAt: NOW - 25_000,
                    },
                ],
            },
            {
                id: 'claude',
                name: 'Claude',
                accounts: [
                    {
                        id: 'claude:anthropic',
                        profileId: 'anthropic',
                        name: 'Claude Work',
                        accountName: 'work@example.com',
                        planName: 'Max',
                        harness: 'claude',
                        windows: [
                            {
                                id: 'weekly',
                                kind: 'week',
                                usedPercent: 28,
                                left: 72,
                                resetsAt: NOW + 4 * 24 * 60 * 60 * 1000 + 2 * 60 * 60 * 1000,
                                windowDurationMins: 10080,
                                blocking: false,
                            },
                            {
                                id: 'five-hour',
                                kind: 'session',
                                usedPercent: 15,
                                left: 85,
                                resetsAt: NOW + 3 * 60 * 60 * 1000,
                                windowDurationMins: 300,
                                blocking: false,
                            },
                            {
                                id: 'fable-weekly',
                                kind: 'week',
                                label: 'Fable',
                                usedPercent: 8,
                                left: 92,
                                resetsAt: NOW + 5 * 24 * 60 * 60 * 1000,
                                windowDurationMins: 10080,
                                blocking: false,
                            },
                        ],
                        tokens: 0,
                        refreshedAt: NOW - 70_000,
                    },
                ],
            },
            {
                id: 'agy',
                name: 'Antigravity',
                accounts: [
                    {
                        id: 'agy:personal',
                        profileId: 'personal',
                        name: 'Antigravity Personal',
                        accountName: 'personal@example.com',
                        harness: 'agy',
                        windows: [
                            {
                                id: 'Gemini Models:gemini-weekly',
                                kind: 'week',
                                scope: 'Gemini Models',
                                usedPercent: 12.2,
                                left: 88,
                                resetsAt: NOW + 6 * 24 * 60 * 60 * 1000 + 21 * 60 * 60 * 1000,
                                blocking: false,
                            },
                        ],
                        tokens: 0,
                        refreshedAt: NOW - 4 * 60 * 1000,
                    },
                ],
            },
        ],
    };
})();

export default function UsageFixtureScreen() {
    return (
        <ItemList style={{ paddingTop: 0 }}>
            <UsageOverviewView overview={FIXTURE} loading={false} now={NOW} />
        </ItemList>
    );
}
