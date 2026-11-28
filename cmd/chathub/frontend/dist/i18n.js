// Tiny i18n for ChatHub. No deps. Two locales, runtime switch.

const STRINGS = {
  en: {
    emoteSearch: 'Search emotes…',
    emoteScopeChannel: 'Channel',
    emoteScopeGlobal: 'Global',
    emotePickerEmpty: 'No emotes available here.',
    emoteNoMatch: 'No matching emotes.',
    powerUpGigantify: 'Gigantified emote',
    powerUpEffect: 'Message effect',
    replyingTo: 'Replying to @{user}',
    reply: 'Reply',
    searchPlaceholder: 'Search…  from:user  has:link  is:first-msg  !from:bot',
    searchCount: '{n} found',
    liveNotifyTitle: '{channel} is live',
    goToTab: 'Go to tab',
    liveNotifications: 'Notify me when a channel goes live',
    openInBrowser: 'Open in browser',
    tabPreviewLoading: 'Loading…',
    tabPreviewOffline: 'Offline',
    tabPreviewError: 'Stream info unavailable',
    tabPreviewMiddleClick: 'or middle-click the tab',
    firstMessage: 'First message in this channel',
    returningChatter: 'Returning chatter',
    watchStreak: 'Watch streak: {n} streams in a row',
    watchStreakNoCount: 'Shared a watch streak',
    highlightedMessage: 'Highlighted message',
    rewardMessage: 'Channel points reward',
    redeemed: '{user} redeemed {reward}',
    redeemedCost: '{n} points',
    emptyAdd: 'Click <strong>+</strong> to add a Twitch channel',
    emptyHint: 'Anonymous read-only by default. Login via the cog to send messages.',
    readOnly: 'read-only',
    loginRequired: 'Login required to send messages',
    ready: 'Ready',
    notLoggedIn: 'Not logged in',
    sessionExpired: 'Session expired',
    settings: 'Settings',
    addChannel: 'Add Channel',
    channelPlaceholder: 'twitch channel name (no #)',
    cancel: 'Cancel',
    add: 'Add',
    done: 'Done',

    language: 'Language',
    highlightKeywords: 'Highlight keywords (comma separated, your name will be added automatically)',
    highlightPlaceholder: 'kappa, lurk, ...',
    notifSound: 'Notification sound on mention',
    soundNone: 'None',
    soundBell: 'Bell',
    soundPing: 'Ping',
    test: 'Test',
    onlyLive: 'Only show channels that are currently live',
    ownChannel: 'My own channel',
    ownChannelHint: 'Your Twitch channel (the one you are logged in as) and your YouTube channel appear at the end of the tab bar while you are live.',
    ownModeTab: 'As tabs at the end',
    ownModeSplit: 'In the split view',
    ownModeOff: 'Off',
    timeoutPresetsLabel: 'Timeout buttons in the user card (max 8, e.g. 30s, 10m, 1h, 1d, 7d):',
    modToolsHint: 'Moderation buttons appear in the user card in channels where you are the broadcaster or a moderator. Slash commands like /ban, /timeout and /slow work there too.',
    save: 'Save',
    saved: 'Saved.',
    warn: '⚠ Warn',
    warnSend: 'Send warning',
    warnReasonPlaceholder: 'Reason (shown to the user, required)',
    modBan: 'Ban',
    modUnban: 'Unban',
    modDelete: 'Delete message',
    modTimeout: 'Timeout {time}',
    modError: 'Mod action failed: {error}',
    ownAlways: 'Also show while I am not live',
    ownYouTubePlaceholder: 'My YouTube channel (@handle), optional',
    tabFilterAll: 'Show all channels ({n})',
    splitOpen: 'Open next to {channel} (split view)',
    splitWith: 'Split view with {channel}',
    splitClose: 'Close split view',
    splitCloseSide: 'Close this chat (the other one stays)',
    splitDividerTitle: 'Drag to resize, double-click for half / half',
    tabFilterLive: 'Only live channels ({n})',
    tabHiddenChip: '+{n} offline',
    tabHiddenChipTitle: '{n} offline channels hidden. Click to show all (right-click the tab bar to switch).',
    showTimestamps: 'Show timestamps',
    autostart: 'Start ChatHub automatically with Windows',
    autostartBlocked: 'Windows has switched autostart off (Task Manager → Startup apps). Tick the box to turn it back on.',
    autostartError: 'Autostart could not be changed: {err}',
    twitchLogin: 'Twitch Login (to send messages)',
    login: 'Login',
    logout: 'Logout',
    authStep1: '1. Go to',
    authStep2: '2. Enter code:',
    authWaiting: 'Waiting for authorization...',
    debug: 'Debug',
    configLabel: 'Config:',
    logLabel: 'Log:',
    forceSave: 'Force save',

    sendTo: 'Send to #{channel}',
    addChannelFirst: 'Add a channel first',
    watching: 'Watching #{channel}',
    loadedChannels: 'Loaded {count} channels from {path}',
    authExpired: 'Auth expired - please login again',
    loggedInAs: 'Logged in as @{name}',
    requestingCode: 'Requesting code...',
    waiting: 'Waiting...',
    earlierMessages: 'earlier messages',
    newMessages: 'new messages',
    chatCleared: 'Chat cleared',
    deletedPrefix: '[deleted]',

    joinedChannel: 'Joined #{channel}',
    connectedChannel: 'Connected to #{channel}',
    userJoined: '{name} joined',
    userParted: '{name} left',

    // Chatter list
    chatterListTitle: 'Chatter list — #{channel}',
    chatterListSearch: 'Search…',
    chatterListEmpty: 'Nobody here yet.',
    chatterListNoMatch: 'No match.',
    chatterListLoading: 'Loading…',
    chatterListRestricted: 'Showing users who wrote in the last {minutes} minutes. This chat sends no join/leave events (YouTube, or a Twitch chat with 1000+ chatters), so lurkers are missing.',
    chatterListFromEvents: 'Live from Twitch\u2019s join/leave events, a few seconds behind. The fully verified list is only available to the channel\u2019s broadcaster and moderators.',
    chatterListSectionBroadcaster: 'Broadcaster',
    chatterListSectionMods: 'Moderators',
    chatterListSectionVIPs: 'VIPs',
    chatterListSectionSubs: 'Subscribers',
    chatterListSectionChatters: 'Chatters',
    chatterListSectionBots: 'Bots',

    // Stream meta
    streamOffline: 'offline',
    chatterListTitleHover: 'Chatter list',

    updates: 'Updates',
    versionLabel: 'Version:',
    checkForUpdates: 'Check for updates',
    installUpdate: 'Install update',
    updateChannelLabel: 'Update channel:',
    messageDeleted: '<message deleted>',
    upToDate: 'Up to date',
    updateAvailable: 'Update available: {version}',
    updateChecking: 'Checking…',
    updateFailed: 'Update failed: {error}',
    updateUnsupported: 'Auto-update is only available on Windows. Download manually from the release page.',
    fontSize: 'Chat font size',
    fontSizeHint: 'Tip: Ctrl + / Ctrl - / Ctrl 0 also work.',
  },
  de: {
    emoteSearch: 'Emotes suchen…',
    emoteScopeChannel: 'Channel',
    emoteScopeGlobal: 'Global',
    emotePickerEmpty: 'Hier sind keine Emotes verfügbar.',
    emoteNoMatch: 'Keine passenden Emotes.',
    powerUpGigantify: 'Gigantisches Emote',
    powerUpEffect: 'Nachrichteneffekt',
    replyingTo: 'Antwort an @{user}',
    reply: 'Antworten',
    searchPlaceholder: 'Suchen…  from:user  has:link  is:first-msg  !from:bot',
    searchCount: '{n} Treffer',
    liveNotifyTitle: '{channel} ist live',
    goToTab: 'Zum Tab',
    liveNotifications: 'Benachrichtigen, wenn ein Channel live geht',
    openInBrowser: 'Im Browser öffnen',
    tabPreviewLoading: 'Lädt…',
    tabPreviewOffline: 'Offline',
    tabPreviewError: 'Stream-Infos nicht verfügbar',
    tabPreviewMiddleClick: 'oder Mittelklick auf den Tab',
    firstMessage: 'Erste Nachricht im Channel',
    returningChatter: 'Wiederkehrender Zuschauer',
    watchStreak: 'Watch-Streak: {n} Streams in Folge',
    watchStreakNoCount: 'Watch-Streak geteilt',
    highlightedMessage: 'Hervorgehobene Nachricht',
    rewardMessage: 'Kanalpunkte-Belohnung',
    redeemed: '{user} hat {reward} eingelöst',
    redeemedCost: '{n} Punkte',
    emptyAdd: 'Klicke auf <strong>+</strong> um einen Twitch-Channel hinzuzufügen',
    emptyHint: 'Standardmäßig anonym im Read-Only-Modus. Über das Zahnrad einloggen um Nachrichten zu senden.',
    readOnly: 'nur-lesen',
    loginRequired: 'Login nötig um Nachrichten zu senden',
    ready: 'Bereit',
    notLoggedIn: 'Nicht eingeloggt',
    sessionExpired: 'Session abgelaufen',
    settings: 'Einstellungen',
    addChannel: 'Channel hinzufügen',
    channelPlaceholder: 'Twitch-Channelname (ohne #)',
    cancel: 'Abbrechen',
    add: 'Hinzufügen',
    done: 'Fertig',

    language: 'Sprache',
    highlightKeywords: 'Highlight-Stichwörter (kommagetrennt, dein Name wird automatisch hinzugefügt)',
    highlightPlaceholder: 'kappa, lurk, ...',
    notifSound: 'Benachrichtigungston bei Erwähnung',
    soundNone: 'Aus',
    soundBell: 'Glocke',
    soundPing: 'Ping',
    test: 'Testen',
    onlyLive: 'Nur Channels anzeigen die gerade live sind',
    ownChannel: 'Mein eigener Kanal',
    ownChannelHint: 'Dein Twitch-Kanal (der, mit dem du eingeloggt bist) und dein YouTube-Kanal erscheinen am Ende der Tab-Leiste, solange du live bist.',
    ownModeTab: 'Als Tabs am Ende',
    ownModeSplit: 'Im Splitscreen',
    ownModeOff: 'Aus',
    timeoutPresetsLabel: 'Timeout-Knöpfe in der User-Card (max. 8, z. B. 30s, 10m, 1h, 1d, 7d):',
    modToolsHint: 'Mod-Knöpfe erscheinen in der User-Card in Channels, in denen du Broadcaster oder Moderator bist. Slash-Befehle wie /ban, /timeout und /slow funktionieren dort ebenfalls.',
    save: 'Speichern',
    saved: 'Gespeichert.',
    warn: '⚠ Verwarnen',
    warnSend: 'Verwarnung senden',
    warnReasonPlaceholder: 'Grund (sieht der User, Pflicht)',
    modBan: 'Bannen',
    modUnban: 'Entbannen',
    modDelete: 'Nachricht löschen',
    modTimeout: 'Timeout {time}',
    modError: 'Mod-Aktion fehlgeschlagen: {error}',
    ownAlways: 'Auch anzeigen, wenn ich nicht live bin',
    ownYouTubePlaceholder: 'Mein YouTube-Kanal (@handle), optional',
    tabFilterAll: 'Alle Channels anzeigen ({n})',
    splitOpen: 'Neben {channel} öffnen (Splitscreen)',
    splitWith: 'Splitscreen mit {channel}',
    splitClose: 'Splitscreen schließen',
    splitCloseSide: 'Diesen Chat schließen (der andere bleibt)',
    splitDividerTitle: 'Ziehen zum Verschieben, Doppelklick für halb / halb',
    tabFilterLive: 'Nur Live-Channels ({n})',
    tabHiddenChip: '+{n} offline',
    tabHiddenChipTitle: '{n} Offline-Channels ausgeblendet. Klicken zeigt alle (Rechtsklick auf die Tab-Leiste zum Umschalten).',
    showTimestamps: 'Zeitstempel anzeigen',
    autostart: 'ChatHub automatisch mit Windows starten',
    autostartBlocked: 'Windows hat den Autostart abgeschaltet (Task-Manager → Autostart). Haken setzen schaltet ihn wieder ein.',
    autostartError: 'Autostart konnte nicht geändert werden: {err}',
    twitchLogin: 'Twitch-Login (zum Nachrichten senden)',
    login: 'Einloggen',
    logout: 'Ausloggen',
    authStep1: '1. Öffne',
    authStep2: '2. Code eingeben:',
    authWaiting: 'Warte auf Autorisierung...',
    debug: 'Debug',
    configLabel: 'Config:',
    logLabel: 'Log:',
    forceSave: 'Speichern erzwingen',

    sendTo: 'Senden an #{channel}',
    addChannelFirst: 'Erst einen Channel hinzufügen',
    watching: 'Schaue #{channel}',
    loadedChannels: '{count} Channels aus {path} geladen',
    authExpired: 'Auth abgelaufen - bitte neu einloggen',
    loggedInAs: 'Eingeloggt als @{name}',
    requestingCode: 'Fordere Code an...',
    waiting: 'Warte...',
    earlierMessages: 'ältere Nachrichten',
    newMessages: 'neue Nachrichten',
    chatCleared: 'Chat geleert',
    deletedPrefix: '[gelöscht]',

    joinedChannel: 'Beigetreten #{channel}',
    connectedChannel: 'Verbunden mit #{channel}',
    userJoined: '{name} ist beigetreten',
    userParted: '{name} ist gegangen',

    // Chatter list
    chatterListTitle: 'Chatter-Liste — #{channel}',
    chatterListSearch: 'Suchen…',
    chatterListEmpty: 'Noch niemand da.',
    chatterListNoMatch: 'Keine Treffer.',
    chatterListLoading: 'Lade…',
    chatterListRestricted: 'Zeigt User, die in den letzten {minutes} Minuten geschrieben haben. Dieser Chat meldet nicht, wer kommt und geht (YouTube oder Twitch-Chat mit über 1000 Chattern), Lurker fehlen daher.',
    chatterListFromEvents: 'Live aus Twitchs Beitritts- und Abgangsmeldungen, mit ein paar Sekunden Verzögerung. Die geprüfte Komplettliste bekommen nur Broadcaster und Moderatoren des Channels.',
    chatterListSectionBroadcaster: 'Broadcaster',
    chatterListSectionMods: 'Moderatoren',
    chatterListSectionVIPs: 'VIPs',
    chatterListSectionSubs: 'Subscriber',
    chatterListSectionChatters: 'Chatter',
    chatterListSectionBots: 'Bots',

    // Stream meta
    streamOffline: 'offline',
    chatterListTitleHover: 'Chatter-Liste',

    updates: 'Updates',
    versionLabel: 'Version:',
    checkForUpdates: 'Nach Updates suchen',
    installUpdate: 'Update installieren',
    updateChannelLabel: 'Update-Kanal:',
    messageDeleted: '<Nachricht gelöscht>',
    upToDate: 'Aktuell',
    updateAvailable: 'Update verfügbar: {version}',
    updateChecking: 'Suche…',
    updateFailed: 'Update fehlgeschlagen: {error}',
    updateUnsupported: 'Auto-Update gibt es nur unter Windows. Bitte manuell von der Release-Seite herunterladen.',
    fontSize: 'Schriftgröße im Chat',
    fontSizeHint: 'Tipp: Strg + / Strg - / Strg 0 funktionieren auch.',
  },
};

let currentLocale = 'en';

function t(key, vars) {
  const bundle = STRINGS[currentLocale] || STRINGS.en;
  let s = bundle[key];
  if (s == null) s = STRINGS.en[key] || key;
  if (vars) {
    for (const k in vars) s = s.split('{' + k + '}').join(vars[k]);
  }
  return s;
}

function applyI18n(root) {
  root = root || document;
  root.querySelectorAll('[data-i18n]').forEach(el => {
    el.textContent = t(el.dataset.i18n);
  });
  root.querySelectorAll('[data-i18n-html]').forEach(el => {
    el.innerHTML = t(el.dataset.i18nHtml);
  });
  root.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    el.setAttribute('placeholder', t(el.dataset.i18nPlaceholder));
  });
  root.querySelectorAll('[data-i18n-title]').forEach(el => {
    el.setAttribute('title', t(el.dataset.i18nTitle));
  });
}

// Elements whose text is built in JS (e.g. the search placeholder) register
// a callback here to re-render after a language change.
const localeListeners = [];
function onLocaleChange(fn) { localeListeners.push(fn); }

function setLocale(loc) {
  if (loc !== 'de' && loc !== 'en') loc = 'en';
  currentLocale = loc;
  document.documentElement.lang = loc;
  applyI18n();
  for (const fn of localeListeners) {
    try { fn(loc); } catch (e) { console.error('locale listener', e); }
  }
}

function localizeSystemMessage(text) {
  if (!text) return text;
  let m = /^Joined #(.+)$/.exec(text);
  if (m) return t('joinedChannel', { channel: m[1] });
  m = /^Connected to #(.+)$/.exec(text);
  if (m) return t('connectedChannel', { channel: m[1] });
  return text;
}

window.i18n = { t, applyI18n, setLocale, onLocaleChange, localizeSystemMessage, get locale() { return currentLocale; } };
