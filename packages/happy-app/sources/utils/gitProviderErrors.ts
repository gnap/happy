import { t } from '@/text';
import { GitProviderApiError } from '@/sync/gitProviders/types';

/** Localized message for a provider API failure, shared by the provider settings screens. */
export function gitProviderErrorMessage(error: unknown): string {
    if (error instanceof GitProviderApiError) {
        if (error.status === 401 || error.status === 403) return t('gitProviders.authFailed');
        if (error.status === 422 || /already|duplicate|exists/i.test(error.message)) {
            return t('gitProviders.duplicateKey');
        }
        return `${t('gitProviders.requestFailed')} (${error.status})`;
    }
    if (error instanceof Error) return error.message;
    return t('gitProviders.requestFailed');
}
