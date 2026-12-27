import { t, type TranslationKey } from '@/text';

/** Bridge the typed UI translator and the Happy Harness tool semantics' string keys. */
export function toolTranslate(key: string, params?: Record<string, any>): string {
    return t(key as TranslationKey, params as never);
}
