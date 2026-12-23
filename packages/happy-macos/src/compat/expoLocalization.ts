import React from 'react';

function currentLocaleTag(): string {
    try {
        const locale = Intl.DateTimeFormat().resolvedOptions().locale;
        if (locale) return locale;
    } catch {}
    try {
        const nav = (globalThis as any).navigator?.language;
        if (typeof nav === 'string' && nav.length > 0) return nav;
    } catch {}
    return 'en-US';
}

function parseLocale(tag: string) {
    const parts = tag.replace('_', '-').split('-');
    const languageCode = parts[0] || 'en';
    let languageScriptCode: string | null = null;
    let regionCode: string | null = null;
    for (const part of parts.slice(1)) {
        if (/^[A-Za-z]{4}$/.test(part)) {
            languageScriptCode = part[0].toUpperCase() + part.slice(1).toLowerCase();
        } else if (/^[A-Za-z]{2}$/.test(part) || /^\d{3}$/.test(part)) {
            regionCode = part.toUpperCase();
        }
    }
    return {
        languageTag: tag,
        languageCode,
        languageScriptCode,
        regionCode,
        languageId: tag,
        textDirection: 'ltr' as const,
        digitGroupingSeparator: ',',
        decimalSeparator: '.',
        measurementSystem: 'metric' as const,
        currencyCode: 'USD',
        currencySymbol: '$',
        temperatureUnit: 'celsius' as const,
    };
}

export function getLocales() {
    return [parseLocale(currentLocaleTag())];
}

export function useLocales() {
    return React.useMemo(() => getLocales(), []);
}

export function getCalendars() {
    return [
        {
            calendar: 'gregorian',
            timeZone: (() => {
                try {
                    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
                } catch {
                    return 'UTC';
                }
            })(),
            uses24hourClock: false,
            firstWeekday: 1,
        },
    ];
}

export function useCalendars() {
    return React.useMemo(() => getCalendars(), []);
}

export const isoCurrencyCodes = ['USD', 'EUR', 'CNY', 'JPY', 'GBP'];
