import type { TranslationStructure } from '../_default';

/**
 * Polish plural helper function
 * Polish has 3 plural forms: one, few, many
 * @param options - Object containing count and the three plural forms
 * @returns The appropriate form based on Polish plural rules
 */
function plural({ count, one, few, many }: { count: number; one: string; few: string; many: string }): string {
    const n = Math.abs(count);
    const n10 = n % 10;
    const n100 = n % 100;
    
    // Rule: 1 (but not 11)
    if (n === 1) return one;
    
    // Rule: 2-4 but not 12-14
    if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return few;
    
    // Rule: everything else (0, 5-19, 11, 12-14, etc.)
    return many;
}

/**
 * Polish translations for the Happy app
 * Must match the exact structure of the English translations
 */
export const pl: TranslationStructure = {
    tabs: {
        // Tab navigation labels
        inbox: 'Skrzynka',
        sessions: 'Terminale',
        settings: 'Ustawienia',
    },

    inbox: {
        // Inbox screen
        emptyTitle: 'Pusta skrzynka',
        emptyDescription: 'Połącz się z przyjaciółmi, aby zacząć udostępniać sesje',
        updates: 'Aktualizacje',
    },

    common: {
        // Simple string constants
        cancel: 'Anuluj',
        authenticate: 'Uwierzytelnij',
        save: 'Zapisz',
        saveAs: 'Zapisz jako',
        error: 'Błąd',
        success: 'Sukces',
        ok: 'OK',
        continue: 'Kontynuuj',
        back: 'Wstecz',
        create: 'Utwórz',
        rename: 'Zmień nazwę',
        reset: 'Resetuj',
        logout: 'Wyloguj',
        yes: 'Tak',
        no: 'Nie',
        discard: 'Odrzuć',
        version: 'Wersja',
        copied: 'Skopiowano',
        copy: 'Kopiuj',
        scanning: 'Skanowanie...',
        urlPlaceholder: 'https://example.com',
        home: 'Główna',
        message: 'Wiadomość',
        files: 'Pliki',
        fileViewer: 'Przeglądarka plików',
        loading: 'Ładowanie...',
        retry: 'Ponów',
        delete: 'Usuń',
        optional: 'opcjonalnie',
    },

    profile: {
        userProfile: 'Profil użytkownika',
        details: 'Szczegóły',
        firstName: 'Imię',
        lastName: 'Nazwisko',
        username: 'Nazwa użytkownika',
        status: 'Status',
    },


    status: {
        connected: 'połączono',
        connecting: 'łączenie',
        disconnected: 'rozłączono',
        error: 'błąd',
        auth_error: 'zaloguj się ponownie',
        online: 'online',
        backgroundTasks: 'zadania w tle',
        lan: 'LAN',
        offline: 'offline',
        lastSeen: ({ time }: { time: string }) => `ostatnio widziano ${time}`,
        permissionRequired: 'wymagane uprawnienie',
        restarting: 'Restartowanie…',
        deleting: 'Usuwanie…',
        activeNow: 'Aktywny teraz',
        unknown: 'nieznane',
        creating: 'Tworzenie…',
        archiving: 'Archiwizowanie…',
        applying: 'Stosowanie…',
        couldNotStart: 'Nie udało się uruchomić',
        couldNotArchive: 'Nie udało się zarchiwizować',
        couldNotApply: 'Nie udało się zastosować zmiany',
    },

    time: {
        justNow: 'teraz',
        minutesAgo: ({ count }: { count: number }) => `${count} ${plural({ count, one: 'minuta', few: 'minuty', many: 'minut' })} temu`,
        hoursAgo: ({ count }: { count: number }) => `${count} ${plural({ count, one: 'godzina', few: 'godziny', many: 'godzin' })} temu`,
        yesterday: 'wczoraj',
    },

    connect: {
        restoreAccount: 'Przywróć konto',
        enterSecretKey: 'Proszę wprowadzić klucz tajny',
        invalidSecretKey: 'Nieprawidłowy klucz tajny. Sprawdź i spróbuj ponownie.',
        enterUrlManually: 'Wprowadź URL ręcznie',
    },

    settings: {
        title: 'Ustawienia',
        connectedAccounts: 'Połączone konta',
        connectAccount: 'Połącz konto',
        github: 'GitHub',
        machines: 'Maszyny',
        features: 'Funkcje',
        social: 'Społeczność',
        account: 'Konto',
        accountSubtitle: 'Zarządzaj szczegółami konta',
        appearance: 'Wygląd',
        appearanceSubtitle: 'Dostosuj wygląd aplikacji',
        voiceAssistant: 'Asystent głosowy',
        voiceAssistantSubtitle: 'Konfiguruj preferencje interakcji głosowej',
        featuresTitle: 'Funkcje',
        featuresSubtitle: 'Włącz lub wyłącz funkcje aplikacji',
        developer: 'Deweloper',
        developerTools: 'Narzędzia deweloperskie',
        about: 'O aplikacji',
        aboutFooter: 'Happy Coder to mobilny klient Codex i Claude Code. Jest w pełni szyfrowany end-to-end, a Twoje konto jest przechowywane tylko na Twoim urządzeniu. Nie jest powiązany z Anthropic.',
        whatsNew: 'Co nowego',
        whatsNewSubtitle: 'Zobacz najnowsze aktualizacje i ulepszenia',
        reportIssue: 'Zgłoś problem',
        privacyPolicy: 'Polityka prywatności',
        termsOfService: 'Warunki użytkowania',
        eula: 'EULA',
        supportUs: 'Wesprzyj nas',
        supportUsSubtitlePro: 'Dziękujemy za wsparcie!',
        supportUsSubtitle: 'Wesprzyj rozwój projektu',
        scanQrCodeToAuthenticate: 'Zeskanuj kod QR, aby się uwierzytelnić',
        githubConnected: ({ login }: { login: string }) => `Połączono jako @${login}`,
        connectGithubAccount: 'Połącz konto GitHub',
        claudeAuthSuccess: 'Pomyślnie połączono z Claude',
        exchangingTokens: 'Wymiana tokenów...',
        usage: 'Użycie',
        usageSubtitle: 'Zobacz użycie API i koszty',
        profiles: 'Profile',
        profilesSubtitle: 'Zarządzaj profilami zmiennych środowiskowych dla sesji',

        // Dynamic settings messages
        accountConnected: ({ service }: { service: string }) => `Konto ${service} połączone`,
        machineStatus: ({ name, status }: { name: string; status: 'online' | 'offline' }) =>
            `${name} jest ${status === 'online' ? 'online' : 'offline'}`,
        featureToggled: ({ feature, enabled }: { feature: string; enabled: boolean }) =>
            `${feature} ${enabled ? 'włączona' : 'wyłączona'}`,
    },

    settingsAppearance: {
        // Appearance settings screen
        theme: 'Motyw',
        themeDescription: 'Wybierz preferowaną kolorystykę',
        themeOptions: {
            adaptive: 'Adaptacyjny',
            light: 'Jasny',
            dark: 'Ciemny',
        },
        themeDescriptions: {
            adaptive: 'Dopasuj do ustawień systemu',
            light: 'Zawsze używaj jasnego motywu',
            dark: 'Zawsze używaj ciemnego motywu',
        },
        display: 'Wyświetlanie',
        displayDescription: 'Kontroluj układ i odstępy',
        inlineToolCalls: 'Wbudowane wywołania narzędzi',
        inlineToolCallsDescription: 'Wyświetlaj wywołania narzędzi bezpośrednio w wiadomościach czatu',
        expandTodoLists: 'Rozwiń listy zadań',
        expandTodoListsDescription: 'Pokazuj wszystkie zadania zamiast tylko zmian',
        showLineNumbersInDiffs: 'Pokaż numery linii w różnicach',
        showLineNumbersInDiffsDescription: 'Wyświetlaj numery linii w różnicach kodu',
        showLineNumbersInToolViews: 'Pokaż numery linii w widokach narzędzi',
        showLineNumbersInToolViewsDescription: 'Wyświetlaj numery linii w różnicach widoków narzędzi',
        wrapLinesInDiffs: 'Zawijanie linii w różnicach',
        wrapLinesInDiffsDescription: 'Zawijaj długie linie zamiast przewijania poziomego w widokach różnic',
        alwaysShowContextSize: 'Zawsze pokazuj rozmiar kontekstu',
        alwaysShowContextSizeDescription: 'Wyświetlaj użycie kontekstu nawet gdy nie jest blisko limitu',
        avatarStyle: 'Styl awatara',
        avatarStyleDescription: 'Wybierz wygląd awatara sesji',
        avatarOptions: {
            pixelated: 'Pikselowy',
            gradient: 'Gradientowy',
            brutalist: 'Brutalistyczny',
        },
        showFlavorIcons: 'Pokaż ikony dostawcy AI',
        showFlavorIconsDescription: 'Wyświetlaj ikony dostawcy AI na awatarach sesji',
        compactSessionView: 'Kompaktowy widok sesji',
        compactSessionViewDescription: 'Pokazuj aktywne sesje w bardziej zwartym układzie',
    },

    settingsFeatures: {
        // Features settings screen
        experiments: 'Eksperymenty',
        experimentsDescription: 'Włącz eksperymentalne funkcje, które są nadal w rozwoju. Te funkcje mogą być niestabilne lub zmienić się bez ostrzeżenia.',
        experimentalFeatures: 'Funkcje eksperymentalne',
        experimentalFeaturesEnabled: 'Funkcje eksperymentalne włączone',
        experimentalFeaturesDisabled: 'Używane tylko stabilne funkcje',
        webFeatures: 'Funkcje webowe',
        webFeaturesDescription: 'Funkcje dostępne tylko w wersji webowej aplikacji.',
        enterToSend: 'Enter aby wysłać',
        enterToSendEnabled: 'Naciśnij Enter, aby wysłać (Shift+Enter dla nowej linii)',
        enterToSendDisabled: 'Enter wstawia nową linię',
        commandPalette: 'Paleta poleceń',
        commandPaletteEnabled: 'Naciśnij ⌘K, aby otworzyć',
        commandPaletteDisabled: 'Szybki dostęp do poleceń wyłączony',
        markdownCopyV2: 'Markdown Copy v2',
        markdownCopyV2Subtitle: 'Długie naciśnięcie otwiera modal kopiowania',
        hideInactiveSessions: 'Ukryj nieaktywne sesje',
        hideInactiveSessionsSubtitle: 'Wyświetlaj tylko aktywne czaty na liście',
        enhancedSessionWizard: 'Ulepszony kreator sesji',
        enhancedSessionWizardEnabled: 'Aktywny launcher z profilem',
        enhancedSessionWizardDisabled: 'Używanie standardowego launchera sesji',
    },

    errors: {
        networkError: 'Wystąpił błąd sieci',
        serverError: 'Wystąpił błąd serwera',
        unknownError: 'Wystąpił nieznany błąd',
        channelCannotServeAction: 'Ta czynność idzie przez serwer, który jest wyłączony w ustawieniach kanałów',
        connectionTimeout: 'Przekroczono czas oczekiwania na połączenie',
        authenticationFailed: 'Uwierzytelnienie nie powiodło się',
        permissionDenied: 'Brak uprawnień',
        fileNotFound: 'Plik nie został znaleziony',
        invalidFormat: 'Nieprawidłowy format',
        operationFailed: 'Operacja nie powiodła się',
        tryAgain: 'Spróbuj ponownie',
        contactSupport: 'Skontaktuj się z pomocą techniczną, jeśli problem będzie się powtarzał',
        sessionNotFound: 'Sesja nie została znaleziona',
        voiceSessionFailed: 'Nie udało się uruchomić sesji głosowej',
        voiceServiceUnavailable: 'Usługa głosowa jest tymczasowo niedostępna',
        oauthInitializationFailed: 'Nie udało się zainicjować przepływu OAuth',
        tokenStorageFailed: 'Nie udało się zapisać tokenów uwierzytelniania',
        oauthStateMismatch: 'Weryfikacja bezpieczeństwa nie powiodła się. Spróbuj ponownie',
        tokenExchangeFailed: 'Nie udało się wymienić kodu autoryzacji',
        oauthAuthorizationDenied: 'Autoryzacja została odrzucona',
        webViewLoadFailed: 'Nie udało się załadować strony uwierzytelniania',
        failedToLoadProfile: 'Nie udało się załadować profilu użytkownika',
        userNotFound: 'Użytkownik nie został znaleziony',
        sessionDeleted: 'Sesja została usunięta',
        sessionDeletedDescription: 'Ta sesja została trwale usunięta',

        // Error functions with context
        fieldError: ({ field, reason }: { field: string; reason: string }) =>
            `${field}: ${reason}`,
        validationError: ({ field, min, max }: { field: string; min: number; max: number }) =>
            `${field} musi być między ${min} a ${max}`,
        retryIn: ({ seconds }: { seconds: number }) =>
            `Ponów próbę za ${seconds} ${plural({ count: seconds, one: 'sekundę', few: 'sekundy', many: 'sekund' })}`,
        errorWithCode: ({ message, code }: { message: string; code: number | string }) =>
            `${message} (Błąd ${code})`,
        disconnectServiceFailed: ({ service }: { service: string }) => 
            `Nie udało się rozłączyć ${service}`,
        connectServiceFailed: ({ service }: { service: string }) =>
            `Nie udało się połączyć z ${service}. Spróbuj ponownie.`,
        failedToLoadFriends: 'Nie udało się załadować listy przyjaciół',
        failedToAcceptRequest: 'Nie udało się zaakceptować zaproszenia do znajomych',
        failedToRejectRequest: 'Nie udało się odrzucić zaproszenia do znajomych',
        failedToRemoveFriend: 'Nie udało się usunąć przyjaciela',
        searchFailed: 'Wyszukiwanie nie powiodło się. Spróbuj ponownie.',
        failedToSendRequest: 'Nie udało się wysłać zaproszenia do znajomych',
    },

    newSession: {
        // Used by new-session screen and launch flows
        title: 'Rozpocznij nową sesję',
        noWorktree: 'Bez worktree',
        placeholder: 'Planuj, pytaj, buduj…',
        desktopSession: 'Sesja na pulpicie',
        projectLabel: 'Projekt',
        harnessLabel: 'Harness',
        worktreeLabel: 'Worktree',
        sessionNote: 'Sesja to agent pracujący w jednym folderze na Twoim komputerze, tak jakbyś uruchomił go w terminalu.',
        askAgent: ({ name }: { name: string }) => `Zapytaj ${name}`,
        selectMachine: 'Wybierz komputer',
        selectDirectory: 'Wybierz katalog',
        noMachinesFound: 'Nie znaleziono maszyn. Najpierw uruchom sesję Happy na swoim komputerze.',
        allMachinesOffline: 'Wszystkie maszyny są offline',
        machineDetails: 'Zobacz szczegóły maszyny →',
        directoryDoesNotExist: 'Katalog nie został znaleziony',
        createDirectoryConfirm: ({ directory }: { directory: string }) => `Katalog ${directory} nie istnieje. Czy chcesz go utworzyć?`,
        sessionStarted: 'Sesja rozpoczęta',
        sessionStartedMessage: 'Sesja została pomyślnie rozpoczęta.',
        sessionSpawningFailed: 'Tworzenie sesji nie powiodło się - nie zwrócono ID sesji.',
        failedToStart: 'Nie udało się uruchomić sesji. Upewnij się, że daemon działa na docelowej maszynie.',
        sessionTimeout: 'Przekroczono czas uruchamiania sesji. Maszyna może działać wolno lub daemon może nie odpowiadać.',
        notConnectedToServer: 'Brak połączenia z serwerem. Sprawdź połączenie internetowe.',
        startingSession: 'Rozpoczynanie sesji...',
        startNewSessionInFolder: 'Nowa sesja tutaj',
        noMachineSelected: 'Proszę wybrać maszynę do rozpoczęcia sesji',
        noPathSelected: 'Proszę wybrać katalog do rozpoczęcia sesji',
        sessionType: {
            title: 'Typ sesji',
            simple: 'Prosta',
            worktree: 'Worktree',
            comingSoon: 'Wkrótce dostępne',
        },
        worktree: {
            creating: ({ name }: { name: string }) => `Tworzenie worktree '${name}'...`,
            notGitRepo: 'Worktree wymaga repozytorium git',
            failed: ({ error }: { error: string }) => `Nie udało się utworzyć worktree: ${error}`,
            success: 'Worktree został utworzony pomyślnie',
        },
        sessionReadyMessage: 'Sesja gotowa. Dotknij jej na liście, aby otworzyć.',
        sessionCreatedPending: 'Sesja została utworzona na maszynie; wkrótce pojawi się na liście.',
    },

    sessionHistory: {
        // Used by session history screen
        title: 'Historia sesji',
        empty: 'Nie znaleziono sesji',
        today: 'Dzisiaj',
        yesterday: 'Wczoraj',
        daysAgo: ({ count }: { count: number }) => `${count} ${plural({ count, one: 'dzień', few: 'dni', many: 'dni' })} temu`,
        viewAll: 'Zobacz wszystkie sesje',
    },

    session: {
        inputPlaceholder: 'Wpisz wiadomość...',
        peerMessage: 'Z innej sesji Claude',
        thinking: 'Myśli',
        working: 'Pracuje',
        callingTools: 'Wywoływanie narzędzi',
        hideTraces: 'Ukryj kroki',
        viewTraces: 'Pokaż kroki',
        subagents: "Subagenci",
        subagentStream: "Subagent",
        noSubagents: "Nie ma jeszcze subagentów",
        encrypting: 'nawiązywanie połączenia…',
        backgroundTasks: 'Zadania w tle',
        activityScheduled: 'Zaplanowane',
        activityEmpty: 'Brak aktywnej pracy',
        activityChanges: 'Zmiany',
        sessionSettings: 'Ustawienia sesji',
        activityPanel: 'Panel aktywności',
        activityOnce: 'jednorazowo',
        activityAgents: 'Agenci',
        activityMonitors: 'Monitory',
        activityGoals: 'Cele',
        activityShell: 'Polecenia w tle',
        activityWorkflows: 'Przepływy pracy',
        activityWakeups: 'Wybudzenia',
        turnCompletedIn: ({ duration }: { duration: string }) => `Ukończono w ${duration}`,
        turnSteeredAfter: ({ duration }: { duration: string }) => `Sterowane po ${duration}`,
        turnCompleted: 'Ukończono',
        turnSteered: 'Sterowane',
        queuedPrompt: 'W kolejce',
        loadOlder: 'Wczytaj starsze',
        earlierToolCalls: ({ count }: { count: number }) => `${count} wcześniejszych wywołań`,
        showLess: 'Pokaż mniej',
    },

    commandPalette: {
        placeholder: 'Wpisz polecenie lub wyszukaj...',
    },

    server: {
        // Used by Server Configuration screen (app/(app)/server.tsx)
        serverConfiguration: 'Konfiguracja serwera',
        enterServerUrl: 'Proszę wprowadzić URL serwera',
        notValidHappyServer: 'To nie jest prawidłowy serwer Happy',
        changeServer: 'Zmień serwer',
        continueWithServer: 'Kontynuować z tym serwerem?',
        resetToDefault: 'Resetuj do domyślnego',
        resetServerDefault: 'Zresetować serwer do domyślnego?',
        validating: 'Sprawdzanie...',
        validatingServer: 'Sprawdzanie serwera...',
        serverReturnedError: 'Serwer zwrócił błąd',
        failedToConnectToServer: 'Nie udało się połączyć z serwerem',
        currentlyUsingCustomServer: 'Aktualnie używany jest niestandardowy serwer',
        customServerUrlLabel: 'URL niestandardowego serwera',
        advancedFeatureFooter: 'To jest zaawansowana funkcja. Zmieniaj serwer tylko jeśli wiesz, co robisz. Po zmianie serwera będziesz musiał się wylogować i zalogować ponownie.'
    },

    inspector: {
        activity: 'Aktywność',
        session: 'Sesja',
        files: 'Pliki',
        diff: 'Różnice',
        selectFile: 'Wybierz zmieniony plik, aby zobaczyć diff',
    },
    sessionInfo: {
        // Used by Session Info screen (app/(app)/session/[id]/info.tsx)
        killSession: 'Zakończ sesję',
        killSessionConfirm: 'Czy na pewno chcesz zakończyć tę sesję?',
        archiveSession: 'Zarchiwizuj sesję',
        archiveSessionConfirm: 'Czy na pewno chcesz zarchiwizować tę sesję?',
        restartSession: 'Uruchom ponownie sesję',
        restartSessionSubtitle: 'Dostępna jest nowsza wersja CLI. Uruchom ponownie, aby zaktualizować.',
        needsDesktop: 'Ta sesja wymaga zalogowania do sesji pulpitu na tej maszynie. Zaloguj się tam i spróbuj ponownie.',
        restartInDesktop: 'Uruchom ponownie w sesji pulpitu',
        restartSessionConfirm: 'Sesja zostanie uruchomiona ponownie z nowszą wersją CLI.',
        noMachineId: 'ID maszyny niedostępne dla tej sesji',
        failedToRestartSession: 'Nie udało się uruchomić ponownie sesji',
        happySessionIdCopied: 'ID sesji Happy skopiowane do schowka',
        failedToCopySessionId: 'Nie udało się skopiować ID sesji Happy',
        happySessionId: 'ID sesji Happy',
        claudeCodeSessionId: 'ID sesji Claude Code',
        claudeCodeSessionIdCopied: 'ID sesji Claude Code skopiowane do schowka',
        aiProvider: 'Dostawca AI',
        aiProviderName: {
            claude: 'Claude',
            codex: 'Codex',
            cursor: 'Cursor',
            gemini: 'Gemini',
        },
        failedToCopyClaudeCodeSessionId: 'Nie udało się skopiować ID sesji Claude Code',
        metadataCopied: 'Metadane skopiowane do schowka',
        failedToCopyMetadata: 'Nie udało się skopiować metadanych',
        failedToKillSession: 'Nie udało się zakończyć sesji',
        failedToArchiveSession: 'Nie udało się zarchiwizować sesji',
        archiveUnsupported: "Ta wersja maszyny nie obsługuje archiwizowania sesji.",
        connectionStatus: 'Status połączenia',
        channelAuto: 'Automatycznie',
        channelServer: 'Serwer',
        channelRelay: 'Przekaźnik',
        channelWhyServerDownRelay: 'Serwer niedostępny, używany jest publiczny przekaźnik',
        channelWhyByPriority: 'Wybrano według priorytetu kanałów',
        channelPinned: 'Przypięto ręcznie',
        channelWhyReachable: 'Sesja obsługuje LAN, a maszyna jest w tej sieci',
        channelWhyNotDeclared: 'Sesja nie obsługuje LAN, uruchom ją ponownie',
        channelWhyNotOnNetwork: 'Maszyny nie widać w tej sieci',
        channelWhyDaemonAbsent: 'Maszyna nie ma historii tej sesji; odczytywana jest kopia z serwera',
        channelWhyNoKey: 'Brak klucza tej maszyny na tym urządzeniu',
        channelWhyUnknown: 'Oczekiwanie na dane sesji',
        machineStatus: 'Stan maszyny',
        machineStatusDetail: ({ generation, observed }: { generation: number; observed: number }) =>
            `Wersja ${generation} · zaobserwowano ${observed}`,
        created: 'Utworzono',
        modelLabel: 'Model',
        lastUpdated: 'Ostatnia aktualizacja',
        sequence: 'Sekwencja',
        sequenceSubtitle: 'Wewnętrzny seq wiadomości sesji (monotonicznie rosnący per sesja; taki sam jak Session.seq serwera)',
        quickActions: 'Szybkie akcje',
        viewMachine: 'Zobacz maszynę',
        viewMachineSubtitle: 'Zobacz szczegóły maszyny i sesje',
        killSessionSubtitle: 'Natychmiastowo zakończ sesję',
        archiveSessionSubtitle: 'Zarchiwizuj tę sesję i zatrzymaj ją',
        metadata: 'Metadane',
        host: 'Host',
        path: 'Ścieżka',
        operatingSystem: 'System operacyjny',
        processId: 'ID procesu',
        happyHome: 'Katalog domowy Happy',
        copyMetadata: 'Kopiuj metadane',
        agentState: 'Stan agenta',
        controlledByUser: 'Kontrolowany przez użytkownika',
        pendingRequests: 'Oczekujące żądania',
        activity: 'Aktywność',
        thinking: 'Myśli',
        thinkingSince: 'Myśli od',
        cliVersion: 'Wersja CLI',
        cliVersionOutdated: 'Wymagana aktualizacja CLI',
        cliVersionOutdatedMessage: ({ currentVersion, requiredVersion }: { currentVersion: string; requiredVersion: string }) =>
            `Zainstalowana wersja ${currentVersion}. Zaktualizuj do ${requiredVersion} lub nowszej`,
        updateCliInstructions: 'Proszę uruchomić npm install -g happy-coder@latest',
        deleteSession: 'Usuń sesję',
        deleteSessionSubtitle: 'Trwale usuń tę sesję',
        deleteSessionConfirm: 'Usunąć sesję na stałe?',
        deleteSessionWarning: 'Ta operacja jest nieodwracalna. Wszystkie wiadomości i dane powiązane z tą sesją zostaną trwale usunięte.',
        failedToDeleteSession: 'Nie udało się usunąć sesji',
        sessionDeleted: 'Sesja została pomyślnie usunięta',
        rebuildMessageCache: 'Odbuduj pamięć podręczną wiadomości',
        rebuildMessageCacheSubtitle: 'Wyczyść buforowane wiadomości i pobierz ponownie z serwera',
        cachedLastSeq: ({ seq }: { seq: number }) => `Buforowany ostatni seq: ${seq}`,
        rebuildMessageCacheConfirm: 'Spowoduje to wyczyszczenie lokalnej pamięci podręcznej wiadomości i ponowne załadowanie wszystkich wiadomości z serwera. Kontynuować?',
    },

    components: {
        emptyMainScreen: {
            // Used by EmptyMainScreen component
            readyToCode: 'Gotowy do kodowania?',
            installCli: 'Zainstaluj Happy CLI',
            runIt: 'Uruchom je',
            scanQrCode: 'Zeskanuj kod QR',
            openCamera: 'Otwórz kamerę',
        },
    },

    sandbox: {
        isolationTitle: 'Sandbox Isolation',
        isolation: {
            off: 'Off',
            strict: 'Strict',
            workspace: 'Workspace',
            custom: 'Custom',
        },
        isolationOffDesc: 'No sandbox restrictions',
        isolationStrictDesc: 'Full filesystem and network isolation',
        isolationWorkspaceDesc: 'Sandbox limited to workspace directory',
        isolationCustomDesc: 'Custom sandbox rules',
    },

    agentInput: {
        permissionMode: {
            title: 'TRYB UPRAWNIEŃ',
            default: 'Domyślny',
            acceptEdits: 'Akceptuj edycje',
            plan: 'Tryb planowania',
            bypassPermissions: 'Tryb YOLO',
            badgeAcceptAllEdits: 'Akceptuj wszystkie edycje',
            badgeBypassAllPermissions: 'Omiń wszystkie uprawnienia',
            badgePlanMode: 'Tryb planowania',
        },
        agent: {
            claude: 'Claude',
            codex: 'Codex',
            cursor: 'Cursor',
            cursorAcp: 'Cursor ACP',
            gemini: 'Gemini',
        },
        model: {
            title: 'MODEL',
            maxMode: 'Max',
            configureInCli: 'Skonfiguruj modele w ustawieniach CLI',
        },
        profile: {
            title: 'PROFIL ŚRODOWISKA',
            none: 'Brak Profilu',
            manage: 'Zarządzaj profilami…',
        },
        profileLabel: 'Profil',
        stopHold: 'Przytrzymaj, aby zatrzymać',
        modelLabel: 'Model',
        effortLabel: 'Wysiłek',
        attach: 'Załącz',
        attachPhotos: 'Zdjęcia',
        attachFiles: 'Pliki',
        thinkingEffort: 'Wysiłek myślenia',
        codexPermissionMode: {
            title: 'TRYB UPRAWNIEŃ CODEX',
            default: 'Ustawienia CLI',
            readOnly: 'Read Only Mode',
            safeYolo: 'Safe YOLO',
            yolo: 'YOLO',
            badgeReadOnly: 'Read Only Mode',
            badgeSafeYolo: 'Safe YOLO',
            badgeYolo: 'YOLO',
        },
        cursorPermissionMode: {
            title: 'TRYB WYKONANIA CURSOR',
            default: 'Domyślny',
            plan: 'Plan (tylko odczyt)',
            ask: 'Pytania (Q&A)',
            force: 'Wymuś zezwolenia',
            badgePlan: 'Plan',
            badgeAsk: 'Pytania',
            badgeForce: 'Wymuś',
        },
        cursorModel: {
            default: 'Domyślny',
            auto: 'Auto',
        },
        codexModel: {
            sol: 'Sol',
            astra: 'Astra',
            terra: 'Terra',
            luna: 'Luna',
            title: 'CODEX MODEL',
            gpt5CodexLow: 'gpt-5-codex low',
            gpt5CodexMedium: 'gpt-5-codex medium',
            gpt5CodexHigh: 'gpt-5-codex high',
            gpt5Minimal: 'GPT-5 Minimal',
            gpt5Low: 'GPT-5 Low',
            gpt5Medium: 'GPT-5 Medium',
            gpt5High: 'GPT-5 High',
        },
        geminiPermissionMode: {
            title: 'TRYB UPRAWNIEŃ GEMINI',
            default: 'Domyślny',
            readOnly: 'Tylko do odczytu',
            safeYolo: 'Bezpieczny YOLO',
            yolo: 'YOLO',
            badgeReadOnly: 'Tylko do odczytu',
            badgeSafeYolo: 'Bezpieczny YOLO',
            badgeYolo: 'YOLO',
        },
        context: {
            remaining: ({ percent }: { percent: number }) => `Pozostało ${percent}%`,
        },
        suggestion: {
            fileLabel: 'PLIK',
            folderLabel: 'FOLDER',
        },
        sandbox: {
            isolationTitle: 'Sandbox Isolation',
            off: 'Off',
            strict: 'Strict (project only)',
            workspace: 'Workspace',
            custom: 'Custom',
        },
        noMachinesAvailable: 'Brak maszyn',
    },

    machineLauncher: {
        showLess: 'Pokaż mniej',
        showAll: ({ count }: { count: number }) => `Pokaż wszystkie (${count} ${plural({ count, one: 'ścieżka', few: 'ścieżki', many: 'ścieżek' })})`,
        enterCustomPath: 'Wprowadź niestandardową ścieżkę',
        offlineUnableToSpawn: 'Nie można utworzyć nowej sesji, offline',
    },

    sidebar: {
        sessionsTitle: 'Happy',
        newChat: 'Nowy czat',
        toggle: 'Przełącz panel boczny',
    },

    toolView: {
        input: 'Wejście',
        output: 'Wyjście',
    },

    tools: {


        countdown: {

            in: ({ time }: { time: string }) => `za ${time}`,

            due: 'już teraz',

        },
        fullView: {
            description: 'Opis',
            inputParams: 'Parametry wejściowe',
            output: 'Wyjście',
            error: 'Błąd',
            completed: 'Narzędzie ukończone pomyślnie',
            noOutput: 'Nie wygenerowano żadnego wyjścia',
            running: 'Narzędzie działa...',
            rawJsonDevMode: 'Surowy JSON (tryb deweloperski)',
        },
        taskView: {
            initializing: 'Inicjalizacja agenta...',
            moreTools: ({ count }: { count: number }) => `+${count} ${plural({ count, one: 'więcej narzędzie', few: 'więcej narzędzia', many: 'więcej narzędzi' })}`,
        },
        agentView: {
            prompt: 'Prompt',
            agentTools: 'Użyte narzędzia',
            output: 'Wyjście agenta',
            result: 'Wynik',
        },
        multiEdit: {
            editNumber: ({ index, total }: { index: number; total: number }) => `Edycja ${index} z ${total}`,
            replaceAll: 'Zamień wszystkie',
        },
        names: {
            task: 'Zadanie',
            terminal: 'Terminal',
            searchFiles: 'Wyszukaj pliki',
            search: 'Wyszukaj',
            searchContent: 'Wyszukaj zawartość',
            listFiles: 'Lista plików',
            planProposal: 'Propozycja planu',
            readFile: 'Czytaj plik',
            editFile: 'Edytuj plik',
            writeFile: 'Zapisz plik',
            fetchUrl: 'Pobierz URL',
            readNotebook: 'Czytaj notatnik',
            editNotebook: 'Edytuj notatnik',
            todoList: 'Lista zadań',
            webSearch: 'Wyszukiwanie w sieci',
            reasoning: 'Rozumowanie',
            applyChanges: 'Zaktualizuj plik',
            viewDiff: 'Bieżące zmiany pliku',
            question: 'Pytanie',
            agent: 'Agent',
            skill: 'Skill',
            sendMessage: 'Wyślij wiadomość',
            listAgents: 'Agenci',
            taskDetails: 'Zadanie',
            enterWorktree: 'Wejdź do worktree',
            exitWorktree: 'Wyjdź z worktree',
            notification: 'Powiadomienie',
            designSync: 'Synchronizacja designu',
        },
        sendMessage: {
            to: ({ name }: { name: string }) => `Do ${name}`,
            sending: 'wysyłanie',
            sent: 'wysłano',
            failed: 'błąd',
        },
        desc: {
            terminalCmd: ({ cmd }: { cmd: string }) => `Terminal(cmd: ${cmd})`,
            searchPattern: ({ pattern }: { pattern: string }) => `Wyszukaj(wzorzec: ${pattern})`,
            searchPath: ({ basename }: { basename: string }) => `Wyszukaj(ścieżka: ${basename})`,
            fetchUrlHost: ({ host }: { host: string }) => `Pobierz URL(url: ${host})`,
            editNotebookMode: ({ path, mode }: { path: string; mode: string }) => `Edytuj notatnik(plik: ${path}, tryb: ${mode})`,
            todoListCount: ({ count }: { count: number }) => `Lista zadań(liczba: ${count})`,
            webSearchQuery: ({ query }: { query: string }) => `Wyszukiwanie w sieci(zapytanie: ${query})`,
            grepPattern: ({ pattern }: { pattern: string }) => `grep(wzorzec: ${pattern})`,
            multiEditEdits: ({ path, count }: { path: string; count: number }) => `${path} (${count} ${plural({ count, one: 'edycja', few: 'edycje', many: 'edycji' })})`,
            readingFile: ({ file }: { file: string }) => `Odczytywanie ${file}`,
            writingFile: ({ file }: { file: string }) => `Zapisywanie ${file}`,
            modifyingFile: ({ file }: { file: string }) => `Modyfikowanie ${file}`,
            modifyingFiles: ({ count }: { count: number }) => `Modyfikowanie ${count} ${plural({ count, one: 'pliku', few: 'plików', many: 'plików' })}`,
            modifyingMultipleFiles: ({ file, count }: { file: string; count: number }) => `${file} i ${count} ${plural({ count, one: 'więcej', few: 'więcej', many: 'więcej' })}`,
            showingDiff: 'Pokazywanie zmian',
        },
        askUserQuestion: {
            submit: 'Wyślij odpowiedź',
            notAnswered: 'Bez odpowiedzi',
            multipleQuestions: ({ count }: { count: number }) => `${count} ${plural({ count, one: 'pytanie', few: 'pytania', many: 'pytań' })}`,
            other: 'Inne',
            otherDescription: 'Wpisz własną odpowiedź',
            otherPlaceholder: 'Wpisz swoją odpowiedź...',
        }
    },

    files: {
        searchPlaceholder: 'Wyszukaj pliki...',
        detachedHead: 'odłączony HEAD',
        summary: ({ staged, unstaged }: { staged: number; unstaged: number }) => `${staged} przygotowanych • ${unstaged} nieprzygotowanych`,
        notRepo: 'To nie jest repozytorium git',
        notUnderGit: 'Ten katalog nie jest pod kontrolą wersji git',
        searching: 'Wyszukiwanie plików...',
        noFilesFound: 'Nie znaleziono plików',
        noFilesInProject: 'Brak plików w projekcie',
        tryDifferentTerm: 'Spróbuj innego terminu wyszukiwania',
        searchResults: ({ count }: { count: number }) => `Wyniki wyszukiwania (${count})`,
        projectRoot: 'Katalog główny projektu',
        stagedChanges: ({ count }: { count: number }) => `Przygotowane zmiany (${count})`,
        unstagedChanges: ({ count }: { count: number }) => `Nieprzygotowane zmiany (${count})`,
        // File viewer strings
        loadingFile: ({ fileName }: { fileName: string }) => `Ładowanie ${fileName}...`,
        binaryFile: 'Plik binarny',
        cannotDisplayBinary: 'Nie można wyświetlić zawartości pliku binarnego',
        diff: 'Różnice',
        file: 'Plik',
        fileEmpty: 'Plik jest pusty',
        lineCount: ({ count }: { count: number }) => count === 1 ? '1 wiersz' : `${count} wierszy`,
        wrapLines: 'Zawijaj wiersze',
        truncated: 'Podgląd ograniczony do pierwszych 200 000 znaków',
        noChanges: 'Brak zmian do wyświetlenia',
        download: 'Pobierz',
        expand: 'Rozszerz',
        collapse: 'Zwiń',
        allFiles: 'Wszystkie pliki',
        recentFiles: 'Ostatnie',
    },

    settingsVoice: {
        // Voice settings screen
        languageTitle: 'Język',
        languageDescription: 'Wybierz preferowany język dla interakcji z asystentem głosowym. To ustawienie synchronizuje się na wszystkich Twoich urządzeniach.',
        preferredLanguage: 'Preferowany język',
        preferredLanguageSubtitle: 'Język używany do odpowiedzi asystenta głosowego',
        language: {
            searchPlaceholder: 'Wyszukaj języki...',
            title: 'Języki',
            footer: ({ count }: { count: number }) => `Dostępnych ${count} ${plural({ count, one: 'język', few: 'języki', many: 'języków' })}`,
            autoDetect: 'Automatyczne wykrywanie',
        }
    },

    settingsAccount: {
        // Account settings screen
        accountInformation: 'Informacje o koncie',
        status: 'Status',
        statusActive: 'Aktywny',
        statusNotAuthenticated: 'Nie uwierzytelniony',
        anonymousId: 'ID anonimowe',
        publicId: 'ID publiczne',
        notAvailable: 'Niedostępne',
        linkNewDevice: 'Połącz nowe urządzenie',
        linkNewDeviceSubtitle: 'Zeskanuj kod QR, aby połączyć urządzenie',
        profile: 'Profil',
        name: 'Nazwa',
        github: 'GitHub',
        tapToDisconnect: 'Dotknij, aby rozłączyć',
        server: 'Serwer',
        backup: 'Kopia zapasowa',
        backupDescription: 'Twój klucz tajny to jedyny sposób na odzyskanie konta. Zapisz go w bezpiecznym miejscu, takim jak menedżer haseł.',
        secretKey: 'Klucz tajny',
        tapToReveal: 'Dotknij, aby pokazać',
        tapToHide: 'Dotknij, aby ukryć',
        secretKeyLabel: 'KLUCZ TAJNY (DOTKNIJ, ABY SKOPIOWAĆ)',
        secretKeyCopied: 'Klucz tajny skopiowany do schowka. Przechowuj go w bezpiecznym miejscu!',
        secretKeyCopyFailed: 'Nie udało się skopiować klucza tajnego',
        privacy: 'Prywatność',
        privacyDescription: 'Pomóż ulepszyć aplikację, udostępniając anonimowe dane o użytkowaniu. Nie zbieramy żadnych informacji osobistych.',
        analytics: 'Analityka',
        analyticsDisabled: 'Dane nie są udostępniane',
        analyticsEnabled: 'Anonimowe dane o użytkowaniu są udostępniane',
        dangerZone: 'Strefa niebezpieczna',
        logout: 'Wyloguj',
        logoutSubtitle: 'Wyloguj się i wyczyść dane lokalne',
        logoutConfirm: 'Czy na pewno chcesz się wylogować? Upewnij się, że masz kopię zapasową klucza tajnego!',
    },

    settingsLanguage: {
        // Language settings screen
        title: 'Język',
        description: 'Wybierz preferowany język interfejsu aplikacji. To ustawienie zostanie zsynchronizowane na wszystkich Twoich urządzeniach.',
        currentLanguage: 'Aktualny język',
        automatic: 'Automatycznie',
        automaticSubtitle: 'Wykrywaj na podstawie ustawień urządzenia',
        needsRestart: 'Język zmieniony',
        needsRestartMessage: 'Aplikacja musi zostać uruchomiona ponownie, aby zastosować nowe ustawienia języka.',
        restartNow: 'Uruchom ponownie',
    },

    connectButton: {
        authenticate: 'Uwierzytelnij terminal',
        authenticateWithUrlPaste: 'Uwierzytelnij terminal poprzez wklejenie URL',
        pasteAuthUrl: 'Wklej URL uwierzytelnienia z terminala',
    },

    updateBanner: {
        updateAvailable: 'Dostępna aktualizacja',
        pressToApply: 'Naciśnij, aby zastosować aktualizację',
        whatsNew: 'Co nowego',
        seeLatest: 'Zobacz najnowsze aktualizacje i ulepszenia',
        nativeUpdateAvailable: 'Dostępna aktualizacja aplikacji',
        tapToUpdateAppStore: 'Naciśnij, aby zaktualizować w App Store',
        tapToUpdatePlayStore: 'Naciśnij, aby zaktualizować w Sklepie Play',
    },

    changelog: {
        // Used by the changelog screen
        version: ({ version }: { version: number }) => `Wersja ${version}`,
        noEntriesAvailable: 'Brak dostępnych wpisów dziennika zmian.',
    },

    terminal: {
        // Used by terminal connection screens
        webBrowserRequired: 'Wymagana przeglądarka internetowa',
        webBrowserRequiredDescription: 'Linki połączenia terminala można otwierać tylko w przeglądarce internetowej ze względów bezpieczeństwa. Użyj skanera kodów QR lub otwórz ten link na komputerze.',
        processingConnection: 'Przetwarzanie połączenia...',
        invalidConnectionLink: 'Nieprawidłowy link połączenia',
        invalidConnectionLinkDescription: 'Link połączenia jest nieprawidłowy lub go brakuje. Sprawdź URL i spróbuj ponownie.',
        connectTerminal: 'Połącz terminal',
        terminalRequestDescription: 'Terminal żąda połączenia z Twoim kontem Happy Coder. Pozwoli to terminalowi bezpiecznie wysyłać i odbierać wiadomości.',
        connectionDetails: 'Szczegóły połączenia',
        publicKey: 'Klucz publiczny',
        encryption: 'Szyfrowanie',
        endToEndEncrypted: 'Szyfrowanie end-to-end',
        acceptConnection: 'Akceptuj połączenie',
        connecting: 'Łączenie...',
        reject: 'Odrzuć',
        security: 'Bezpieczeństwo',
        securityFooter: 'Ten link połączenia został bezpiecznie przetworzony w Twojej przeglądarce i nigdy nie został wysłany na żaden serwer. Twoje prywatne dane pozostaną bezpieczne i tylko Ty możesz odszyfrować wiadomości.',
        securityFooterDevice: 'To połączenie zostało bezpiecznie przetworzone na Twoim urządzeniu i nigdy nie zostało wysłane na żaden serwer. Twoje prywatne dane pozostaną bezpieczne i tylko Ty możesz odszyfrować wiadomości.',
        clientSideProcessing: 'Przetwarzanie po stronie klienta',
        linkProcessedLocally: 'Link przetworzony lokalnie w przeglądarce',
        linkProcessedOnDevice: 'Link przetworzony lokalnie na urządzeniu',
    },

    modals: {
        // Used across connect flows and settings
        authenticateTerminal: 'Uwierzytelnij terminal',
        pasteUrlFromTerminal: 'Wklej URL uwierzytelnienia z terminala',
        deviceLinkedSuccessfully: 'Urządzenie połączone pomyślnie',
        terminalConnectedSuccessfully: 'Terminal połączony pomyślnie',
        invalidAuthUrl: 'Nieprawidłowy URL uwierzytelnienia',
        developerMode: 'Tryb deweloperski',
        developerModeEnabled: 'Tryb deweloperski włączony',
        developerModeDisabled: 'Tryb deweloperski wyłączony',
        disconnectGithub: 'Rozłącz GitHub',
        disconnectGithubConfirm: 'Czy na pewno chcesz rozłączyć swoje konto GitHub?',
        disconnectService: ({ service }: { service: string }) => 
            `Rozłącz ${service}`,
        disconnectServiceConfirm: ({ service }: { service: string }) => 
            `Czy na pewno chcesz rozłączyć ${service} ze swojego konta?`,
        disconnect: 'Rozłącz',
        failedToConnectTerminal: 'Nie udało się połączyć terminala',
        cameraPermissionsRequiredToConnectTerminal: 'Uprawnienia do kamery są wymagane do połączenia terminala',
        failedToLinkDevice: 'Nie udało się połączyć urządzenia',
        cameraPermissionsRequiredToScanQr: 'Uprawnienia do kamery są wymagane do skanowania kodów QR'
    },

    navigation: {
        // Navigation titles and screen headers
        connectTerminal: 'Połącz terminal',
        linkNewDevice: 'Połącz nowe urządzenie',
        restoreWithSecretKey: 'Przywróć kluczem tajnym',
        whatsNew: 'Co nowego',
        friends: 'Przyjaciele',
    },

    welcome: {
        // Main welcome screen for unauthenticated users
        title: 'Mobilny klient Codex i Claude Code',
        subtitle: 'Szyfrowanie end-to-end, a Twoje konto jest przechowywane tylko na Twoim urządzeniu.',
        createAccount: 'Utwórz konto',
        linkOrRestoreAccount: 'Połącz lub przywróć konto',
        loginWithMobileApp: 'Zaloguj się przez aplikację mobilną',
    },

    review: {
        // Used by utils/requestReview.ts
        enjoyingApp: 'Podoba Ci się aplikacja?',
        feedbackPrompt: 'Chcielibyśmy usłyszeć Twoją opinię!',
        yesILoveIt: 'Tak, uwielbiam ją!',
        notReally: 'Nie bardzo'
    },

    items: {
        // Used by Item component for copy toast
        copiedToClipboard: ({ label }: { label: string }) => `${label} skopiowano do schowka`
    },

    machine: {
        offlineUnableToSpawn: 'Launcher wyłączony, gdy maszyna jest offline',
        offlineHelp: '• Upewnij się, że komputer jest online\n• Uruchom `happy daemon status`, aby zdiagnozować\n• Czy używasz najnowszej wersji CLI? Zaktualizuj poleceniem `npm install -g happy-coder@latest`',
        launchNewSessionInDirectory: 'Uruchom nową sesję w katalogu',
        daemon: 'Daemon',
        status: 'Status',
        stopDaemon: 'Zatrzymaj daemon',
        lastKnownPid: 'Ostatni znany PID',
        lastKnownHttpPort: 'Ostatni znany port HTTP',
        startedAt: 'Uruchomiony o',
        cliVersion: 'Wersja CLI',
        restartRequired: 'Wymagany restart',
        daemonStateVersion: 'Wersja stanu daemon',
        activeSessions: ({ count }: { count: number }) => `Aktywne sesje (${count})`,
        machineGroup: 'Maszyna',
        host: 'Host',
        machineId: 'ID maszyny',
        username: 'Nazwa użytkownika',
        homeDirectory: 'Katalog domowy',
        platform: 'Platforma',
        architecture: 'Architektura',
        lastSeen: 'Ostatnio widziana',
        never: 'Nigdy',
        metadataVersion: 'Wersja metadanych',
        untitledSession: 'Sesja bez nazwy',
        back: 'Wstecz',
    },

    message: {
        switchedToMode: ({ mode }: { mode: string }) => `Przełączono na tryb ${mode}`,
        unknownEvent: 'Nieznane zdarzenie',
        usageLimitUntil: ({ time }: { time: string }) => `Osiągnięto limit użycia do ${time}`,
        unknownTime: 'nieznany czas',
        sendFailed: 'Failed to send – tap to retry',
    },

    codex: {
        // Codex permission dialog buttons
        permissions: {
            yesForSession: 'Tak, i nie pytaj dla tej sesji',
            stopAndExplain: 'Zatrzymaj i wyjaśnij, co zrobić',
        }
    },

    claude: {
        // Claude permission dialog buttons
        permissions: {
            yesAllowAllEdits: 'Tak, zezwól na wszystkie edycje podczas tej sesji',
            yesForTool: 'Tak, nie pytaj ponownie dla tego narzędzia',
            noTellClaude: 'Nie, przekaż opinię',
        }
    },

    textSelection: {
        // Text selection screen
        selectText: 'Wybierz zakres tekstu',
        title: 'Wybierz tekst',
        noTextProvided: 'Nie podano tekstu',
        textNotFound: 'Tekst nie został znaleziony lub wygasł',
        textCopied: 'Tekst skopiowany do schowka',
        failedToCopy: 'Nie udało się skopiować tekstu do schowka',
        noTextToCopy: 'Brak tekstu do skopiowania',
    },

    markdown: {
        // Markdown copy functionality
        codeCopied: 'Kod skopiowany',
        copyFailed: 'Błąd kopiowania',
        mermaidRenderFailed: 'Nie udało się wyświetlić diagramu mermaid',
    },

    artifacts: {
        // Artifacts feature
        title: 'Artefakty',
        countSingular: '1 artefakt',
        countPlural: ({ count }: { count: number }) => {
            const n = Math.abs(count);
            const n10 = n % 10;
            const n100 = n % 100;
            
            // Polish plural rules: 1 (singular), 2-4 (few), 5+ (many)
            if (n === 1) {
                return `${count} artefakt`;
            }
            if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) {
                return `${count} artefakty`;
            }
            return `${count} artefaktów`;
        },
        empty: 'Brak artefaktów',
        emptyDescription: 'Utwórz pierwszy artefakt, aby rozpocząć',
        new: 'Nowy artefakt',
        edit: 'Edytuj artefakt',
        delete: 'Usuń',
        updateError: 'Nie udało się zaktualizować artefaktu. Spróbuj ponownie.',
        notFound: 'Artefakt nie został znaleziony',
        discardChanges: 'Odrzucić zmiany?',
        discardChangesDescription: 'Masz niezapisane zmiany. Czy na pewno chcesz je odrzucić?',
        deleteConfirm: 'Usunąć artefakt?',
        deleteConfirmDescription: 'Tej operacji nie można cofnąć',
        titleLabel: 'TYTUŁ',
        titlePlaceholder: 'Wprowadź tytuł dla swojego artefaktu',
        bodyLabel: 'TREŚĆ',
        bodyPlaceholder: 'Napisz swoją treść tutaj...',
        emptyFieldsError: 'Proszę wprowadzić tytuł lub treść',
        createError: 'Nie udało się utworzyć artefaktu. Spróbuj ponownie.',
        save: 'Zapisz',
        saving: 'Zapisywanie...',
        loading: 'Ładowanie artefaktów...',
        error: 'Nie udało się załadować artefaktu',
    },

    friends: {
        // Friends feature
        title: 'Przyjaciele',
        manageFriends: 'Zarządzaj swoimi przyjaciółmi i połączeniami',
        searchTitle: 'Znajdź przyjaciół',
        pendingRequests: 'Zaproszenia do znajomych',
        myFriends: 'Moi przyjaciele',
        noFriendsYet: 'Nie masz jeszcze żadnych przyjaciół',
        findFriends: 'Znajdź przyjaciół',
        remove: 'Usuń',
        pendingRequest: 'Oczekujące',
        sentOn: ({ date }: { date: string }) => `Wysłano ${date}`,
        accept: 'Akceptuj',
        reject: 'Odrzuć',
        addFriend: 'Dodaj do znajomych',
        alreadyFriends: 'Już jesteście znajomymi',
        requestPending: 'Zaproszenie oczekuje',
        searchInstructions: 'Wprowadź nazwę użytkownika, aby znaleźć przyjaciół',
        searchPlaceholder: 'Wprowadź nazwę użytkownika...',
        searching: 'Szukanie...',
        userNotFound: 'Nie znaleziono użytkownika',
        noUserFound: 'Nie znaleziono użytkownika o tej nazwie',
        checkUsername: 'Sprawdź nazwę użytkownika i spróbuj ponownie',
        howToFind: 'Jak znaleźć przyjaciół',
        findInstructions: 'Szukaj przyjaciół po nazwie użytkownika. Zarówno ty, jak i twój przyjaciel musicie mieć połączony GitHub, aby wysyłać zaproszenia do znajomych.',
        requestSent: 'Zaproszenie do znajomych wysłane!',
        requestAccepted: 'Zaproszenie do znajomych zaakceptowane!',
        requestRejected: 'Zaproszenie do znajomych odrzucone',
        friendRemoved: 'Przyjaciel usunięty',
        confirmRemove: 'Usuń przyjaciela',
        confirmRemoveMessage: 'Czy na pewno chcesz usunąć tego przyjaciela?',
        cannotAddYourself: 'Nie możesz wysłać zaproszenia do siebie',
        bothMustHaveGithub: 'Obaj użytkownicy muszą mieć połączony GitHub, aby zostać przyjaciółmi',
        status: {
            none: 'Nie połączono',
            requested: 'Zaproszenie wysłane',
            pending: 'Zaproszenie oczekuje',
            friend: 'Przyjaciele',
            rejected: 'Odrzucone',
        },
        acceptRequest: 'Zaakceptuj zaproszenie',
        removeFriend: 'Usuń z przyjaciół',
        removeFriendConfirm: ({ name }: { name: string }) => `Czy na pewno chcesz usunąć ${name} z przyjaciół?`,
        requestSentDescription: ({ name }: { name: string }) => `Twoje zaproszenie do grona przyjaciół zostało wysłane do ${name}`,
        requestFriendship: 'Wyślij zaproszenie do znajomych',
        cancelRequest: 'Anuluj zaproszenie do znajomych',
        cancelRequestConfirm: ({ name }: { name: string }) => `Anulować zaproszenie do znajomych wysłane do ${name}?`,
        denyRequest: 'Odrzuć zaproszenie',
        nowFriendsWith: ({ name }: { name: string }) => `Teraz jesteś w gronie znajomych z ${name}`,
    },

    usage: {
        // Usage panel strings
        today: 'Dzisiaj',
        last7Days: 'Ostatnie 7 dni',
        last30Days: 'Ostatnie 30 dni',
        totalTokens: 'Łącznie tokenów',
        totalCost: 'Całkowity koszt',
        tokens: 'Tokeny',
        cost: 'Koszt',
        usageOverTime: 'Użycie w czasie',
        byModel: 'Według modelu',
        bySource: 'Według źródła',
        noData: 'Brak danych o użyciu',
        noBreakdown: 'Brak rozbicia na ten okres.',
        sectionClaude: 'Claude',
        sectionCursor: 'Cursor',
        sectionOther: 'Inne',
        keyTotal: 'Suma',
        keyClaudeInput: 'Claude wejście',
        keyClaudeOutput: 'Claude wyjście',
        keyClaudeCacheCreation: 'Claude cache (zapis)',
        keyClaudeCacheRead: 'Claude cache (odczyt)',
        keyCursorPlanUsed: 'Cursor plan (użyto)',
        keyCursorPlanLimit: 'Cursor plan (pozostało)',
        keyCursorOnDemandUsed: 'Cursor na żądanie (użyto)',
        keyCursorOnDemandLimit: 'Cursor na żądanie (centy)',
        keyCursorPlanRemaining: 'Cursor plan (pozostało)',
        keyCursorOnDemandCents: 'Cursor na żądanie (centy)',
        keyCursorOnDemandRemaining: 'Cursor na żądanie (pozostało)',
        keyUnknown: 'Inne',
    },

    feed: {
        // Feed notifications for friend requests and acceptances
        friendRequestFrom: ({ name }: { name: string }) => `${name} wysłał Ci zaproszenie do znajomych`,
        friendRequestGeneric: 'Nowe zaproszenie do znajomych',
        friendAccepted: ({ name }: { name: string }) => `Jesteś teraz znajomym z ${name}`,
        friendAcceptedGeneric: 'Zaproszenie do znajomych zaakceptowane',
    },

    profiles: {
        // Profile management feature
        title: 'Profile',
        subtitle: 'Zarządzaj profilami zmiennych środowiskowych dla sesji',
        noProfile: 'Brak Profilu',
        noProfileDescription: 'Użyj domyślnych ustawień środowiska',
        defaultModel: 'Domyślny Model',
        addProfile: 'Dodaj Profil',
        profileName: 'Nazwa Profilu',
        profileAgent: 'Agent',
        profileAgentDescription: 'Dla którego CLI jest ten profil',
        codexConfigDescription: 'Happy tworzy zarządzaną konfigurację Codex dla tej sesji — nie trzeba ustawiać CODEX_HOME.',
        codexAuthMethod: 'Weryfikacja',
        codexAuthMethodDescription: 'Jak Codex uwierzytelnia się w tym profilu.',
        codexAuthMethodApiKey: 'Klucz API',
        codexAuthMethodChatGPT: 'Konto ChatGPT',
        codexLogin: 'Logowanie ChatGPT',
        codexLoginDescription: 'Zaloguj się kontem ChatGPT. Strona logowania i Codex korzystają z trasy wybranej w tym profilu.',
        codexSignIn: 'Zaloguj się przez ChatGPT',
        codexSignOut: 'Wyloguj',
        codexSignedIn: 'Zalogowano',
        codexEnterCode: 'Wpisz ten kod na stronie logowania:',
        codexWaiting: 'Oczekiwanie na zatwierdzenie…',
        codexLoginFailed: 'Logowanie nie powiodło się',
        codexLoginEgressBlocked: 'Punkt logowania odrzucił tę sieć (403). Wybierz trasę, której wyjście akceptuje OpenAI.',
        codexDesktopOnly: 'Zaloguj się z aplikacji desktopowej. Strona logowania i Codex CLI muszą używać tej samej trasy.',
        enterName: 'Wprowadź nazwę profilu',
        baseURL: 'Adres URL',
        authToken: 'Token Autentykacji',
        enterToken: 'Wprowadź token autentykacji',
        model: 'Model',
        tmuxSession: 'Sesja Tmux',
        enterTmuxSession: 'Wprowadź nazwę sesji tmux',
        tmuxTempDir: 'Katalog tymczasowy Tmux',
        enterTmuxTempDir: 'Wprowadź ścieżkę do katalogu tymczasowego',
        tmuxUpdateEnvironment: 'Aktualizuj środowisko automatycznie',
        nameRequired: 'Nazwa profilu jest wymagana',
        deleteConfirm: 'Czy na pewno chcesz usunąć profil "{name}"?',
        editProfile: 'Edytuj Profil',
        copyProfile: 'Kopiuj Profil',
        deleteProfile: 'Usuń Profil',
        proxyViaRelay: 'Kieruj ruch przez przekaźnik',
        proxyViaRelayDescription: 'Wysyła ruch tego profilu przez przekaźnik: przez proxy SOCKS5, jeśli środowisko je definiuje, w przeciwnym razie bezpośrednio z przekaźnika. Wyłączone — obowiązują ustawienia proxy tej maszyny.',
        proxyRoute: 'Trasa przekaźnika',
        proxyRouteDescription: 'Wysyła ten profil przez nazwaną trasę udostępnianą przez maszynę, np. "personal". Trasa jest zdefiniowana na przekaźniku; maszyna udostępnia ją na stałym porcie. Pozostaw puste, aby użyć przełącznika powyżej.',
        proxyRoutePlaceholder: 'personal',
        proxyRouteNone: 'Bezpośrednio',

        addProfileTitle: 'Dodaj Nowy Profil',
        delete: {
            title: 'Usuń Profil',
            message: ({ name }: { name: string }) => `Czy na pewno chcesz usunąć "${name}"? Tej czynności nie można cofnąć.`,
            confirm: 'Usuń',
            cancel: 'Anuluj',
        },
    }
} as const;

export type TranslationsPl = typeof pl;
