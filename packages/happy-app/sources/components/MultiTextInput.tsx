import * as React from 'react';
import { TextInput, Platform, View, NativeSyntheticEvent, TextInputKeyPressEventData, TextInputSelectionChangeEventData } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';

export type SupportedKey = 'Enter' | 'Escape' | 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Tab';

export interface KeyPressEvent {
    key: SupportedKey;
    shiftKey: boolean;
}

export type OnKeyPressCallback = (event: KeyPressEvent) => boolean;

export interface TextInputState {
    text: string;
    selection: {
        start: number;
        end: number;
    };
}

export interface MultiTextInputHandle {
    setTextAndSelection: (text: string, selection: { start: number; end: number }) => void;
    focus: () => void;
    blur: () => void;
}

interface MultiTextInputProps {
    value: string;
    onChangeText: (text: string) => void;
    placeholder?: string;
    maxHeight?: number;
    paddingTop?: number;
    paddingBottom?: number;
    paddingLeft?: number;
    paddingRight?: number;
    onKeyPress?: OnKeyPressCallback;
    onSelectionChange?: (selection: { start: number; end: number }) => void;
    onStateChange?: (state: TextInputState) => void;
    onFocusChange?: (focused: boolean) => void;
    /** Stable anchor for native UI flows; the placeholder is localized. */
    testID?: string;
}

export const MultiTextInput = React.forwardRef<MultiTextInputHandle, MultiTextInputProps>((props, ref) => {
    /**
     * The native text height, and its reset when the text is emptied from above.
     *
     * iOS does not recompute a multiline TextInput's intrinsic height when `value` is set to ''
     * programmatically (a send, a draft restore): the box keeps the height it had for the text
     * that is no longer there — measured on a device as 149pt for an empty box. Setting the
     * height explicitly while there is text, and dropping back to the intrinsic height once it is
     * empty, is what makes the composer shrink on send.
     */
    const [contentHeight, setContentHeight] = React.useState<number | undefined>(undefined);
    /** The height an empty composer has on this device, measured rather than assumed. */
    const [emptyHeight, setEmptyHeight] = React.useState<number | undefined>(undefined);
    const {
        value,
        onChangeText,
        placeholder,
        maxHeight = 120,
        onKeyPress,
        onSelectionChange,
        onStateChange,
        onFocusChange,
        testID
    } = props;

    const { theme } = useUnistyles();
    // Track latest selection in a ref
    const selectionRef = React.useRef({ start: 0, end: 0 });
    const inputRef = React.useRef<TextInput>(null);

    const handleKeyPress = React.useCallback((e: NativeSyntheticEvent<TextInputKeyPressEventData>) => {
        if (!onKeyPress) return;

        const nativeEvent = e.nativeEvent;
        const key = nativeEvent.key;

        // macOS delivers Enter through onKeyDown so the native newline insertion
        // can be blocked; ignore the synthetic keyPress emitted by newline text changes.
        if (Platform.OS === 'macos' && key === 'Enter') {
            return;
        }
        
        // Map native key names to our normalized format
        let normalizedKey: SupportedKey | null = null;
        
        switch (key) {
            case 'Enter':
                normalizedKey = 'Enter';
                break;
            case 'Escape':
                normalizedKey = 'Escape';
                break;
            case 'ArrowUp':
            case 'Up': // iOS may use different names
                normalizedKey = 'ArrowUp';
                break;
            case 'ArrowDown':
            case 'Down':
                normalizedKey = 'ArrowDown';
                break;
            case 'ArrowLeft':
            case 'Left':
                normalizedKey = 'ArrowLeft';
                break;
            case 'ArrowRight':
            case 'Right':
                normalizedKey = 'ArrowRight';
                break;
            case 'Tab':
                normalizedKey = 'Tab';
                break;
        }

        if (normalizedKey) {
            const keyEvent: KeyPressEvent = {
                key: normalizedKey,
                shiftKey: (nativeEvent as any).shiftKey || false
            };
            
            const handled = onKeyPress(keyEvent);
            if (handled) {
                e.preventDefault();
            }
        }
    }, [onKeyPress]);

    const handleTextChange = React.useCallback((text: string) => {
        // When text changes, assume cursor moves to end
        const selection = { start: text.length, end: text.length };
        selectionRef.current = selection;
        
        console.log('📝 MultiTextInput.native: Text changed:', JSON.stringify({ text, selection }));
        
        onChangeText(text);
        
        if (onStateChange) {
            onStateChange({ text, selection });
        }
        if (onSelectionChange) {
            onSelectionChange(selection);
        }
    }, [onChangeText, onStateChange, onSelectionChange]);

    const handleSelectionChange = React.useCallback((e: NativeSyntheticEvent<TextInputSelectionChangeEventData>) => {
        if (e.nativeEvent.selection) {
            const { start, end } = e.nativeEvent.selection;
            const selection = { start, end };
            
            // Only update if selection actually changed
            if (selection.start !== selectionRef.current.start || selection.end !== selectionRef.current.end) {
                selectionRef.current = selection;
                console.log('📍 MultiTextInput.native: Selection changed:', JSON.stringify(selection));
                
                if (onSelectionChange) {
                    onSelectionChange(selection);
                }
                if (onStateChange) {
                    onStateChange({ text: value, selection });
                }
            }
        }
    }, [value, onSelectionChange, onStateChange]);

    // macOS: block the native Enter newline first, then let the composer decide
    // between submit/suggestion and an explicit newline insert.
    const handleMacKeyDown = React.useCallback((e: any) => {
        const nativeEvent = e?.nativeEvent;
        if (!nativeEvent || nativeEvent.key !== 'Enter') return;
        if (nativeEvent.shiftKey || nativeEvent.altKey || nativeEvent.ctrlKey || nativeEvent.metaKey) return;
        if (!onKeyPress) return;
        const handled = onKeyPress({ key: 'Enter', shiftKey: false });
        if (handled) return;
        const selection = selectionRef.current;
        const start = Math.max(0, Math.min(selection.start, value.length));
        const end = Math.max(start, Math.min(selection.end, value.length));
        const nextText = value.slice(0, start) + '\n' + value.slice(end);
        const nextSelection = { start: start + 1, end: start + 1 };
        selectionRef.current = nextSelection;
        inputRef.current?.setNativeProps({ text: nextText, selection: nextSelection });
        onChangeText(nextText);
        onStateChange?.({ text: nextText, selection: nextSelection });
        onSelectionChange?.(nextSelection);
    }, [onKeyPress, value, onChangeText, onStateChange, onSelectionChange]);

    const macKeyDownProps: any = Platform.OS === 'macos'
        ? { keyDownEvents: [{ key: 'Enter' }], onKeyDown: handleMacKeyDown }
        : {};

    // Imperative handle for direct control
    React.useImperativeHandle(ref, () => ({
        setTextAndSelection: (text: string, selection: { start: number; end: number }) => {
            console.log('🎯 MultiTextInput.native: setTextAndSelection:', JSON.stringify({ text, selection }));
            
            if (inputRef.current) {
                // Use setNativeProps for direct manipulation
                inputRef.current.setNativeProps({
                    text: text,
                    selection: selection
                });
                
                // Update our ref
                selectionRef.current = selection;
                
                // Notify through callbacks
                onChangeText(text);
                if (onStateChange) {
                    onStateChange({ text, selection });
                }
                if (onSelectionChange) {
                    onSelectionChange(selection);
                }
            }
        },
        focus: () => {
            inputRef.current?.focus();
        },
        blur: () => {
            inputRef.current?.blur();
        }
    }), [onChangeText, onStateChange, onSelectionChange]);

    return (
        <View style={{ width: '100%' }}>
            <TextInput
                ref={inputRef}
                testID={testID}
                style={{
                    width: '100%',
                    fontSize: 16,
                    maxHeight,
                    // Always an explicit height: removing it leaves iOS on the height it laid out
                    // for text that is already gone (measured: 203pt of content for an empty value).
                    ...(props.value.length === 0
                        ? (emptyHeight !== undefined ? { height: emptyHeight } : {})
                        : (contentHeight !== undefined ? { height: contentHeight } : {})),
                    color: theme.colors.input.text,
                    textAlignVertical: 'top',
                    padding:0,
                    paddingTop: props.paddingTop,
                    paddingBottom: props.paddingBottom,
                    paddingLeft: props.paddingLeft,
                    paddingRight: props.paddingRight,
                    ...Typography.default(),
                }}
                placeholder={placeholder}
                placeholderTextColor={theme.colors.input.placeholder}
                value={value}
                onChangeText={handleTextChange}
                onFocus={() => onFocusChange?.(true)}
                onBlur={() => onFocusChange?.(false)}
                onKeyPress={handleKeyPress}
                {...macKeyDownProps}
                onSelectionChange={handleSelectionChange}
                multiline={true}
                autoCapitalize="sentences"
                autoCorrect={true}
                keyboardType="default"
                returnKeyType="default"
                autoComplete="off"
                textContentType="none"
                submitBehavior="newline"
                onContentSizeChange={(e) => {
                    const measured = Math.ceil(e.nativeEvent.contentSize.height);
                    if (value.length === 0) {
                        setEmptyHeight(measured);
                        setContentHeight(undefined);
                    } else {
                        setContentHeight(Math.min(maxHeight, measured));
                    }
                }}
            />
        </View>
    );
});

MultiTextInput.displayName = 'MultiTextInput';