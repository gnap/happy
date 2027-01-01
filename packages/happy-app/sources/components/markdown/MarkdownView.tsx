import { MarkdownSpan, parseMarkdown } from './parseMarkdown';
import { parseMarkdownSpans } from './parseMarkdownSpans';
import { Link } from 'expo-router';
import * as React from 'react';
import { Pressable, ScrollView, View, Platform } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '../StyledText';
import { ExternalLink } from '../ExternalLink';
import { Typography, getDefaultFont, getMonoFont } from '@/constants/Typography';
import { SimpleSyntaxHighlighter } from '../SimpleSyntaxHighlighter';
import { Modal } from '@/modal';
import { useLocalSetting } from '@/sync/storage';
import { storeTempText } from '@/sync/persistence';
import { noteCodeBlockTouch } from './codeSelection';
import { useRouter } from 'expo-router';
import { MermaidRenderer } from './MermaidRenderer';
import { MathRenderer } from './MathRenderer';
import { SvgRenderer } from './SvgRenderer';
import { InlineMath } from './InlineMath';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import { KATEX_CSS_FULL } from './katex-css-full';
import { t } from '@/text';
import { isRunningInTauri, usesMouseTextSelection } from '@/utils/platform';
import { fileReferenceFromFileUrl, fileReferenceFromInlineCode } from './filePathSpans';
import { openExternalUrl } from '@/utils/openExternalUrl';

// Option type for callback
export type Option = {
    title: string;
};

/**
 * What a press on a file path in the text should do, when the caller has somewhere to send it.
 *
 * A context rather than a prop threaded through every block renderer: the handler belongs to the
 * message (which knows its session), while the spans are several components deep and also render
 * inside lists, headers and tables.
 */
const FilePressContext = React.createContext<((path: string, line?: number, column?: number) => void) | null>(null);

async function openMarkdownLink(url: string) {
    try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('open_external_url', { url });
    } catch (error) {
        console.error('Failed to open markdown link:', error);
        Modal.alert(t('common.error'), url);
    }
}

export const MarkdownView = React.memo((props: {
    markdown: string;
    onOptionPress?: (option: Option) => void;
    /** Called for an inline-code span that names a file, when the caller can open one. */
    onFilePress?: (path: string, line?: number, column?: number) => void;
    /** Open the Select Text screen on long press even when markdownCopyV2 is off. */
    forceTextSelection?: boolean;
    /**
     * The native client turns the user's own bubble into one long-press copy
     * target, so its words are not separately selectable; agent text keeps
     * paragraph selection.
     */
    selectable?: boolean;
    /** Size to the content instead of filling the width, e.g. for a user message bubble. */
    shrinkToContent?: boolean;
}) => {
    const { theme } = useUnistyles();
    // Inject KaTeX CSS+fonts once on web (runs on first render, before useEffect)
    if (Platform.OS === 'web' && typeof document !== 'undefined' && !document.getElementById('katex-fonts-css')) {
        const style = document.createElement('style');
        style.id = 'katex-fonts-css';
        const CDN_BASE = 'https://cdn.jsdelivr.net/npm/katex@0.17.0/dist/fonts/';
        style.textContent = KATEX_CSS_FULL.replace(/url\(fonts\/([^)]+)\)/g, `url(${CDN_BASE}$1)`);
        document.head.appendChild(style);
    }
    const blocks = React.useMemo(() => parseMarkdown(props.markdown ?? ''), [props.markdown]);
    const textColor = theme.colors.text;
    const codeBg = theme.colors.surfaceHighest;
    
    // Backwards compatibility: The original version just returned the view, wrapping the list of blocks.
    // It made each of the individual text elements selectable. When we enable the markdownCopyV2 feature,
    // we disable the selectable property on individual text segments on mobile only. Instead, the long press
    // will be handled by a wrapper Pressable. If we don't disable the selectable property, then you will see
    // the native copy modal come up at the same time as the long press handler is fired.
    //
    // Desktop pointer shells never use the touch hold menu: dragging the mouse and the native
    // context menu select text in place, regardless of the mobile copy-v2 preference.
    const mouseSelection = usesMouseTextSelection();
    const markdownCopyV2 = useLocalSetting('markdownCopyV2');
    const selectable = props.selectable === false
        ? false
        : (mouseSelection || (!markdownCopyV2 && !props.forceTextSelection));
    const router = useRouter();
    // The native macOS markdown component renders the whole message as one NSTextView,
    // which is what lets a pointer drag cross paragraph/list/code boundaries. The
    // per-block Text renderer below creates one selectable view per block, so a drag
    // stopped at each paragraph. Keep custom blocks (options/mermaid/svg/math) on the
    // renderer that knows how to draw them.
    const desktopEnrichedMarkdown = Platform.OS === 'macos'
        && props.selectable !== false
        // EnrichedMarkdown measures a paragraph at the full available width, so a user
        // bubble that must shrink-wrap its short prompt stays on the RN text renderer.
        && !props.shrinkToContent
        && blocks.every((block) => (
            block.type !== 'options'
            && block.type !== 'mermaid'
            && block.type !== 'svg'
            && block.type !== 'math'
            // The native GFM table is a separate segment view whose height is computed
            // outside Yoga; keep tables on the RN table so every row lays out at full
            // height. The native renderer cannot select across segments for tables anyway.
            && block.type !== 'table'
        ));
    const enrichedMarkdownStyle = React.useMemo(() => ({
        paragraph: { color: textColor, fontFamily: getDefaultFont(), fontSize: 16, lineHeight: 24, marginBottom: 8 },
        h1: { color: textColor, fontFamily: getDefaultFont('semiBold'), fontSize: 20, lineHeight: 26, marginTop: 12, marginBottom: 8 },
        h2: { color: textColor, fontFamily: getDefaultFont('semiBold'), fontSize: 18, lineHeight: 24, marginTop: 12, marginBottom: 8 },
        h3: { color: textColor, fontFamily: getDefaultFont('semiBold'), fontSize: 16, lineHeight: 22, marginTop: 12, marginBottom: 6 },
        h4: { color: textColor, fontFamily: getDefaultFont('semiBold'), fontSize: 16, lineHeight: 22, marginTop: 8, marginBottom: 6 },
        h5: { color: textColor, fontFamily: getDefaultFont('semiBold'), fontSize: 16, lineHeight: 22, marginTop: 8, marginBottom: 4 },
        h6: { color: textColor, fontFamily: getDefaultFont('semiBold'), fontSize: 16, lineHeight: 22, marginTop: 8, marginBottom: 4 },
        blockquote: { color: textColor, borderColor: theme.colors.divider, borderWidth: 3, gapWidth: 12, backgroundColor: 'transparent' as any },
        list: { color: textColor, fontFamily: getDefaultFont(), fontSize: 16, lineHeight: 24, markerColor: textColor, markerFontWeight: '400' },
        codeBlock: { color: textColor, fontFamily: getMonoFont(), fontSize: 14, lineHeight: 20, backgroundColor: codeBg, borderColor: theme.colors.divider, borderRadius: 8, padding: 12, marginTop: 8, marginBottom: 8 },
        code: { color: textColor, fontFamily: getMonoFont(), backgroundColor: codeBg },
        link: { color: theme.colors.textLink },
        strong: { color: textColor, fontFamily: getDefaultFont('semiBold'), fontWeight: 'normal' as const },
        em: { color: textColor, fontFamily: getDefaultFont('italic') },
        table: {
            color: textColor,
            fontFamily: getDefaultFont(),
            fontSize: 14,
            lineHeight: 20,
            borderColor: theme.colors.divider,
            headerBackgroundColor: theme.colors.surfaceHighest,
            headerTextColor: textColor,
            headerFontFamily: getDefaultFont('semiBold'),
            rowEvenBackgroundColor: 'transparent' as any,
            rowOddBackgroundColor: 'transparent' as any,
            cellPaddingHorizontal: 10,
            cellPaddingVertical: 6,
        },
    }), [textColor, codeBg, theme.colors.divider, theme.colors.surfaceHighest, theme.colors.textLink]);

    const handleLongPress = React.useCallback(() => {
        try {
            const textId = storeTempText(props.markdown);
            router.push(`/text-selection?textId=${textId}`);
        } catch (error) {
            console.error('Error storing text for selection:', error);
            Modal.alert('Error', 'Failed to open text selection. Please try again.');
        }
    }, [props.markdown, router]);
    const contentContainerStyle = props.shrinkToContent
        ? { alignSelf: 'flex-start' as const, maxWidth: '100%' as const, flexShrink: 1 }
        : { width: '100%' as const };
    const renderContent = () => {
        return (
            <FilePressContext.Provider value={props.onFilePress ?? null}>
            <View style={contentContainerStyle}>
                {blocks.map((block, index) => {
                    if (block.type === 'text') {
                        return <RenderTextBlock spans={block.content} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} textColor={textColor} codeBg={codeBg} />;
                    } else if (block.type === 'header') {
                        return <RenderHeaderBlock level={block.level} spans={block.content} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} textColor={textColor} codeBg={codeBg} />;
                    } else if (block.type === 'horizontal-rule') {
                        return <View style={style.horizontalRule} key={index} />;
                    } else if (block.type === 'list') {
                        return <RenderListBlock items={block.items} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} textColor={textColor} codeBg={codeBg} />;
                    } else if (block.type === 'numbered-list') {
                        return <RenderNumberedListBlock items={block.items} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} textColor={textColor} codeBg={codeBg} />;
                    } else if (block.type === 'code-block') {
                        return <RenderCodeBlock content={block.content} language={block.language} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} />;
                    } else if (block.type === 'mermaid') {
                        return <MermaidRenderer content={block.content} key={index} />;
                    } else if (block.type === 'svg') {
                        return <SvgRenderer content={block.content} key={index} />;
                    } else if (block.type === 'options') {
                        return <RenderOptionsBlock items={block.items} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} onOptionPress={props.onOptionPress} />;
                    } else if (block.type === 'table') {
                        return <RenderTableBlock headers={block.headers} rows={block.rows} key={index} first={index === 0} last={index === blocks.length - 1} selectable={selectable} textColor={textColor} codeBg={codeBg} />;
                    } else if (block.type === 'math') {
                        const copyLatex = (text: string) => {
                            if (Platform.OS === 'web') {
                                navigator.clipboard.writeText(text).catch(() => {});
                            } else {
                                Clipboard.setStringAsync(text);
                            }
                        };
                        // Linux webkitgtk lacks stretchy MathML fonts; use KaTeX HTML fallback.
                        // macOS/iOS/Android have system math fonts and use native MathML rendering.
                        const isLinuxWeb = Platform.OS === 'web' && typeof navigator !== 'undefined' && /Linux/.test(navigator.userAgent);
                        if (isLinuxWeb) {
                            return (
                                <View key={index} style={{ position: 'relative' }}
                                    // @ts-ignore — raw DOM events for hover copy button
                                    onMouseEnter={(e: any) => { const b = e.currentTarget?.querySelector?.('.math-copy-btn'); if (b) b.style.opacity = '1'; }}
                                    onMouseLeave={(e: any) => { const b = e.currentTarget?.querySelector?.('.math-copy-btn'); if (b) b.style.opacity = '0'; }}
                                >
                                    <MathRenderer content={block.content} />
                                    {/* @ts-ignore */}
                                    <button className="math-copy-btn"
                                        onClick={(e: any) => { e.stopPropagation(); copyLatex(block.content); }}
                                        style={{ position:'absolute',top:8,right:8,opacity:0,transition:'opacity 0.15s',background:'#333',color:'#fff',border:'none',borderRadius:4,padding:'4px 10px',cursor:'pointer',fontSize:12,zIndex:10 }}
                                    >Copy LaTeX</button>
                                </View>
                            );
                        }
                        if (Platform.OS === 'macos') {
                            // macOS EnrichedMarkdownText has no block-math renderer (the
                            // LatexMathDisplay node is dropped), but its inline RaTeX attachment
                            // works. Render the display formula as inline math so the text is not
                            // lost.
                            const inlineFormula = `$${block.content.replace(/\s*\n\s*/g, ' ').trim()}$`;
                            return (
                                <Pressable key={index} onLongPress={() => copyLatex(block.content)}>
                                    <EnrichedMarkdownText
                                        flavor="github"
                                        containerStyle={{ marginVertical: 4 } as any}
                                        markdown={inlineFormula}
                                        markdownStyle={{ paragraph: { color: textColor, textAlign: 'center' }, inlineMath: { color: textColor } }}
                                        md4cFlags={{ latexMath: true }}
                                    />
                                </Pressable>
                            );
                        }
                        return (
                            <Pressable key={index} onLongPress={() => copyLatex(block.content)}>
                                <EnrichedMarkdownText
                                    flavor="github" containerStyle={{ marginVertical: 8 }}
                                    markdown={`$$\n${block.content}\n$$`}
                                    markdownStyle={{ paragraph: { color: textColor }, strong: { color: textColor }, em: { color: textColor }, code: { color: textColor, backgroundColor: codeBg }, blockquote: { backgroundColor: 'transparent' as any }, math: { color: textColor, backgroundColor: codeBg, fontSize: 14, textAlign: 'center' } }}
                                    md4cFlags={{ latexMath: true }}
                                />
                            </Pressable>
                        );
                    } else {
                        return null;
                    }
                })}
            </View>
            </FilePressContext.Provider>
        );
    }

    if (desktopEnrichedMarkdown) {
        return (
            <EnrichedMarkdownText
                flavor="github"
                markdown={props.markdown ?? ''}
                selectable
                containerStyle={contentContainerStyle}
                markdownStyle={enrichedMarkdownStyle}
                md4cFlags={{ latexMath: false }}
                onLinkPress={({ url }) => {
                    const fileReference = fileReferenceFromFileUrl(url);
                    if (fileReference && props.onFilePress) {
                        props.onFilePress(fileReference.path, fileReference.line, fileReference.column);
                        return;
                    }
                    void openExternalUrl(url);
                }}
            />
        );
    }

    if (mouseSelection || (!markdownCopyV2 && !props.forceTextSelection) || props.selectable === false) {
        return renderContent();
    }

    // Use GestureDetector with LongPress gesture - it doesn't block pan gestures
    // so horizontal scrolling in code blocks and tables still works
    const longPressGesture = Gesture.LongPress()
        .minDuration(400)
        .onStart(() => {
            handleLongPress();
        })
        .runOnJS(true);

    return (
        <GestureDetector gesture={longPressGesture}>
            <View style={contentContainerStyle}>
                {renderContent()}
            </View>
        </GestureDetector>
    );
});

// Reconstruct raw markdown from parsed spans
function spansToMarkdown(spans: MarkdownSpan[]): string {
    return spans.map(s => {
        if (s.styles.includes('math')) return `$${s.text}$`;
        if (s.styles.includes('bold')) return `**${s.text}**`;
        if (s.styles.includes('italic')) return `*${s.text}*`;
        if (s.styles.includes('code')) return '`' + s.text + '`';
        if (s.url) return `[${s.text}](${s.url})`;
        return s.text;
    }).join('');
}
function hasMath(spans: MarkdownSpan[]): boolean {
    return spans.some(s => s.styles.includes('math'));
}

function RenderTextBlock(props: { spans: MarkdownSpan[], first: boolean, last: boolean, selectable: boolean, textColor: string, codeBg: string }) {
    const blockStyle = [style.text, props.first && style.first, props.last && style.last];
    if (hasMath(props.spans)) {
        return (
            <EnrichedMarkdownText
                flavor="github"
                containerStyle={style.text as any}
                markdown={spansToMarkdown(props.spans)}
                markdownStyle={{ paragraph: { color: props.textColor }, strong: { color: props.textColor }, em: { color: props.textColor }, code: { color: props.textColor, backgroundColor: props.codeBg }, blockquote: { backgroundColor: 'transparent' as any }, inlineMath: { color: props.textColor } }}
            />
        );
    }
    return <Text selectable={props.selectable} style={blockStyle}><RenderSpans spans={props.spans} baseStyle={style.text} /></Text>;
}

function RenderHeaderBlock(props: { level: 1 | 2 | 3 | 4 | 5 | 6, spans: MarkdownSpan[], first: boolean, last: boolean, selectable: boolean, textColor: string, codeBg: string }) {
    const s = (style as any)[`header${props.level}`];
    const headerStyle = [style.header, s, props.first && style.first, props.last && style.last];
    if (hasMath(props.spans)) {
        return (
            <EnrichedMarkdownText
                flavor="github"
                containerStyle={style.header as any}
                markdown={spansToMarkdown(props.spans)}
                markdownStyle={{ paragraph: { color: props.textColor }, strong: { color: props.textColor }, em: { color: props.textColor }, code: { color: props.textColor, backgroundColor: props.codeBg }, blockquote: { backgroundColor: 'transparent' as any }, inlineMath: { color: props.textColor } }}
            />
        );
    }
    return <Text selectable={props.selectable} style={headerStyle}><RenderSpans spans={props.spans} baseStyle={headerStyle} /></Text>;
}

/**
 * Inline text that contains math, rendered by the native markdown view so the formula is
 * typeset (fractions, roots, scripts) instead of falling back to InlineMath's text extraction.
 * Only the list and table paths need this: whole text blocks already take this route.
 */
function MathMarkdownText(props: {
    spans: MarkdownSpan[];
    textColor: string;
    codeBg: string;
    fontSize?: number;
    lineHeight?: number;
    fontWeight?: string;
    containerStyle?: any;
}) {
    return (
        <EnrichedMarkdownText
            flavor="github"
            containerStyle={props.containerStyle}
            markdown={spansToMarkdown(props.spans)}
            markdownStyle={{
                paragraph: {
                    color: props.textColor,
                    fontSize: props.fontSize ?? 16,
                    lineHeight: props.lineHeight ?? 24,
                    fontWeight: props.fontWeight ?? '',
                    marginTop: 0,
                    marginBottom: 0,
                },
                strong: { color: props.textColor },
                em: { color: props.textColor },
                code: { color: props.textColor, backgroundColor: props.codeBg },
                blockquote: { backgroundColor: 'transparent' as any },
                inlineMath: { color: props.textColor },
            }}
        />
    );
}

function RenderListBlock(props: { items: MarkdownSpan[][], first: boolean, last: boolean, selectable: boolean, textColor: string, codeBg: string }) {
    const listStyle = [style.text, style.list];
    return (
        <View style={{ flexDirection: 'column', marginBottom: 8, gap: 1 }}>
            {props.items.map((item, index) => (
                Platform.OS !== 'web' && hasMath(item) ? (
                    <View key={index} style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
                        <Text selectable={props.selectable} style={listStyle}>- </Text>
                        <View style={{ flex: 1 }}>
                            <MathMarkdownText spans={item} textColor={props.textColor} codeBg={props.codeBg} />
                        </View>
                    </View>
                ) : (
                    <Text selectable={props.selectable} style={listStyle} key={index}>- <RenderSpans spans={item} baseStyle={listStyle} /></Text>
                )
            ))}
        </View>
    );
}

function RenderNumberedListBlock(props: { items: { number: number, spans: MarkdownSpan[] }[], first: boolean, last: boolean, selectable: boolean, textColor: string, codeBg: string }) {
    const listStyle = [style.text, style.list];
    return (
        <View style={{ flexDirection: 'column', marginBottom: 8, gap: 1 }}>
            {props.items.map((item, index) => (
                Platform.OS !== 'web' && hasMath(item.spans) ? (
                    <View key={index} style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
                        <Text selectable={props.selectable} style={listStyle}>{item.number.toString()}. </Text>
                        <View style={{ flex: 1 }}>
                            <MathMarkdownText spans={item.spans} textColor={props.textColor} codeBg={props.codeBg} />
                        </View>
                    </View>
                ) : (
                    <Text selectable={props.selectable} style={listStyle} key={index}>{item.number.toString()}. <RenderSpans spans={item.spans} baseStyle={listStyle} /></Text>
                )
            ))}
        </View>
    );
}

function RenderCodeBlock(props: { content: string, language: string | null, first: boolean, last: boolean, selectable: boolean }) {
    const [isHovered, setIsHovered] = React.useState(false);

    const copyCode = React.useCallback(async () => {
        try {
            await Clipboard.setStringAsync(props.content);
            Modal.alert(t('common.success'), t('markdown.codeCopied'), [{ text: t('common.ok'), style: 'cancel' }]);
        } catch (error) {
            console.error('Failed to copy code:', error);
            Modal.alert(t('common.error'), t('markdown.copyFailed'), [{ text: t('common.ok'), style: 'cancel' }]);
        }
    }, [props.content]);

    return (
        <View
            style={[style.codeBlock, props.first && style.first, props.last && style.last]}
            onTouchStart={noteCodeBlockTouch}
            // @ts-ignore - Web only events
            onMouseEnter={() => setIsHovered(true)}
            // @ts-ignore - Web only events
            onMouseLeave={() => setIsHovered(false)}
        >
            {props.language && <Text selectable style={style.codeLanguage}>{props.language}</Text>}
            <ScrollView
                style={{ flexGrow: 0, flexShrink: 0 }}
                horizontal={true}
                contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 16 }}
                showsHorizontalScrollIndicator={false}
            >
                <SimpleSyntaxHighlighter
                    code={props.content}
                    language={props.language}
                    selectable
                />
            </ScrollView>
            <View
                style={[style.copyButtonWrapper, isHovered && style.copyButtonWrapperVisible]}
                {...(Platform.OS === 'web' ? ({ className: 'copy-button-wrapper' } as any) : {})}
            >
                <Pressable
                    style={style.copyButton}
                    onPress={copyCode}
                >
                    <Text style={style.copyButtonText}>{t('common.copy')}</Text>
                </Pressable>
            </View>
        </View>
    );
}

function RenderOptionsBlock(props: { 
    items: string[], 
    first: boolean, 
    last: boolean, 
    selectable: boolean,
    onOptionPress?: (option: Option) => void 
}) {
    return (
        <View style={[style.optionsContainer, props.first && style.first, props.last && style.last]}>
            {props.items.map((item, index) => {
                if (props.onOptionPress) {
                    return (
                        <Pressable 
                            key={index} 
                            style={({ pressed }) => [
                                style.optionItem,
                                pressed && style.optionItemPressed
                            ]}
                            onPress={() => props.onOptionPress?.({ title: item })}
                        >
                            <Text selectable={props.selectable} style={style.optionText}>{item}</Text>
                        </Pressable>
                    );
                } else {
                    return (
                        <View key={index} style={style.optionItem}>
                            <Text selectable={props.selectable} style={style.optionText}>{item}</Text>
                        </View>
                    );
                }
            })}
        </View>
    );
}

function RenderSpans(props: { spans: MarkdownSpan[], baseStyle?: any }) {
    const onFilePress = React.useContext(FilePressContext);
    return (<>
        {props.spans.map((span, index) => {
            // Inline math: render with KaTeX WebView (iOS Text supports nested native Views inline)
            if (span.styles.includes('math')) {
                return <InlineMath key={index} expr={span.text} />;
            }

            // A path in inline code becomes something to press: the agent names a file, and the
            // reader should not have to find it again through the file browser.
            if (!span.url && onFilePress && span.styles.includes('code')) {
                const fileReference = fileReferenceFromInlineCode(span.text);
                if (fileReference) {
                    return (
                        <Text
                            key={index}
                            selectable
                            onPress={() => onFilePress(fileReference.path, fileReference.line, fileReference.column)}
                            style={[props.baseStyle, span.styles.map(s => (style as any)[s]), style.filePath]}
                        >
                            {span.text}
                        </Text>
                    );
                }
            }

            if (span.url) {
                const fileReference = onFilePress ? fileReferenceFromFileUrl(span.url) : null;
                if (fileReference) {
                    return (
                        <Text
                            key={index}
                            selectable
                            accessibilityRole="link"
                            onPress={() => onFilePress!(fileReference.path, fileReference.line, fileReference.column)}
                            style={[props.baseStyle, style.link, style.filePath, span.styles.map(s => (style as any)[s])]}
                        >
                            {span.text}
                        </Text>
                    );
                }
                if (isRunningInTauri()) {
                    return (
                        <Text
                            key={index}
                            selectable
                            onPress={() => void openMarkdownLink(span.url!)}
                            style={[props.baseStyle, style.link, style.desktopLink, span.styles.map(s => (style as any)[s])]}
                        >
                            {span.text}
                        </Text>
                    );
                }

                if (Platform.OS === 'web') {
                    return <Link key={index} href={span.url as any} target="_blank" style={[style.link, span.styles.map(s => (style as any)[s])]}>{span.text}</Link>
                }

                return <ExternalLink key={index} href={span.url} style={[style.link, span.styles.map(s => (style as any)[s])]}>{span.text}</ExternalLink>
            } else {
                return <Text key={index} selectable style={[props.baseStyle, span.styles.map(s => (style as any)[s])]}>{span.text}</Text>
            }
        })}
    </>)
}

// A table is laid out in rows: each row is a horizontal stack whose cells divide the table's width
// between them, and the row's cells stretch to the tallest so the lines below stay level. The
// column-first version gave every column its own vertical rhythm, so once cells wrapped the same
// row was a different height in every column and the table read as ragged.
function RenderTableBlock(props: {
    headers: string[],
    rows: string[][],
    first: boolean,
    last: boolean,
    selectable: boolean,
    textColor: string,
    codeBg: string
}) {
    const renderTableCellSpans = (value: string | undefined) => (
        parseMarkdownSpans(value && value.length > 0 ? value : '\u00A0', false)
    );
    const columnCount = props.headers.length;
    // Columns share the width by how much label each holds, within bounds. Equal shares cut a
    // header longer than its share, and a header is a label: it should neither wrap nor be cut.
    const shares = props.headers.map((header) => Math.min(3, Math.max(1, Math.ceil((header ?? '').length / 8))));
    const rowCount = props.rows.length;
    const isLastRow = (rowIndex: number) => rowIndex === rowCount - 1;

    return (
        <View style={[style.tableContainer, props.first && style.first, props.last && style.last]}>
            {/* Rows, not columns. A column-first layout gave every column its own vertical
                rhythm, so once cells wrapped the same row was a different height in each column and
                the table read as ragged. A row is a horizontal stack whose cells stretch to the
                tallest one in it, and equal shares of the width keep the columns lined up. */}
            <View style={style.tableContent}>
                <View style={style.tableRow}>
                    {props.headers.map((header, colIndex) => (
                        <View
                            key={`header-${colIndex}`}
                            style={[
                                style.tableCell,
                                style.tableHeaderCell,
                                style.tableCellFlexible,
                                { flexGrow: shares[colIndex] },
                                colIndex === columnCount - 1 && style.tableCellLast,
                            ]}
                        >
                            {/* Headers wrap like the cells below them; a line cap here cut
                                long column labels off at two lines and made the table look
                                height-limited. */}
                            {/* Stretched like the cells' own text, so a header uses the column's
                                whole width before it wraps instead of hanging at its content. */}
                            {(() => {
                                const headerSpans = renderTableCellSpans(header);
                                if (Platform.OS !== 'web' && hasMath(headerSpans)) {
                                    return (
                                        <MathMarkdownText
                                            spans={headerSpans}
                                            textColor={props.textColor}
                                            codeBg={props.codeBg}
                                            fontWeight="600"
                                        />
                                    );
                                }
                                return (
                                    <Text selectable={props.selectable} style={[style.tableHeaderText, { alignSelf: 'stretch' }]}>
                                        <RenderSpans spans={headerSpans} baseStyle={style.tableHeaderText} />
                                    </Text>
                                );
                            })()}
                        </View>
                    ))}
                </View>
                {props.rows.map((row, rowIndex) => (
                    <View key={`row-${rowIndex}`} style={style.tableRow}>
                        {props.headers.map((_header, colIndex) => (
                            <View
                                key={`cell-${rowIndex}-${colIndex}`}
                                style={[
                                    style.tableCell,
                                    style.tableCellFlexible,
                                { flexGrow: shares[colIndex] },
                                    isLastRow(rowIndex) && style.tableCellLastRow,
                                    colIndex === columnCount - 1 && style.tableCellLast,
                                ]}
                            >
                                {(() => {
                                    const cellSpans = renderTableCellSpans(row[colIndex]);
                                    if (Platform.OS !== 'web' && hasMath(cellSpans)) {
                                        return (
                                            <MathMarkdownText
                                                spans={cellSpans}
                                                textColor={props.textColor}
                                                codeBg={props.codeBg}
                                            />
                                        );
                                    }
                                    return (
                                        <Text selectable={props.selectable} style={style.tableCellText}>
                                            <RenderSpans spans={cellSpans} baseStyle={style.tableCellText} />
                                        </Text>
                                    );
                                })()}
                            </View>
                        ))}
                    </View>
                ))}
            </View>
        </View>
    );
}


const style = StyleSheet.create((theme) => ({

    // Plain text

    text: {
        ...Typography.default(),
        fontSize: 16,
        lineHeight: 24, // Reduced from 28 to 24
        marginTop: 8,
        marginBottom: 8,
        color: theme.colors.text,
        fontWeight: '400',
    },

    /** A path in inline code: the code background stays, the underline says it can be pressed. */
    filePath: {
        textDecorationLine: 'underline',
        textDecorationStyle: 'dotted',
    },

    /**
     * Emphasis needs both the family and the weight, and for different reasons.
     *
     * The family is what gives the Latin text a real face — the app registers its fonts per face and
     * has no bold one, so `bold` has to mean the semiBold family. The weight is what covers the text
     * the family has no glyphs for: these fonts carry no CJK, so Chinese characters are drawn by a
     * system fallback, and that fallback is only emphasised if the weight asks for it — iOS does not
     * synthesise it otherwise, while the desktop webview does. Which is why a phrase like
     * `**iOS 远端…**` came out with only "iOS" bold on iOS: the Latin took the semiBold face, and the
     * Chinese fell back to a regular one.
     */
    italic: {
        ...Typography.default('italic'),
        fontStyle: 'italic',
    },
    bold: {
        ...Typography.default('semiBold'),
        fontWeight: '600',
    },
    semibold: {
        ...Typography.default('semiBold'),
        fontWeight: '600',
    },
    code: {
        ...Typography.mono(),
        fontSize: 16,
        lineHeight: 21,  // Reduced from 24 to 21
        backgroundColor: theme.colors.surfaceHighest,
        color: theme.colors.text,
    },
    link: {
        ...Typography.default(),
        color: theme.colors.textLink,
        fontWeight: '400',
    },
    desktopLink: {
        fontWeight: '600',
        textDecorationLine: 'underline',
    },

    // Headers

    header: {
        ...Typography.default('semiBold'),
        color: theme.colors.text,
    },
    header1: {
        fontSize: 16,
        lineHeight: 24,  // Reduced from 36 to 24
        fontWeight: '900',
        marginTop: 16,
        marginBottom: 8
    },
    header2: {
        fontSize: 20,
        lineHeight: 24,  // Reduced from 36 to 32
        fontWeight: '600',
        marginTop: 16,
        marginBottom: 8
    },
    header3: {
        fontSize: 16,
        lineHeight: 28,  // Reduced from 32 to 28
        fontWeight: '600',
        marginTop: 16,
        marginBottom: 8,
    },
    header4: {
        fontSize: 16,
        lineHeight: 24,
        fontWeight: '600',
        marginTop: 8,
        marginBottom: 8,
    },
    header5: {
        fontSize: 16,
        lineHeight: 24,  // Reduced from 28 to 24
        fontWeight: '600'
    },
    header6: {
        fontSize: 16,
        lineHeight: 24, // Reduced from 28 to 24
        fontWeight: '600'
    },

    //
    // List
    //

    list: {
        ...Typography.default(),
        color: theme.colors.text,
        marginTop: 0,
        marginBottom: 0,
    },

    //
    // Common
    //

    first: {
        // marginTop: 0
    },
    last: {
        // marginBottom: 0
    },

    //
    // Code Block
    //

    codeBlock: {
        backgroundColor: theme.colors.surfaceHighest,
        borderRadius: 8,
        marginVertical: 8,
        position: 'relative',
        zIndex: 1,
    },
    copyButtonWrapper: {
        position: 'absolute',
        top: 8,
        right: 8,
        opacity: 0,
        zIndex: 10,
        elevation: 10,
        pointerEvents: 'none',
    },
    copyButtonWrapperVisible: {
        opacity: 1,
        pointerEvents: 'auto',
    },
    codeLanguage: {
        ...Typography.mono(),
        color: theme.colors.textSecondary,
        fontSize: 12,
        marginTop: 8,
        paddingHorizontal: 16,
        marginBottom: 0,
    },
    codeText: {
        ...Typography.mono(),
        color: theme.colors.text,
        fontSize: 14,
        lineHeight: 20,
    },
    horizontalRule: {
        height: 1,
        backgroundColor: theme.colors.divider,
        marginTop: 8,
        marginBottom: 8,
    },
    copyButtonContainer: {
        position: 'absolute',
        top: 8,
        right: 8,
        zIndex: 10,
        elevation: 10,
        opacity: 1,
    },
    copyButtonContainerHidden: {
        opacity: 0,
    },
    copyButton: {
        backgroundColor: theme.colors.surfaceHighest,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 4,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        cursor: 'pointer',
    },
    copyButtonHidden: {
        display: 'none',
    },
    copyButtonCopied: {
        backgroundColor: theme.colors.success,
        borderColor: theme.colors.success,
        opacity: 1,
    },
    copyButtonText: {
        ...Typography.default(),
        color: theme.colors.text,
        fontSize: 12,
        lineHeight: 16,
    },

    //
    // Options Block
    //

    optionsContainer: {
        flexDirection: 'column',
        gap: 8,
        marginVertical: 8,
    },
    optionItem: {
        alignSelf: 'stretch',
        backgroundColor: theme.colors.surfaceHighest,
        borderRadius: 8,
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderWidth: 1,
        borderColor: theme.colors.divider,
    },
    optionItemPressed: {
        opacity: 0.7,
        backgroundColor: theme.colors.surfaceHigh,
    },
    optionText: {
        ...Typography.default(),
        flexShrink: 1,
        fontSize: 16,
        lineHeight: 24,
        color: theme.colors.text,
    },

    //
    // Table
    //

    tableContainer: {
        // `stretch` depends on the parent's alignment; the width does not. A table is as wide as the
        // message it sits in, whatever the block around it does.
        width: '100%',
        marginVertical: 8,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        borderRadius: 8,
        overflow: 'hidden',
        alignSelf: 'flex-start',
    },
    tableScrollView: {
        flexGrow: 0,
    },
    tableContent: {
        // A column of rows. This used to be `row` because the table was built as a row of columns;
        // after the switch to row-first layout the leftover direction stacked every row side by side.
        flexDirection: 'column',
        // Stretched, not shrink-to-fit: without this the table was as wide as its widest cell rather
        // than as wide as the message, so the cells' text ran out of width long before the column did.
        alignSelf: 'stretch',
    },
    /** A row of the table: its cells stretch to the tallest, which is what lines the rows up. */
    tableRow: {
        flexDirection: 'row',
        alignItems: 'stretch',
        // A row stretches to the table's width, so a table with little content is still as wide as
        // the message instead of shrinking to its cells.
        alignSelf: 'stretch',
    },
    /** A cell takes an equal share of the message width; the text wraps inside it. */
    /** The last row's cells have no bottom border of their own — the container draws the edge. */
    tableCellLastRow: {
        borderBottomWidth: 0,
    },
    tableCellFlexible: {
        flexGrow: 1,
        flexBasis: 0,
        minWidth: 72,
    },
    tableColumn: {
        flexDirection: 'column',
        borderRightWidth: 1,
        borderRightColor: theme.colors.divider,
    },
    tableColumnLast: {
        borderRightWidth: 0,
    },
    tableCell: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.divider,
        alignItems: 'flex-start',
        // The width comes from the column now, and the text wraps inside it.
        flexShrink: 1,
    },
    tableCellFirst: {
        borderTopWidth: 0,
    },
    tableCellLast: {
        borderBottomWidth: 0,
    },
    tableHeaderCell: {
        backgroundColor: theme.colors.surfaceHigh,
    },
    tableHeaderText: {
        ...Typography.default('semiBold'),
        color: theme.colors.text,
        fontSize: 16,
        lineHeight: 24,
    },
    tableCellText: {
        ...Typography.default(),
        color: theme.colors.text,
        fontSize: 16,
        lineHeight: 24,
    },

    // Add global style for Web platform (Unistyles supports this via compiler plugin)
    ...(Platform.OS === 'web' ? {
        // Web-only CSS styles
        _____web_global_styles: {}
    } : {}),
}));