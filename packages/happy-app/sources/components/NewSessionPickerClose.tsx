import * as React from 'react';
import { Pressable } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';

/**
 * The way back from a new-session picker.
 *
 * The pickers are pushed from the composer dialog. iOS presents the push as a sheet over the
 * dialog, and a sheet has no navigation back button of its own; the sheet needs a visible close
 * or its only exit is the swipe gesture. The control is also the back arrow when the old
 * profile-first wizard pushes the same screen.
 */
export const NewSessionPickerClose = React.memo(function NewSessionPickerClose() {
    const router = useRouter();
    const { theme } = useUnistyles();
    return (
        <Pressable
            testID="new-session-picker-close"
            onPress={() => router.back()}
            hitSlop={12}
            style={{ paddingHorizontal: 8, paddingVertical: 4 }}
            accessibilityRole="button"
            accessibilityLabel={t('common.back')}
        >
            <Ionicons name="chevron-back" size={24} color={theme.colors.header.tint} />
        </Pressable>
    );
});
