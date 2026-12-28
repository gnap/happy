import * as React from 'react';
import { View, ScrollView, ActivityIndicator, Platform, Pressable, Image, useWindowDimensions } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { Text } from '@/components/StyledText';
import { SimpleSyntaxHighlighter } from '@/components/SimpleSyntaxHighlighter';
import { FileTextViewer } from '@/components/FileTextViewer';
import { countTextLines } from '@/utils/textLines';
import { Typography } from '@/constants/Typography';
import { sync } from '@/sync/sync';
import { recordRecentFile } from '@/sync/recentFiles';
import { Modal } from '@/modal';
import { useUnistyles, StyleSheet } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { t } from '@/text';
import { FileIcon } from '@/components/FileIcon';
import { DiffText } from '@/components/diff/DiffText';
import { diffChangeState, diffStats } from '@/components/diff/annotateDiff';
import { DiffHeaderActions } from '@/components/diff/DiffHeaderActions';
import { decodeFilePathParam } from '@/utils/filePathParam';
import {
    formatSessionFileHeaderPath,
    nextSessionFileDisplayMode,
} from '@/utils/sessionFileLinks';
import { useFileLineScroll } from '@/hooks/useFileLineScroll';
import { Ionicons } from '@expo/vector-icons';

interface FileContent {
    content: string;
    encoding: 'utf8' | 'base64';
    isBinary: boolean;
}

/** How much of a text file the binary test looks at; the answer cannot change later. */
const BINARY_SNIFF_CHARS = 64 * 1024;
/**
 * How much source the tokenizer will take. It builds a nested `<Text>` per token, and a
 * self-contained HTML page of a few hundred kilobytes produces enough of them to stall the
 * webview — the screen renders, but as a blank window.
 */
const MAX_HIGHLIGHT_CHARS = 200_000;

/** A 1-based line or column from the route query, ignoring anything malformed. */
function parsePositiveIntegerParam(value: string | string[] | undefined): number | undefined {
    const raw = Array.isArray(value) ? value[0] : value;
    if (!raw) {
        return undefined;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Whether the viewer should draw the page itself rather than its markup. */
function isHtmlFile(path: string): boolean {
    const ext = path.split('.').pop()?.toLowerCase();
    return ext === 'html' || ext === 'htm';
}

/** Whether the viewer can draw this file itself instead of handing it to the system. */
function isPdfFile(path: string): boolean {
    return path.split('.').pop()?.toLowerCase() === 'pdf';
}

/** What the share sheet should call this file; only the types this viewer knows are named. */
function mimeTypeFor(path: string): string {
    switch (path.split('.').pop()?.toLowerCase()) {
        case 'pdf': return 'application/pdf';
        case 'png': return 'image/png';
        case 'jpg':
        case 'jpeg': return 'image/jpeg';
        case 'gif': return 'image/gif';
        case 'webp': return 'image/webp';
        case 'bmp': return 'image/bmp';
        case 'svg': return 'image/svg+xml';
        default: return 'application/octet-stream';
    }
}

/** A file the machine served, handed to the system's own viewer or save dialog. */
/** The file's characters, from whichever transport carried it. */
async function readDownloadedText(download: { uri?: string; bytes?: Uint8Array }): Promise<string> {
    if (download.bytes) {
        return new TextDecoder().decode(download.bytes);
    }
    const fs = await import('expo-file-system');
    return new fs.File(download.uri!).text();
}

/** A browser URL for bytes, so an `<img>` or a save anchor can use them without a file system. */
function blobUrlFor(bytes: Uint8Array, type: string): string {
    return URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
}

/** A byte count a person can read, for a download in progress. */
function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return '0 B';
    }
    const units = ['B', 'KB', 'MB', 'GB'];
    const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const value = bytes / 1024 ** exponent;
    return `${value >= 10 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${units[exponent]}`;
}

async function presentFile(uri: string, fileName: string): Promise<void> {
    const Sharing = await import('expo-sharing');
    if (!(await Sharing.isAvailableAsync())) {
        throw new Error('This device has no way to open the file');
    }
    await Sharing.shareAsync(uri, {
        mimeType: mimeTypeFor(fileName),
        dialogTitle: fileName,
        UTI: isPdfFile(fileName) ? 'com.adobe.pdf' : undefined,
    });
}

export default function FileScreen() {

    const { theme } = useUnistyles();
    const { id: sessionId } = useLocalSearchParams<{ id: string }>();
    const searchParams = useLocalSearchParams();
    const encodedPath = searchParams.path as string;
    // Base64url of the path's UTF-8 bytes; a raw path is accepted too, for links written by hand.
    const filePath = decodeFilePathParam(encodedPath ?? '');
    const requestedLine = parsePositiveIntegerParam(searchParams.line);
    const requestedColumn = parsePositiveIntegerParam(searchParams.column);
    const headerFilePath = formatSessionFileHeaderPath(filePath, requestedLine, requestedColumn);

    const [fileContent, setFileContent] = React.useState<FileContent | null>(null);
    const [diffContent, setDiffContent] = React.useState<string | null>(null);
    const [displayMode, setDisplayMode] = React.useState<'file' | 'diff'>(requestedLine ? 'file' : 'diff');
    const [isLoading, setIsLoading] = React.useState(true);
    const [error, setError] = React.useState<string | null>(null);
    const [svgContent, setSvgContent] = React.useState<string | null>(null);
    /** Where the machine's copy landed on this device; the viewer draws from this file. */
    const [localUri, setLocalUri] = React.useState<string | null>(null);
    /**
     * The file's bytes, when there was no file system to put them on (web/Tauri). The viewer reads
     * characters and images from these directly.
     */
    const [localBytes, setLocalBytes] = React.useState<Uint8Array | null>(null);
    /**
     * Where an HTML page is loaded from, when the machine can serve its tree. Its own references
     * resolve against this URL; the bytes-only fallback cannot resolve any of them.
     */
    const [previewUrl, setPreviewUrl] = React.useState<string | null>(null);
    /** How far the download has got, when the machine sent a length to measure against. */
    const [progress, setProgress] = React.useState<{ written: number; total: number } | null>(null);
    const [isPreparing, setIsPreparing] = React.useState(false);
    /** Bumped by Retry; it is the effect's reason to run again. */
    const [reloadToken, setReloadToken] = React.useState(0);
    const { width: screenWidth } = useWindowDimensions();
    const fileName = filePath.split('/').pop() || filePath;
    /** Use the whole content area instead of the reading column. */
    const [expanded, setExpanded] = React.useState(false);
    /** The viewer's own wrap switch; the header reports the line count either way. */
    const [wrapLines, setWrapLines] = React.useState(false);

    // A page is a window, not a column: an HTML preview starts full-width — the session list
    // stays where it is, this view just stops leaving the margins a wall of text wants — and the
    // button only takes it back to the reading width.
    React.useEffect(() => {
        setExpanded(isHtmlFile(filePath));
    }, [filePath]);

    // Determine file language from extension
    const getFileLanguage = React.useCallback((path: string): string | null => {
        const ext = path.split('.').pop()?.toLowerCase();
        switch (ext) {
            case 'js':
            case 'jsx':
                return 'javascript';
            case 'ts':
            case 'tsx':
                return 'typescript';
            case 'py':
                return 'python';
            case 'html':
            case 'htm':
                return 'html';
            case 'css':
                return 'css';
            case 'json':
                return 'json';
            case 'md':
                return 'markdown';
            case 'xml':
                return 'xml';
            case 'yaml':
            case 'yml':
                return 'yaml';
            case 'sh':
            case 'bash':
                return 'bash';
            case 'sql':
                return 'sql';
            case 'go':
                return 'go';
            case 'rust':
            case 'rs':
                return 'rust';
            case 'java':
                return 'java';
            case 'c':
                return 'c';
            case 'cpp':
            case 'cc':
            case 'cxx':
                return 'cpp';
            case 'php':
                return 'php';
            case 'rb':
                return 'ruby';
            case 'swift':
                return 'swift';
            case 'kt':
                return 'kotlin';
            default:
                return null;
        }
    }, []);

    // Check if file is likely binary based on extension
    const isBinaryFile = React.useCallback((path: string): boolean => {
        const ext = path.split('.').pop()?.toLowerCase();
        const binaryExtensions = [
            'png', 'jpg', 'jpeg', 'gif', 'bmp', 'ico',
            'mp4', 'avi', 'mov', 'wmv', 'flv', 'webm',
            'mp3', 'wav', 'flac', 'aac', 'ogg',
            'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
            'zip', 'tar', 'gz', 'rar', '7z',
            'exe', 'dmg', 'deb', 'rpm',
            'woff', 'woff2', 'ttf', 'otf',
            'db', 'sqlite', 'sqlite3'
        ];
        return ext ? binaryExtensions.includes(ext) : false;
    }, []);

    // Check if file is an image (can be previewed)
    const isImageFile = React.useCallback((path: string): boolean => {
        const ext = path.split('.').pop()?.toLowerCase();
        const imageExtensions = ['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'ico', 'svg'];
        return ext ? imageExtensions.includes(ext) : false;
    }, []);

    // Load the file from the machine that owns it.
    //
    // One request for every type: the machine's own channel, which is where the bytes are and the
    // only route that reports how much of them has arrived. The response is written to a cache
    // file first, so the preview and the Download action share one copy.
    React.useEffect(() => {
        let isCancelled = false;

        const loadFile = async () => {
            setIsLoading(true);
            setError(null);
            setProgress(null);
            setLocalUri(null);
            setLocalBytes(null);
            setPreviewUrl(null);
            setFileContent(null);
            setSvgContent(null);
            setDiffContent(null);

            // The diff is an optional second answer from the machine that holds the tree. It must
            // not hold up the file — and it no longer travels through the session's shell and the
            // server, which is what made the Diff tab slow to appear or never appear.
            if (sessionId && !isBinaryFile(filePath)) {
                void sync.getFileDiff(sessionId, filePath).then((diff) => {
                    if (!isCancelled && diff) {
                        setDiffContent(diff);
                    }
                }).catch((diffError) => {
                    console.log('Could not fetch git diff:', diffError);
                });
            }

            // Asked for beside the bytes rather than instead of them: the bytes are what the
            // source view and the fallback draw from, and a machine that cannot mint (an older
            // daemon) leaves only that.
            const previewPromise = isHtmlFile(filePath) && sessionId
                ? sync.getHtmlPreviewUrl(sessionId, filePath).catch(() => null)
                : Promise.resolve(null);

            try {
                const download = await sync.downloadSessionFile(sessionId!, filePath, {
                    onProgress: (written, total) => {
                        if (!isCancelled) {
                            setProgress({ written, total });
                        }
                    },
                });
                if (isCancelled) {
                    return;
                }
                if (!download.ok) {
                    setError(download.error);
                    return;
                }
                // The bytes are the whole answer where there is no file system; there, a browser
                // URL is how the image branch draws them.
                if (download.bytes) {
                    setLocalBytes(download.bytes);
                    if (isImageFile(filePath)) {
                        setLocalUri(blobUrlFor(download.bytes, mimeTypeFor(filePath)));
                    }
                } else {
                    setLocalUri(download.uri ?? null);
                }
                // Opened, not merely named: the browser's "recent" row is about files that loaded.
                recordRecentFile({ sessionId: sessionId!, path: filePath });

                const pageUrl = await previewPromise;
                if (!isCancelled) {
                    setPreviewUrl(pageUrl);
                }

                const ext = filePath.split('.').pop()?.toLowerCase();
                if (isImageFile(filePath)) {
                    if (ext === 'svg') {
                        // SVG is text; the webview needs the markup itself, not a file URL.
                        const svg = await readDownloadedText(download);
                        if (!isCancelled) setSvgContent(svg);
                    }
                    if (!isCancelled) {
                        setFileContent({ content: '', encoding: 'base64', isBinary: true });
                    }
                    return;
                }
                if (isBinaryFile(filePath)) {
                    if (!isCancelled) {
                        setFileContent({ content: '', encoding: 'base64', isBinary: true });
                    }
                    return;
                }

                // Text: the download is the transport, but the viewer needs the characters.
                const decodedContent = await readDownloadedText(download);
                if (isCancelled) {
                    return;
                }
                // Sniff a prefix, not the whole file: `split('')` over a megabyte of source builds
                // a million-element array on the JS thread, and the answer cannot change after the
                // first few kilobytes of a text file.
                const sample = decodedContent.slice(0, BINARY_SNIFF_CHARS);
                const hasNullBytes = sample.includes('\0');
                const nonPrintableCount = sample.split('').filter(char => {
                    const code = char.charCodeAt(0);
                    return code < 32 && code !== 9 && code !== 10 && code !== 13; // Allow tab, LF, CR
                }).length;
                const isBinary = hasNullBytes || (nonPrintableCount / Math.max(1, sample.length) > 0.1);
                setFileContent({
                    content: isBinary ? '' : decodedContent,
                    encoding: 'utf8',
                    isBinary,
                });
            } catch (loadError) {
                console.error('Failed to load file:', loadError);
                if (!isCancelled) {
                    setError(loadError instanceof Error ? loadError.message : 'Failed to load file');
                }
            } finally {
                if (!isCancelled) {
                    setIsLoading(false);
                }
            }
        };

        loadFile();

        return () => {
            isCancelled = true;
        };
    }, [sessionId, filePath, isBinaryFile, isImageFile, reloadToken]);

    // Set default display mode based on diff availability. A requested line wins over the diff:
    // the reference was to a place in the file, so the file view is the one that can show it.
    React.useEffect(() => {
        setDisplayMode((current) => nextSessionFileDisplayMode(
            requestedLine,
            !!diffContent,
            !!fileContent,
            current,
        ));
    }, [diffContent, fileContent, requestedLine]);

    /**
     * Put the file on this device and open the system's own view of it.
     *
     * The preview above is this App drawing what it can; this is for everything it cannot draw —
     * a DOCX, a ZIP, a PDF on a platform whose viewer is not this viewer — and for keeping a copy.
     * The share sheet is the system's "open in" and "save to Files" in one action, so there is no
     * second file manager to maintain and no file-type table to keep complete.
     */
    const handleDownload = React.useCallback(async () => {
        if (!sessionId || !filePath || isPreparing) {
            return;
        }
        try {
            setIsPreparing(true);
            let uri = localUri;
            if (!uri) {
                const download = await sync.downloadSessionFile(sessionId, filePath);
                if (!download.ok) {
                    throw new Error(download.error);
                }
                uri = download.uri ?? (download.bytes ? blobUrlFor(download.bytes, mimeTypeFor(filePath)) : null);
                if (uri) {
                    setLocalUri(uri);
                }
            }
            if (!uri) {
                throw new Error('Failed to open file');
            }
            // The share sheet is a native contract. A browser saves the same bytes through an
            // anchor, which is the one "keep a copy" this platform has.
            const browser = Platform.OS === 'web'
                ? (globalThis as unknown as {
                    document?: { createElement: (tag: string) => { href: string; download: string; click: () => void } };
                }).document
                : undefined;
            if (browser) {
                const anchor = browser.createElement('a');
                anchor.href = uri;
                anchor.download = fileName;
                anchor.click();
                return;
            }
            await presentFile(uri, fileName);
        } catch (downloadError) {
            Modal.alert(
                t('common.error'),
                downloadError instanceof Error ? downloadError.message : 'Failed to open file',
            );
        } finally {
            setIsPreparing(false);
        }
    }, [sessionId, filePath, fileName, localUri, isPreparing]);

    const language = getFileLanguage(filePath);
    const fullText = fileContent?.encoding === 'utf8' ? fileContent.content : null;
    const textLineCount = fullText !== null ? countTextLines(fullText) : 0;
    const textTruncated = fullText !== null && fullText.length > MAX_HIGHLIGHT_CHARS;
    const displayedText = fullText !== null
        ? (textTruncated ? fullText.slice(0, MAX_HIGHLIGHT_CHARS) + '\n…' : fullText)
        : null;

    // Scroll to the line a `path:line` reference named once the source is on screen. The
    // source's rows are fixed at 20pt and the content has 16pt of top padding, so the line's
    // position is known without measuring every line. Two rows of lead match iOS/Android.
    const scrollViewRef = useFileLineScroll({
        line: requestedLine,
        ready: !isLoading && !error && displayMode === 'file' && displayedText !== null,
        contentKey: `${sessionId}:${filePath}:${displayedText?.length ?? 0}`,
    });

    if (isLoading) {
        // A length the machine reported is the difference between "working" and "has it told us
        // anything?"; without one the spinner is the honest answer.
        const fraction = progress && progress.total > 0
            ? Math.min(1, progress.written / progress.total)
            : null;
        return (
            <View style={{
                flex: 1,
                backgroundColor: theme.colors.surface,
                justifyContent: 'center',
                alignItems: 'center',
                paddingHorizontal: 32,
            }}>
                {fraction === null
                    ? <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    : (
                        <View style={{
                            width: '100%',
                            maxWidth: 280,
                            height: 4,
                            borderRadius: 2,
                            backgroundColor: theme.colors.input.background,
                            overflow: 'hidden',
                        }}>
                            <View style={{
                                width: `${Math.round(fraction * 100)}%`,
                                height: '100%',
                                borderRadius: 2,
                                backgroundColor: theme.colors.textLink,
                            }} />
                        </View>
                    )}
                <Text style={{
                    marginTop: 16,
                    fontSize: 16,
                    color: theme.colors.textSecondary,
                    ...Typography.default()
                }}>
                    {t('files.loadingFile', { fileName })}
                </Text>
                {fraction !== null && (
                    <Text style={{
                        marginTop: 6,
                        fontSize: 13,
                        color: theme.colors.textSecondary,
                        ...Typography.default()
                    }}>
                        {`${formatBytes(progress!.written)} / ${formatBytes(progress!.total)}`}
                    </Text>
                )}
            </View>
        );
    }

    if (error) {
        return (
            <View style={{ 
                flex: 1, 
                backgroundColor: theme.colors.surface,
                justifyContent: 'center', 
                alignItems: 'center',
                padding: 20
            }}>
                <Text style={{ 
                    fontSize: 18, 
                    fontWeight: 'bold',
                    color: theme.colors.textDestructive,
                    marginBottom: 8,
                    ...Typography.default('semiBold')
                }}>
                    {t('common.error')}
                </Text>
                <Text style={{ 
                    fontSize: 16, 
                    color: theme.colors.textSecondary,
                    textAlign: 'center',
                    ...Typography.default() 
                }}>
                    {error}
                </Text>
                <Pressable
                    onPress={() => setReloadToken((token) => token + 1)}
                    style={({ pressed }) => ({
                        marginTop: 20,
                        paddingHorizontal: 20,
                        paddingVertical: 10,
                        borderRadius: 10,
                        backgroundColor: theme.colors.input.background,
                        opacity: pressed ? 0.6 : 1,
                    })}
                >
                    <Text style={{
                        fontSize: 15,
                        color: theme.colors.textLink,
                        ...Typography.default('semiBold'),
                    }}>
                        {t('common.retry')}
                    </Text>
                </Pressable>
            </View>
        );
    }

    if (fileContent?.isBinary) {
        let preview: React.ReactNode;
        // SVG preview
        if (svgContent) {
            const svgHtml = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<style>html,body{margin:0;padding:16px;background:${theme.colors.surface};display:flex;justify-content:center;align-items:center;}svg{max-width:100%!important;height:auto!important;}</style>
</head><body>${svgContent}</body></html>`;
            // Web: use dangerouslySetInnerHTML directly (no WebView needed)
            preview = Platform.OS === 'web' ? (
                <View style={{ flex: 1, backgroundColor: theme.colors.surface }}>
                    {/* @ts-ignore */}
                    <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
                        dangerouslySetInnerHTML={{ __html: svgContent }} />
                </View>
            ) : (
                <NativeFileSvgView svgHtml={svgHtml} themeBg={theme.colors.surface} />
            );
        } else if (isImageFile(filePath) && localUri) {
            // Image preview, straight from the downloaded file — no base64 copy in JS memory.
            const imageWidth = Math.min(screenWidth - 32, 600);
            preview = (
                <ScrollView
                    style={{ flex: 1 }}
                    contentContainerStyle={{
                        justifyContent: 'center',
                        alignItems: 'center',
                        padding: 16,
                    }}
                    maximumZoomScale={3}
                    minimumZoomScale={1}
                >
                    <Image
                        source={{ uri: localUri }}
                        style={{
                            width: imageWidth,
                            height: imageWidth, // aspect ratio from image metadata would be better
                            resizeMode: 'contain',
                        }}
                    />
                </ScrollView>
            );
        } else if (isPdfFile(filePath) && localUri) {
            // Only WKWebView renders a PDF itself; elsewhere the Download action is the way in.
            preview = Platform.OS === 'ios'
                ? <NativeFilePdfView uri={localUri} themeBg={theme.colors.surface} />
                : (
                    <View style={styles.binaryMessage}>
                        <Text style={{
                            fontSize: 18,
                            fontWeight: 'bold',
                            color: theme.colors.textSecondary,
                            marginBottom: 8,
                            ...Typography.default('semiBold')
                        }}>
                            {t('files.binaryFile')}
                        </Text>
                        <Text style={{
                            fontSize: 14,
                            color: '#999',
                            textAlign: 'center',
                            marginTop: 8,
                            ...Typography.default()
                        }}>
                            {fileName}
                        </Text>
                    </View>
                );
        } else {
            preview = (
                <View style={styles.binaryMessage}>
                    <Text style={{
                        fontSize: 18,
                        fontWeight: 'bold',
                        color: theme.colors.textSecondary,
                        marginBottom: 8,
                        ...Typography.default('semiBold')
                    }}>
                        {t('files.binaryFile')}
                    </Text>
                    <Text style={{
                        fontSize: 16,
                        color: theme.colors.textSecondary,
                        textAlign: 'center',
                        ...Typography.default()
                    }}>
                        {t('files.cannotDisplayBinary')}
                    </Text>
                    <Text style={{
                        fontSize: 14,
                        color: '#999',
                        textAlign: 'center',
                        marginTop: 8,
                        ...Typography.default()
                    }}>
                        {fileName}
                    </Text>
                </View>
            );
        }

        return (
            <View style={{ flex: 1, backgroundColor: theme.colors.surface }}>
                <FileScreenHeader
                    filePath={filePath}
                    fileName={fileName}
                    busy={isPreparing}
                    onOpen={handleDownload}
                />
                {preview}
            </View>
        );
    }

    // The header's change letter is read from the patch the machine already answered with, so it
    // cannot disagree with the rows in diff mode.
    const changeState = diffContent ? diffChangeState(diffContent) : null;
    const diffLineStats = diffContent ? diffStats(diffContent) : null;

    return (
        <View
            testID="file-viewer"
            style={[expanded ? styles.containerExpanded : styles.container, { backgroundColor: theme.colors.surface }]}
        >
            
            {/* File path header */}
            <View style={{
                padding: 16,
                borderBottomWidth: Platform.select({ ios: 0.33, default: 1 }),
                borderBottomColor: theme.colors.divider,
                backgroundColor: theme.colors.surfaceHigh,
                flexDirection: 'row',
                alignItems: 'center'
            }}>
                <FileIcon fileName={fileName} size={20} />
                <Text
                    testID="file-header-path"
                    style={{
                        fontSize: 14,
                        color: theme.colors.textSecondary,
                        marginLeft: 8,
                        flex: 1,
                        ...Typography.mono()
                    }}
                >
                    {headerFilePath}
                </Text>
                {displayMode === 'file' && textLineCount > 0 ? (
                    <Text testID="file-line-count" style={{
                        marginLeft: 8,
                        fontSize: 12,
                        color: theme.colors.textSecondary,
                        ...Typography.mono(),
                    }}>
                        {t('files.lineCount', { count: textLineCount })}
                    </Text>
                ) : null}
                <DiffHeaderActions
                    prefix="file"
                    changeState={changeState}
                    stats={displayMode === 'diff' ? diffLineStats : null}
                    wrapLines={wrapLines}
                    onToggleWrap={(displayMode === 'file' ? fullText !== null : diffContent !== null)
                        ? () => setWrapLines((value) => !value)
                        : undefined}
                    expanded={expanded}
                    onToggleExpand={() => setExpanded((value) => !value)}
                    expandStyle="screen"
                />
            </View>

            {/* Toggle buttons for File/Diff view */}
            {diffContent && (
                <View style={{
                    flexDirection: 'row',
                    paddingHorizontal: 16,
                    paddingVertical: 12,
                    borderBottomWidth: Platform.select({ ios: 0.33, default: 1 }),
                    borderBottomColor: theme.colors.divider,
                    backgroundColor: theme.colors.surface
                }}>
                    <Pressable
                        testID="file-mode-diff"
                        onPress={() => setDisplayMode('diff')}
                        style={{
                            paddingHorizontal: 16,
                            paddingVertical: 8,
                            borderRadius: 8,
                            backgroundColor: displayMode === 'diff' ? theme.colors.textLink : theme.colors.input.background,
                            marginRight: 8
                        }}
                    >
                        <Text style={{
                            fontSize: 14,
                            fontWeight: '600',
                            color: displayMode === 'diff' ? 'white' : theme.colors.textSecondary,
                            ...Typography.default()
                        }}>
                            {t('files.diff')}
                        </Text>
                    </Pressable>
                    
                    <Pressable
                        testID="file-mode-file"
                        onPress={() => setDisplayMode('file')}
                        style={{
                            paddingHorizontal: 16,
                            paddingVertical: 8,
                            borderRadius: 8,
                            backgroundColor: displayMode === 'file' ? theme.colors.textLink : theme.colors.input.background
                        }}
                    >
                        <Text style={{
                            fontSize: 14,
                            fontWeight: '600',
                            color: displayMode === 'file' ? 'white' : theme.colors.textSecondary,
                            ...Typography.default()
                        }}>
                            {t('files.file')}
                        </Text>
                    </Pressable>
                </View>
            )}
            
            {displayMode === 'file' && textTruncated ? (
                <Text testID="file-truncated" style={{
                    paddingHorizontal: 16,
                    paddingVertical: 8,
                    fontSize: 12,
                    color: theme.colors.textSecondary,
                    backgroundColor: theme.colors.surfaceHigh,
                    ...Typography.default(),
                }}>
                    {t('files.truncated')}
                </Text>
            ) : null}

            {/* Content display */}
            {displayMode === 'file' && isHtmlFile(filePath) && fileContent?.content ? (
                // A page needs a viewport, not scroll content. Inside the ScrollView below its
                // height is unbounded, and an iframe asking for 100% resolves to nothing: the
                // page loads with nowhere to draw, which reads as "it never finished loading".
                <HtmlPagePreview url={previewUrl} html={fileContent.content} themeBg={theme.colors.surface} />
            ) : (
                <ScrollView
                    ref={scrollViewRef}
                    testID="file-scroll"
                    style={{ flex: 1 }}
                    contentContainerStyle={{ padding: 16 }}
                    showsVerticalScrollIndicator={true}
                >
                    {displayMode === 'diff' && diffContent ? (
                        wrapLines ? (
                            <DiffText diffContent={diffContent} wrapLines language={language} collapseAfter={600} />
                        ) : (
                            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                                <DiffText diffContent={diffContent} language={language} collapseAfter={600} />
                            </ScrollView>
                        )
                    ) : displayMode === 'file' && displayedText !== null ? (
                        <FileTextViewer
                            code={displayedText}
                            language={language}
                            wrap={wrapLines}
                            selectable={true}
                        />
                    ) : displayMode === 'file' && fileContent && !fileContent.content ? (
                        <Text style={{
                            fontSize: 16,
                            color: theme.colors.textSecondary,
                            fontStyle: 'italic',
                            ...Typography.default()
                        }}>
                            {t('files.fileEmpty')}
                        </Text>
                    ) : !diffContent && !fileContent?.content ? (
                        <Text style={{
                            fontSize: 16,
                            color: theme.colors.textSecondary,
                            fontStyle: 'italic',
                            ...Typography.default()
                        }}>
                            {t('files.noChanges')}
                        </Text>
                    ) : null}
                </ScrollView>
            )}
        </View>
    );
}

/**
 * The bar binary previews share: what the file is, and the one action that gets it off the machine.
 *
 * The text view already has this header and its own Diff/File toggle; the previews that fill the
 * screen had none, so a file the App could not draw was also a file it offered no way to open.
 */
const FileScreenHeader = React.memo(({ filePath, fileName, busy, onOpen }: {
    filePath: string;
    fileName: string;
    busy: boolean;
    onOpen: () => void;
}) => {
    const { theme } = useUnistyles();
    return (
        <View style={{
            flexDirection: 'row',
            alignItems: 'center',
            paddingHorizontal: 16,
            paddingVertical: 10,
            borderBottomWidth: Platform.select({ ios: 0.33, default: 1 }),
            borderBottomColor: theme.colors.divider,
            backgroundColor: theme.colors.surfaceHigh,
        }}>
            <FileIcon fileName={fileName} size={20} />
            <Text numberOfLines={1} style={{
                flex: 1,
                marginLeft: 8,
                fontSize: 13,
                color: theme.colors.textSecondary,
                ...Typography.mono(),
            }}>
                {filePath}
            </Text>
            <Pressable
                onPress={onOpen}
                disabled={busy}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={t('files.download')}
                style={({ pressed }) => ({
                    flexDirection: 'row',
                    alignItems: 'center',
                    marginLeft: 12,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: 8,
                    backgroundColor: theme.colors.input.background,
                    opacity: busy ? 0.5 : pressed ? 0.6 : 1,
                })}
            >
                {busy
                    ? <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    : <Ionicons name="download-outline" size={16} color={theme.colors.textLink} />}
                <Text style={{
                    marginLeft: 6,
                    fontSize: 13,
                    color: theme.colors.textLink,
                    ...Typography.default('semiBold'),
                }}>
                    {t('files.download')}
                </Text>
            </Pressable>
        </View>
    );
});

/**
 * A PDF the viewer draws itself, on the platform whose webview can.
 *
 * A local file, because the bytes came over the session's `readFile` RPC and never had a URL of
 * their own. iOS renders it in place; other platforms have no equivalent, and there the header's
 * Download hands the file to whatever the device uses instead.
 */
function NativeFilePdfView({ uri, themeBg }: { uri: string; themeBg: string }) {
    const [WebViewComp, setWebViewComp] = React.useState<any>(null);
    React.useEffect(() => { import('react-native-webview').then(m => setWebViewComp(() => m.WebView)); }, []);
    const directory = uri.slice(0, uri.lastIndexOf('/') + 1);
    return (
        <View style={{ flex: 1, backgroundColor: themeBg }}>
            {WebViewComp
                ? <WebViewComp
                    source={{ uri }}
                    style={{ flex: 1, backgroundColor: themeBg }}
                    originWhitelist={['*']}
                    allowFileAccess={true}
                    allowingReadAccessToURL={directory}
                    scrollEnabled={true}
                />
                : <ActivityIndicator size="small" color="#999" style={{ marginTop: 24 }} />}
        </View>
    );
}

// Dynamic WebView wrapper (unsupported on Linux/Tauri)
function NativeFileSvgView({ svgHtml, themeBg }: { svgHtml: string; themeBg: string }) {
    const [WebViewComp, setWebViewComp] = React.useState<any>(null);
    React.useEffect(() => { import('react-native-webview').then(m => setWebViewComp(() => m.WebView)); }, []);
    return (
        <View style={{ flex: 1, backgroundColor: themeBg }}>
            {WebViewComp
                ? <WebViewComp source={{ html: svgHtml }} style={{ flex: 1, backgroundColor: themeBg }} scrollEnabled={true} />
                : null}
        </View>
    );
}

/**
 * An HTML file drawn as the page it is, instead of as its markup.
 *
 * Two reasons this exists rather than feeding the source to the highlighter: a page is meant to
 * be seen, and a self-contained page of a few hundred kilobytes tokenizes into a leaf per token —
 * enough nested `<Text>` to leave the webview blank while it lays them out.
 *
 * On web/Tauri the frame is the browser's. It runs scripts and forms, but without same-origin, so
 * the page cannot read this App's storage or reach its DOM. Native has no iframe, so it uses the
 * same WebView the SVG preview does.
 */
function HtmlPagePreview({ url, html, themeBg }: { url: string | null; html: string; themeBg: string }) {
    if (Platform.OS !== 'web') {
        return <NativeFileHtmlView url={url} html={html} themeBg={themeBg} />;
    }
    return (
        <View style={{ flex: 1, backgroundColor: themeBg }}>
            {React.createElement('iframe', {
                ...(url ? { src: url } : { srcDoc: html }),
                // A URL preview is served by the daemon — a different origin from this App — so
                // `allow-same-origin` only makes the page same-origin with *its own* files, which
                // a runtime `fetch` and module scripts need. The byte-drawn fallback shares this
                // App's origin, and there the sandbox must keep that origin opaque.
                sandbox: url
                    ? 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals'
                    : 'allow-scripts allow-forms allow-popups allow-modals',
                title: 'HTML preview',
                style: {
                    flex: 1,
                    width: '100%',
                    height: '100%',
                    border: 'none',
                    backgroundColor: themeBg,
                },
            })}
        </View>
    );
}


/**
 * Pinch-to-zoom for pages that only listen for the wheel.
 *
 * These generated reports implement zoom as a `wheel` handler — a desktop gesture iOS never
 * produces — so on a phone a pinch does nothing at all. Their canvases also set
 * `touch-action: none` for their own pointer drags, which is exactly the surface a pinch lands
 * on. This turns two-finger moves into wheel events at the pinch centre, in steps of 1.2×: the
 * exponential handlers and the stepped ones read the same sign, so a step lets each page zoom at
 * its own rate. A page that handled the pinch itself has already called `preventDefault` by the
 * time this listener runs, and is left alone.
 */
const PINCH_TO_WHEEL_JS = `
(function () {
  if (window.__happyPinchToWheel) return;
  window.__happyPinchToWheel = true;
  var last = null;
  var step = Math.log(1.2);
  document.addEventListener('touchmove', function (e) {
    if (e.touches.length !== 2 || e.defaultPrevented) { last = null; return; }
    var a = e.touches[0], b = e.touches[1];
    var d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    if (!last) { last = d; return; }
    if (d <= 0 || last <= 0) { last = d; return; }
    var log = Math.log(d / last);
    last = d;
    var cx = (a.clientX + b.clientX) / 2;
    var cy = (a.clientY + b.clientY) / 2;
    var target = document.elementFromPoint(cx, cy) || document.body;
    while (Math.abs(log) >= step) {
      // A pinch out (scale > 1) zooms in, which every one of these pages reads as deltaY < 0.
      var deltaY = (log > 0 ? -1 : 1) * 114;
      target.dispatchEvent(new WheelEvent('wheel', {
        deltaY: deltaY, clientX: cx, clientY: cy, bubbles: true, cancelable: true,
      }));
      log -= (log > 0 ? step : -step);
    }
    e.preventDefault();
  }, { passive: false });
  document.addEventListener('touchend', function () { last = null; }, { passive: true });
  document.addEventListener('touchcancel', function () { last = null; }, { passive: true });
})();
`;

function NativeFileHtmlView({ url, html, themeBg }: { url: string | null; html: string; themeBg: string }) {
    const [WebViewComp, setWebViewComp] = React.useState<any>(null);
    React.useEffect(() => { import('react-native-webview').then(m => setWebViewComp(() => m.WebView)); }, []);
    return (
        <View style={{ flex: 1, backgroundColor: themeBg }}>
            {WebViewComp
                ? <WebViewComp
                    source={url ? { uri: url } : { html }}
                    style={{ flex: 1, backgroundColor: themeBg }}
                    originWhitelist={['*']}
                    javaScriptEnabled={true}
                    scrollEnabled={true}
                    injectedJavaScript={PINCH_TO_WHEEL_JS}
                />
                : null}
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        maxWidth: layout.maxWidth,
        alignSelf: 'center',
        width: '100%',
    },
    /** The reading column, removed: a preview that is a page uses the whole content area. */
    containerExpanded: {
        flex: 1,
        width: '100%',
    },
    /** What a preview shows when it has nothing to draw — centred under the shared header. */
    binaryMessage: {
        flex: 1,
        backgroundColor: theme.colors.surface,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 20,
    },
}));
