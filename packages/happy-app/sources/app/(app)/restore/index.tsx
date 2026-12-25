import React, { useState, useEffect, useRef } from 'react';
import { View, Text, ScrollView, ActivityIndicator, Pressable } from 'react-native';
import { useRouter } from 'expo-router';
import { useAuth } from '@/auth/AuthContext';
import { Typography } from '@/constants/Typography';
import { encodeBase64 } from '@/encryption/base64';
import { generateAuthKeyPair, authQRStart } from '@/auth/authQRStart';
import { authQRWait } from '@/auth/authQRWait';
import { Modal } from '@/modal';
import { t } from '@/text';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { QRCode } from '@/components/qr/QRCode';

const stylesheet = StyleSheet.create((theme) => ({
    scrollView: {
        flex: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    content: {
        flexGrow: 1,
        justifyContent: 'center',
        paddingHorizontal: 32,
        paddingVertical: 24,
    },
    instruction: {
        fontSize: 17,
        lineHeight: 24,
        color: theme.colors.text,
        textAlign: 'center',
        marginBottom: 8,
        ...Typography.default(),
    },
    path: {
        fontSize: 17,
        lineHeight: 24,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginBottom: 32,
        ...Typography.default(),
    },
    qrFrame: {
        alignSelf: 'center',
        width: 284,
        height: 284,
        padding: 12,
        borderRadius: 16,
        backgroundColor: '#FFFFFF',
        alignItems: 'center',
        justifyContent: 'center',
    },
    secretAction: {
        alignSelf: 'center',
        marginTop: 32,
        paddingHorizontal: 16,
        paddingVertical: 8,
    },
    secretActionText: {
        fontSize: 17,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
}));

export default function Restore() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const auth = useAuth();
    const router = useRouter();
    const [restoreKey, setRestoreKey] = useState('');
    const [isWaitingForAuth, setIsWaitingForAuth] = useState(false);
    const [authReady, setAuthReady] = useState(false);
    const [waitingDots, setWaitingDots] = useState(0);
    const isCancelledRef = useRef(false);

    // Memoize keypair generation to prevent re-creating on re-renders
    const keypair = React.useMemo(() => generateAuthKeyPair(), []);

    // Start QR authentication when component mounts
    useEffect(() => {
        const startQRAuth = async () => {
            try {
                setIsWaitingForAuth(true);

                // Send authentication request
                const success = await authQRStart(keypair);
                if (!success) {
                    Modal.alert(t('common.error'), t('errors.authenticationFailed'));
                    setIsWaitingForAuth(false);
                    return;
                }

                setAuthReady(true);

                // Start waiting for authentication
                const credentials = await authQRWait(
                    keypair,
                    (dots) => setWaitingDots(dots),
                    () => isCancelledRef.current
                );

                if (credentials && !isCancelledRef.current) {
                    // Convert secret bytes to base64url string for login
                    const secretString = encodeBase64(credentials.secret, 'base64url');
                    await auth.login(credentials.token, secretString);
                    if (!isCancelledRef.current) {
                        // Pop both restore screens so the authenticated home is shown.
                        router.dismissAll();
                    }
                } else if (!isCancelledRef.current) {
                    Modal.alert(t('common.error'), t('errors.authenticationFailed'));
                }

            } catch (error) {
                if (!isCancelledRef.current) {
                    console.error('QR Auth error:', error);
                    Modal.alert(t('common.error'), t('errors.authenticationFailed'));
                }
            } finally {
                if (!isCancelledRef.current) {
                    setIsWaitingForAuth(false);
                    setAuthReady(false);
                }
            }
        };

        startQRAuth();

        // Cleanup function
        return () => {
            isCancelledRef.current = true;
        };
    }, [keypair]);

    return (
        <ScrollView style={styles.scrollView} contentContainerStyle={styles.content}>
            <Text style={styles.instruction}>
                {t('connect.scanWithOtherPhone')}
            </Text>
            <Text style={styles.path}>
                {`Happy › ${t('settings.title')} › ${t('settings.account')} › ${t('navigation.linkNewDevice')}`}
            </Text>
            <View testID="restore-qr" style={styles.qrFrame}>
                {authReady ? (
                    <View testID="restore-qr-code">
                        <QRCode
                            data={'happy:///account?' + encodeBase64(keypair.publicKey, 'base64url')}
                            size={260}
                            foregroundColor={'black'}
                            backgroundColor={'white'}
                        />
                    </View>
                ) : (
                    <ActivityIndicator size="small" color={theme.colors.text} />
                )}
            </View>
            <Pressable
                testID="restore-with-secret-key"
                accessibilityRole="button"
                onPress={() => router.push('/restore/manual')}
                style={styles.secretAction}
            >
                <Text style={styles.secretActionText}>{t('connect.useSecretKeyInstead')}</Text>
            </Pressable>
        </ScrollView>
    )
}
