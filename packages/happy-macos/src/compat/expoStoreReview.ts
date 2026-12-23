export async function isAvailableAsync(): Promise<boolean> {
    return false;
}

export async function requestReview(): Promise<void> {}

export async function hasAction(): Promise<boolean> {
    return false;
}

export const StoreReview = { isAvailableAsync, requestReview, hasAction };
