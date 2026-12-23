const API_URL = '/api';
let POS_ID = 'POS-01';
POS_ID = new URLSearchParams(window.location.search).get('posId') || POS_ID;
const posIdPromise = window.desktopAPI?.getPosId?.();
posIdPromise?.then(id => { if (!new URLSearchParams(window.location.search).has('posId') && id) POS_ID = id; }).catch(() => {});

let cart = [];
let activeSaleId = null;
cart.hasLoyaltyCard = false;
cart.loyaltyCardCode = null;
cart.loyaltyCardMessage = null;
let currentWeightProduct = null;
let storeSettings = {};
let posVersion = '—';
let updateRequested = false;
let pendingUpdateCommandId = null;
let managedUpdateRunning = false;
let buyerNipDraft = '';
let voiceTriggerMap = {};

let barcodeFocusInterval;
const barcodeInput = document.getElementById('barcodeInput');

// --- Autoryzacja nadzoru pracownika (HUB-350 / HUB-351 / HUB-361) ---
// Po poprawnym PIN-ie pracownik jest autoryzowany na krótki czas (2 minuty),
// więc kolejne operacje (zmiana ilości, usunięcie, pomoc) nie wymagają
// ponownego wpisywania PIN-u. Pasek u góry ekranu pokazuje, kto zatwierdza.
let staffApproval = null;
const STAFF_APPROVAL_TTL = 120000;
// Timer ukrycia komunikatu alertu — jeden na cały ekran, żeby nowy
// komunikat nie był ukrywany przez timer poprzedniego.
let alertHideTimer = null;

function staffApprovalActive() {
    if (!staffApproval) return false;
    if (staffApproval.expiresAt <= Date.now()) { staffApproval = null; renderStaffMenu(); return false; }
    return true;
}

function grantStaffApproval(employee) {
    staffApproval = { name: employee?.name || 'Pracownik', role: employee?.role || 'cashier', expiresAt: Date.now() + STAFF_APPROVAL_TTL };
    renderStaffMenu();
}

function releaseStaffApproval() {
    staffApproval = null;
    if (helpLockActive) {
        helpLockActive = false;
        setPosLocked(false);
    }
    renderStaffMenu();
}

function renderStaffMenu() {
    const menu = document.getElementById('staffMenu');
    if (!menu) return;
    const visible = Boolean(staffApproval || helpLockActive);
    document.body.classList.toggle('has-staff-menu', visible);
    if (!visible) { menu.style.display = 'none'; menu.innerHTML = ''; return; }
    const title = staffApproval
        ? `Autoryzacja: ${escapeHtml(staffApproval.name)}`
        : 'Tryb pomocy — pracownik przy kasie';
    const remaining = staffApproval ? Math.max(0, Math.round((staffApproval.expiresAt - Date.now()) / 1000)) : 0;
    const subtitle = staffApproval
        ? `zatwierdza operacje · ważna jeszcze ${remaining} s`
        : 'sprzedaż wstrzymana do zakończenia pomocy';
    menu.style.display = 'flex';
    menu.innerHTML = `
        <span class="staff-menu-badge">🛡️</span>
        <div class="staff-menu-text">
            <strong>${title}</strong>
            <span>${subtitle}</span>
        </div>
        ${helpLockActive ? '<button type="button" class="staff-menu-release" onclick="endStaffHelp()">Zakończ pomoc</button>' : ''}
        ${staffApproval ? '<button type="button" class="staff-menu-release" onclick="releaseStaffApproval()">Zakończ autoryzację</button>' : ''}`;
}

// Wyjście z trybu pomocy — pracownik kończy interwencję i sprzedaż wraca.
function endStaffHelp() {
    helpLockActive = false;
    setPosLocked(false);
    releaseStaffApproval();
    showAlert('Pomoc zakończona. Zapraszamy do zakupów.', 'success');
}

// Blokada wizualna kasy podczas operacji wymagającej pracownika (HUB-361).
// Kasa nie może sprzedawać, dopóki pracownik nie zatwierdzi operacji PIN-em.
// Komunikat pokazywany jest paskiem alertu u góry ekranu (nad overlayem).
function setPosLocked(locked, title, text) {
    const overlay = document.getElementById('posLockOverlay');
    const alert = document.getElementById('alert');
    if (overlay) overlay.style.display = locked ? 'block' : 'none';
    document.body.classList.toggle('pos-locked', Boolean(locked));
    if (!alert) return;
    if (locked) {
        clearTimeout(alertHideTimer);
        alert.textContent = text || title || 'Kasa jest zablokowana do czasu potwierdzenia PIN-em.';
        alert.className = 'alert warn show';
        alert.dataset.locked = '1';
    } else if (alert.dataset.locked === '1') {
        clearTimeout(alertHideTimer);
        alert.classList.remove('show');
        alert.dataset.locked = '';
    }
}

// Zwraca Promise<boolean> — true, gdy PIN pracownika został potwierdzony.
function requestStaffApproval(action) {
    if (staffApprovalActive()) return Promise.resolve(true);
    return new Promise(resolve => {
        if (!window.onScreenKeyboard) {
            // Bez klawiatury ekranowej użytkownik nie wie, co się stało.
            showAlert('Klawiatura ekranowa nie jest dostępna — uruchom aktualizację kasy.', 'error');
            resolve(false);
            return;
        }
        const holder = document.createElement('input');
        holder.type = 'password';
        holder.id = 'staffApprovalPin';
        holder.style.display = 'none';
        document.body.appendChild(holder);
        // Kasa jest zablokowana na czas wpisywania PIN-u (HUB-361).
        setPosLocked(true, 'Potwierdzenie PIN-em pracownika', 'Wprowadź PIN, aby zatwierdzić operację.');
        if (action !== 'help') playVoiceEvent('approval-required');
        window.onScreenKeyboard.open({
            target: holder,
            title: action === 'help' ? 'Pomoc — PIN pracownika' : 'Zmiana koszyka — PIN pracownika',
            digitsOnly: true,
            maxLength: 8,
            onSubmit: async value => {
                holder.remove();
                try {
                    const res = await fetch(`${API_URL}/authorize`, {
                        method: 'POST',
                        headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({ pin: value, action })
                    });
                    const result = await res.json();
                    if (!res.ok || !result.success) {
                        setPosLocked(false);
                        showAlert(result.message || 'Nieprawidłowy PIN pracownika.', 'error');
                        resolve(false);
                        return;
                    }
                    grantStaffApproval(result.employee);
                    // Autoryzacja udana — kasa wraca do sprzedaży.
                    // (W trybie Pomocy blokada zakładana jest ponownie
                    // w requestHelp, bo sprzedaż jest wstrzymana do
                    // zakończenia pomocy.)
                    setPosLocked(false);
                    resolve(true);
                } catch (error) {
                    setPosLocked(false);
                    showAlert('Nie udało się zweryfikować PIN-u.', 'error');
                    resolve(false);
                }
            },
            onCancel: () => { holder.remove(); setPosLocked(false); resolve(false); }
        });
    });
}

// Pomoc klienta wymaga potwierdzenia PIN-em pracownika; na czas pomocy
// sprzedaż jest wstrzymana (HUB-350).
let helpLockActive = false;

async function requestHelp() {
    if (helpLockActive) {
        showAlert('Pomoc jest już wyświetlana — zakończ ją, aby wrócić do sprzedaży.', 'info');
        return;
    }
    // Komunikat i głos "zaraz podejdzie asystent" od razu po kliknięciu —
    // pracownik reaguje natychmiast, PIN potwierdza tylko operację (HUB-364).
    showAlert('Połączenie z pracownikiem. Obsługa dołączy do kasy.', 'info');
    playVoiceEvent('assistance-requested');
    const approved = await requestStaffApproval('help');
    if (!approved) {
        showAlert('hide');
        return;
    }
    helpLockActive = true;
    renderStaffMenu();
    setPosLocked(true, 'Pomoc — pracownik przy kasie', 'Sprzedaż jest wstrzymana do zakończenia pomocy.');
    pomocPlay();
}

// --- Dźwięki interfejsu (HUB-344) ---
// Syntezowane krótkie sygnały (jak klikanie w Biedronce/Lidlu) — bez plików audio,
// więc startują natychmiast i nie blokują UI. Wyłączane w Ustawieniach panelu admina.
const UI_SOUNDS = {
    tap:     { freq: 1180, duration: 0.035, gain: 0.10, type: 'sine' },
    select:  { freq: 880,  duration: 0.070, gain: 0.11, type: 'triangle', slide: 1.35 },
    add:     { freq: 660,  duration: 0.060, gain: 0.11, type: 'triangle', slide: 1.6 },
    remove:  { freq: 520,  duration: 0.090, gain: 0.10, type: 'triangle', slide: 0.62 },
    error:   { freq: 240,  duration: 0.150, gain: 0.12, type: 'square' },
    success: { freq: 700,  duration: 0.060, gain: 0.11, type: 'triangle', slide: 1.3, second: { freq: 1040, delay: 0.075 } },
    nav:     { freq: 980,  duration: 0.045, gain: 0.09, type: 'sine', slide: 1.15 },
    back:    { freq: 620,  duration: 0.060, gain: 0.09, type: 'sine', slide: 0.78 },
    warn:    { freq: 420,  duration: 0.120, gain: 0.10, type: 'square', slide: 0.9 },
    page:    { freq: 1500, duration: 0.025, gain: 0.08, type: 'sine' }
};

// Każde kliknięcie w interfejsie wydaje dźwięk; ton zależy od miejsca (HUB-344).
const UI_SOUND_BY_SELECTOR = [
    ['.numpad-btn', 'tap'],
    ['.payment-btn', 'select'],
    ['.modal-btn.confirm', 'success'],
    ['.modal-btn.cancel', 'back'],
    ['.remove-btn', 'remove'],
    ['.btn-danger', 'remove'],
    ['.btn-success', 'success'],
    ['.btn-warning', 'warn'],
    ['.btn-outline-primary', 'select'],
    ['.btn-primary', 'select'],
    ['.product-card', 'add'],
    ['.category-btn', 'nav'],
    ['.modal-close', 'back'],
    ['.scanner-input', 'page']
];

function uiSoundForElement(element) {
    if (!element || !element.closest) return 'tap';
    for (const [selector, sound] of UI_SOUND_BY_SELECTOR) {
        if (element.matches(selector) || element.closest(selector)) return sound;
    }
    return 'tap';
}

let uiAudioContext = null;
let uiSoundsEnabled = true;

function uiSoundsAllowed() {
    if (uiSoundsEnabled === false) return false;
    if (storeSettings && storeSettings.uiSounds === false) return false;
    return true;
}

function getUiAudioContext() {
    if (uiAudioContext) return uiAudioContext;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    uiAudioContext = new Ctor();
    return uiAudioContext;
}

function playUiTone(ctx, spec, startAt) {
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    oscillator.type = spec.type || 'sine';
    oscillator.frequency.setValueAtTime(spec.freq, startAt);
    if (spec.slide) oscillator.frequency.exponentialRampToValueAtTime(Math.max(60, spec.freq * spec.slide), startAt + spec.duration);
    gain.gain.setValueAtTime(0.0001, startAt);
    gain.gain.exponentialRampToValueAtTime(spec.gain, startAt + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, startAt + spec.duration);
    oscillator.connect(gain);
    gain.connect(ctx.destination);
    oscillator.start(startAt);
    oscillator.stop(startAt + spec.duration + 0.02);
}

// Delegat zdarzeń: każde kliknięcie w POS wydaje dźwięk (HUB-344).
let uiSoundHandlerBound = false;
function bindUiSoundHandler() {
    if (uiSoundHandlerBound) return;
    uiSoundHandlerBound = true;
    document.addEventListener('click', event => {
        const element = event.target instanceof Element ? event.target : null;
        if (!element) return;
        if (element.closest('[data-no-sound]')) return;
        if (element.id === 'barcodeInput') return;
        playUiSound(uiSoundForElement(element));
    }, true);
}

function playUiSound(kind) {
    if (!uiSoundsAllowed()) return;
    const spec = UI_SOUNDS[kind];
    if (!spec) return;
    const ctx = getUiAudioContext();
    if (!ctx) return;
    try {
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        const now = ctx.currentTime + 0.001;
        playUiTone(ctx, spec, now);
        if (spec.second) playUiTone(ctx, spec.second, now + spec.second.delay);
    } catch (error) {
        // Dźwięki są dodatkiem — błąd nie może zepsuć interfejsu.
    }
}

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

function createSaleId() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    if (window.crypto?.getRandomValues) return Array.from(window.crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
    return `sale-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// --- Initialization ---

let banners = [];
let currentBannerIdx = 0;

async function init() {
    bindUiSoundHandler();
    const versionPromise = window.desktopAPI?.getVersion?.();
    versionPromise?.then(version => { posVersion = version; }).catch(() => {});
    await loadSettings();
    await renderCategories();
    await loadVoiceTriggerMap();
    await loadBanners();
    await loadEnabledPlugins();
    startBarcodeFocusInterval();
    startBannerCycle();
    startSystemCheck(); 
    
    // Auto-refresh banners every 60 seconds
    setInterval(loadBanners, 60000);
    setInterval(loadVoiceTriggerMap, 60000);
    setInterval(sendPosHeartbeat, 5000);
    sendPosHeartbeat();
    window.desktopAPI?.onUpdateState?.(handleManagedUpdateState);
}

// --- Wtyczki (katalog plugins/) ---
// Włączone wtyczki są pobierane z serwera i wstrzykiwane jako skrypty.
// Wtyczka dołączona do aplikacji (bundled) jest już załadowana przez index.html.
async function loadEnabledPlugins() {
    let plugins = [];
    try {
        const response = await fetch(`${API_URL}/plugins/enabled`);
        if (!response.ok) return;
        const result = await response.json();
        plugins = Array.isArray(result.data) ? result.data : [];
    } catch (error) {
        console.error('Plugins failed:', error);
        return;
    }

    for (const plugin of plugins) {
        if (plugin.bundled) continue;
        const entry = plugin.entry || 'index.js';
        if (!/^[A-Za-z0-9._-]+$/.test(entry)) continue;
        await loadPluginScript(plugin.id, entry);
    }

    // Emulator terminala płatniczego: włączony, gdy wtyczka jest włączona w katalogu,
    // a scenariusz odpowiedzi pochodzi z konfiguracji wtyczki (HUB-357).
    const terminalPlugin = plugins.find(plugin => plugin.id === 'payment-terminal-simulator');
    if (window.terminalEmulator && typeof window.terminalEmulator.setEnabled === 'function') {
        window.terminalEmulator.setEnabled(Boolean(terminalPlugin));
        if (terminalPlugin && typeof window.terminalEmulator.setScenario === 'function') {
            window.terminalEmulator.setScenario(terminalPlugin.config?.scenario || 'approve');
        }
        if (terminalPlugin && typeof window.terminalEmulator.setMode === 'function') {
            window.terminalEmulator.setMode(terminalPlugin.config?.mode || 'auto');
        }
        if (terminalPlugin && typeof window.terminalEmulator.setRequirePinAbove === 'function') {
            window.terminalEmulator.setRequirePinAbove(terminalPlugin.config?.requirePinAbove ?? 100);
        }
    }
}

function loadPluginScript(pluginId, entry) {
    return new Promise(resolve => {
        const existing = document.querySelector(`script[data-plugin="${pluginId}"]`);
        if (existing) { resolve(); return; }
        const script = document.createElement('script');
        script.src = `${API_URL}/plugins/${encodeURIComponent(pluginId)}/download?file=${encodeURIComponent(entry)}`;
        script.dataset.plugin = pluginId;
        script.onload = resolve;
        script.onerror = () => { console.error(`Plugin ${pluginId} failed to load`); resolve(); };
        document.head.appendChild(script);
    });
}

async function sendPosHeartbeat() {
    try {
        const state = managedUpdateRunning ? 'maintenance' : (cart.length ? 'sale-active' : 'ready');
        const response = await fetch(`${API_URL}/pos/heartbeat`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-POS-ID': POS_ID },
            body: JSON.stringify({ posId: POS_ID, state, version: posVersion, saleId: cart.length ? activeSaleId : null })
        });
        const data = await response.json();
        if (data.command && !pendingUpdateCommandId) await requestManagedUpdate(data.command.id);
    } catch (error) {}
}

async function reportManagedUpdate(state, stage, progress = 0) {
    const overlay = document.getElementById('updateProgressOverlay');
    const percent = Math.max(0, Math.min(100, Math.round(progress)));
    document.getElementById('updateProgressStage').textContent = stage;
    document.getElementById('posUpdateProgressBar').style.width = `${percent}%`;
    document.getElementById('posUpdateProgressLabel').textContent = `${percent}%`;
    document.getElementById('posUpdateProgressDetail').textContent = state === 'failed' ? 'Poproś administratora o pomoc.' : 'Nie wyłączaj kasy.';
    if (['maintenance', 'checking', 'downloading', 'installing', 'restarting', 'health-check'].includes(state)) overlay.style.display = 'flex';
    try {
        if (pendingUpdateCommandId) await fetch(`${API_URL}/pos/update/progress`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-POS-ID': POS_ID },
            body: JSON.stringify({ updateId: pendingUpdateCommandId, posId: POS_ID, state, stage, progress: percent, version: posVersion })
        });
    } catch (error) {}
}

// Błąd aktualizacji nie może unieruchomić kasy — flagi wracają do stanu
// sprzedaży, a administrator widzi komunikat i może spróbować ponownie.
async function failManagedUpdate(message) {
    await reportManagedUpdate('failed', message);
    document.getElementById('updateProgressOverlay').style.display = 'none';
    managedUpdateRunning = false;
    updateRequested = false;
    pendingUpdateCommandId = null;
    const notice = document.getElementById('updateNotice');
    if (notice) notice.style.display = 'none';
}

async function requestManagedUpdate(updateId) {
    pendingUpdateCommandId = updateId;
    updateRequested = true;
    const notice = document.getElementById('updateNotice');
    if (cart.length) {
        notice.textContent = 'Zaplanowano aktualizację. Dokończ bieżący paragon; kasa nie rozpocznie nowej sprzedaży.';
        notice.style.display = 'block';
        await reportManagedUpdate('draining', 'Oczekiwanie na zakończenie sprzedaży');
        return;
    }
    await beginManagedUpdate();
}

async function beginManagedUpdate() {
    if (!pendingUpdateCommandId || managedUpdateRunning) return;
    if (cart.length) return;
    managedUpdateRunning = true;
    updateRequested = true;
    document.getElementById('updateNotice').style.display = 'none';
    await reportManagedUpdate('maintenance', 'Kasa przechodzi w tryb serwisowy');
    if (!window.desktopAPI?.checkUpdates || !window.desktopAPI?.downloadUpdate) {
        await failManagedUpdate('Ta kasa nie obsługuje aktualizacji automatycznej');
        return;
    }
    await reportManagedUpdate('checking', 'Sprawdzanie pakietu aktualizacji');
    let check;
    try { check = await window.desktopAPI.checkUpdates(); }
    catch (error) {
        await failManagedUpdate('Nie udało się sprawdzić aktualizacji');
        return;
    }
    if (!check?.success) {
        await failManagedUpdate('Nie udało się sprawdzić aktualizacji');
        return;
    }
    if (!check.updateAvailable) {
        await reportManagedUpdate('not-needed', 'Kasa ma już najnowszą wersję');
        document.getElementById('updateProgressOverlay').style.display = 'none';
        managedUpdateRunning = false;
        updateRequested = false;
        pendingUpdateCommandId = null;
        return;
    }
    await reportManagedUpdate('downloading', 'Pobieranie aktualizacji', 0);
    let result;
    try { result = await window.desktopAPI.downloadUpdate(); }
    catch (error) {
        await failManagedUpdate('Pobieranie aktualizacji nie powiodło się');
        return;
    }
    if (!result?.success) await failManagedUpdate('Pobieranie aktualizacji nie powiodło się');
}

async function handleManagedUpdateState(update) {
    if (!pendingUpdateCommandId) return;
    if (update.state === 'checking') await reportManagedUpdate('checking', 'Sprawdzanie pakietu aktualizacji');
    if (update.state === 'downloading') await reportManagedUpdate('downloading', 'Pobieranie aktualizacji', update.percent || 0);
    if (update.state === 'downloaded') {
        await reportManagedUpdate('restarting', 'Pobieranie zakończone. Instalowanie i ponowne uruchamianie', 100);
        setTimeout(() => window.desktopAPI?.installUpdate?.(), 500);
    }
    if (update.state === 'not-available') {
        await reportManagedUpdate('not-needed', 'Kasa ma już najnowszą wersję');
        document.getElementById('updateProgressOverlay').style.display = 'none';
        managedUpdateRunning = false;
        updateRequested = false;
        pendingUpdateCommandId = null;
    }
    if (update.state === 'error') await failManagedUpdate(`Błąd aktualizacji: ${update.message || 'nieznany błąd'}`);
}

function startSystemCheck() {
    const check = async () => {
        try {
            const res = await fetch(`${API_URL}/system/status`);
            const data = await res.json();
            const screen = document.getElementById('maintenanceScreen');
            if (data.maintenance) {
                if (screen.style.display !== 'flex') screen.style.display = 'flex';
            } else {
                if (screen.style.display !== 'none') screen.style.display = 'none';
            }
        } catch (e) {}
    };
    check();
    setInterval(check, 10000); // Rzadziej
}

async function loadBanners() {
    try {
        const res = await fetch(`${API_URL}/banners`);
        banners = await res.json();
        if (!Array.isArray(banners)) banners = [];
    } catch (e) { console.error('Banners failed:', e); }
    renderStartAd();
}

// Jednostki reklamowe (HUB-348): grafika w miejscu 'start' jest tłem ekranu
// powitalnego, 'top' — paskiem nad kasą, 'receipt' — dolną częścią paragonu.
function bannersFor(placement) {
    return banners.filter(banner => (banner.placement || 'top') === placement);
}

function renderStartAd() {
    const image = document.getElementById('startAdBanner');
    const screen = document.getElementById('startScreen');
    if (!image || !screen) return;
    const ad = bannersFor('start')[0];
    if (!ad) {
        image.style.display = 'none';
        image.src = '';
        screen.classList.remove('has-ad');
        return;
    }
    image.src = `${window.location.origin}${ad.path}`;
    image.style.display = 'block';
    screen.classList.add('has-ad');
}

function startBannerCycle() {
    const bannerImg = document.getElementById('activeBanner');
    const container = document.getElementById('bannerContainer');
    const topBanners = bannersFor('top');

    const cycle = () => {
        if (topBanners.length === 0) {
            container.style.display = 'none';
            return;
        }

        container.style.display = 'block';
        const b = topBanners[currentBannerIdx % topBanners.length];

        const tempImg = new Image();
            tempImg.src = `${window.location.origin}${b.path}`;
        tempImg.onload = () => {
            bannerImg.style.opacity = 0;
            setTimeout(() => {
                bannerImg.src = tempImg.src;
                bannerImg.style.display = 'block';
                bannerImg.style.opacity = 1;
                currentBannerIdx = (currentBannerIdx + 1) % topBanners.length;
            }, 200); 
        };
    };

    cycle();
    setInterval(cycle, 12000); // Rzadziej zmiana banerów oszczędza CPU
}

async function loadSettings() {
    try {
        const res = await fetch(`${API_URL}/settings`);
        storeSettings = await res.json();

        // Moduł nagłośnień (HUB-346): muzyka w tle i komunikaty cykliczne.
        if (window.announcements && typeof window.announcements.init === 'function') {
            window.announcements.init().catch(() => {});
        }

        // Emulator terminala płatniczego (HUB-339/HUB-357) — włączanie i scenariusz
        // pochodzą z katalogu wtyczek, konfigurowanego w panelu admina.
        // Stan ustawiany jest w loadEnabledPlugins() po pobraniu konfiguracji wtyczki.
        if (window.terminalEmulator && typeof window.terminalEmulator.setEnabled === 'function') {
            window.terminalEmulator.setEnabled(false);
        }

        if (storeSettings.logoPath) {
            const logoUrl = `${window.location.origin}${storeSettings.logoPath}?t=${Date.now()}`;
            document.getElementById('startStoreLogo').src = logoUrl;
            document.getElementById('mainStoreLogo').src = logoUrl;
            document.getElementById('receiptStoreLogo').src = logoUrl;
            const bootLogo = document.getElementById('posBootLogo');
            if (bootLogo) bootLogo.src = logoUrl;
        }
        if (storeSettings.storeName) {
            document.getElementById('startWelcomeMessage').textContent = `Zapraszamy do ${storeSettings.storeName}`;
            const posStoreName = document.getElementById('posStoreName');
            if (posStoreName) posStoreName.textContent = storeSettings.storeName;
            document.getElementById('receiptStoreInfo').innerHTML = `
                <p><strong>SKLEP ${escapeHtml(storeSettings.storeName.toUpperCase())}</strong><br>
                ${escapeHtml(storeSettings.address || '')}<br>
                NIP: ${escapeHtml(storeSettings.nip || '')}</p>
            `;
        }
        if (!window.__posBootStarted) {
            window.__posBootStarted = true;
            if (storeSettings.bootloader?.posEnabled) {
                runPosBootSequence(storeSettings.bootloader);
            }
        }
        setupInactivityResetTimer();
    } catch (err) {
        console.error('Failed to load settings:', err);
    }
}

let inactivityResetTimer = null;
function resetInactivityCountdown() {
    clearTimeout(inactivityResetTimer);
    const seconds = Number(storeSettings?.inactivityResetSeconds || 0);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    const screen = document.getElementById('startScreen');
    if (!screen || screen.style.display !== 'none') return;
    inactivityResetTimer = setTimeout(() => {
        const startEl = document.getElementById('startScreen');
        if (!startEl || startEl.style.display !== 'none') return;
        document.querySelectorAll('.weight-modal.show, .payment-modal.show, .receipt-modal.show, .barcode-modal.show').forEach(m => m.classList.remove('show'));
        showStartScreen();
    }, seconds * 1000);
}

function runPosBootSequence(cfg) {
    const bootEl = document.getElementById('posBootScreen');
    if (!bootEl) return;
    const titleEl = document.getElementById('posBootTitle');
    const subEl = document.getElementById('posBootSubtitle');
    const stepsEl = document.getElementById('posBootSteps');
    const barEl = document.getElementById('posBootBar');

    if (titleEl) titleEl.textContent = (cfg?.posTitle || storeSettings?.storeName || 'Self Checkout OS').trim();
    if (subEl) subEl.textContent = (cfg?.posSubtitle || 'Inicjalizacja stanowiska kasowego…').trim();

    const duration = Math.max(800, Math.min(15000, Number(cfg?.posDurationMs) || 2500));
    const lines = [
        '▸ Ładowanie konfiguracji sklepu i motywów... OK',
        '▸ Synchronizacja bazy produktów i promocji... OK',
        `▸ Kanał stanowiska ${escapeHtml(POS_ID)} oraz audio... GOTOWY`,
        '★ System kasowy gotowy do pracy!'
    ];
    bootEl.classList.remove('hidden');
    bootEl.style.display = 'flex';
    if (stepsEl) stepsEl.innerHTML = `<div>${lines[0]}</div>`;
    if (barEl) barEl.style.width = '20%';

    setTimeout(() => {
        if (stepsEl) stepsEl.innerHTML += `<div>${lines[1]}</div>`;
        if (barEl) barEl.style.width = '55%';
    }, Math.round(duration * 0.28));
    setTimeout(() => {
        if (stepsEl) stepsEl.innerHTML += `<div>${lines[2]}</div>`;
        if (barEl) barEl.style.width = '86%';
    }, Math.round(duration * 0.62));
    setTimeout(() => {
        if (stepsEl) stepsEl.innerHTML += `<div style="color:#facc15">${lines[3]}</div>`;
        if (barEl) barEl.style.width = '100%';
    }, Math.round(duration * 0.88));
    setTimeout(() => {
        bootEl.classList.add('hidden');
        setTimeout(() => { bootEl.style.display = 'none'; }, 420);
    }, duration);
}

function setupInactivityResetTimer() {
    if (!window.__scsInactivityBound) {
        window.__scsInactivityBound = true;
        for (const evt of ['pointerdown', 'keydown', 'touchstart', 'click']) {
            document.addEventListener(evt, resetInactivityCountdown, { passive: true });
        }
    }
    resetInactivityCountdown();
}

// --- Start Screen Logic ---

function hideStartScreen() {
    if (updateRequested) { beginManagedUpdate(); return; }
    const screen = document.getElementById('startScreen');
    if (screen) {
        screen.classList.add('hidden');
        playVoiceEvent('start-screen');
        setTimeout(() => {
            screen.style.display = 'none';
            barcodeInput.focus();
            resetInactivityCountdown();
        }, 500);
    }
}

// --- Klawiatura ekranowa (HUB-343) ---
let keyboardContainer = null;
let keyboardInput = null;

function openKeyboard(input) {
    keyboardContainer = document.getElementById('keyboard-container');
    if (!keyboardContainer) {
        keyboardContainer = document.createElement('div');
        keyboardContainer.className = 'keyboard-container';
        document.body.appendChild(keyboardContainer);
    }
    keyboardContainer.style.display = 'flex';
    const inputEl = document.getElementById('keyboard-input');
    if (inputEl) inputEl.value = input.value || '';
    keyboardInput = input;
    keyboardInput.focus();
}

function closeKeyboard() {
    const container = document.getElementById('keyboard-container');
    if (container) container.style.display = 'none';
    keyboardInput = null;
}

function pressKey(key) {
    if (!keyboardInput) return;
    if (key === '⌫') {
        keyboardInput.value = keyboardInput.value.slice(0, -1);
    } else if (key === '✓') {
        closeKeyboard();
    } else {
        keyboardInput.value += key;
    }
    keyboardInput.focus();
}

function showStartScreen() {
    const screen = document.getElementById('startScreen');
    if (screen) {
        screen.style.display = 'flex';
        void screen.offsetWidth;
        screen.classList.remove('hidden');
        cart = [];
        activeSaleId = null;
        cart.hasLoyaltyCard = false;
        cart.loyaltyCardCode = null;
        cart.loyaltyCardMessage = null;
        buyerNipDraft = '';
        updateDisplay();
        document.getElementById('productsList').innerHTML = '';
        loadSettings();
        renderCategories();
    }
}

function pomocPlay() {
    // Komunikat głosowy "zaraz podejdzie asystent" odtwarza się od razu po
    // kliknięciu Pomoc (w requestHelp) — tu tylko potwierdzenie na ekranie.
    showAlert('WEZWANO POMOC! Proszę czekać na asystenta.', 'error');
}

// --- Audio & UI Helpers ---

function showLoading(elementId, show) {
    const element = document.getElementById(elementId);
    if (element) {
        if (show) element.classList.add('show');
        else element.classList.remove('show');
    }
}

function showAlert(message, type) {
    const alert = document.getElementById('alert');
    if (!alert) return;
    // Komunikat blokady kasy ma pierwszeństwo — nie nadpisuj go innym.
    if (alert.dataset.locked === '1' && type !== 'hide') return;
    if (type === 'hide') {
        clearTimeout(alertHideTimer);
        alert.classList.remove('show');
        return;
    }
    // Poprzedni komunikat nie może ukryć nowego — kasujemy jego timer.
    clearTimeout(alertHideTimer);
    alert.textContent = message;
    alert.className = `alert ${type} show`;
    if (type === 'success' || type === 'info') {
        alertHideTimer = setTimeout(() => alert.classList.remove('show'), 3000);
    }
}

function playAudio(id) {
    const audio = document.getElementById(id);
    if (audio) {
        audio.currentTime = 0;
        audio.play().catch(console.error);
    }
}

async function loadVoiceTriggerMap() {
    try {
        const response = await fetch(`${API_URL}/voice-messages`);
        if (!response.ok) return;
        const messages = await response.json();
        voiceTriggerMap = Object.fromEntries(messages.filter(message => message.trigger).map(message => [message.trigger, message.id]));
    } catch (error) {}
}

function playVoiceEvent(event) {
    const messageId = voiceTriggerMap[event];
    if (messageId) playAudio(messageId);
}

// --- Cart Logic ---

function addToCart(product, quantity) {
    if (product.weight && (!quantity || (quantity === 1 && !currentWeightProduct))) {
        currentWeightProduct = product;
        showWeightModal(product);
        return;
    }

    if (cart.length === 0) activeSaleId = createSaleId();
    cart.currentQuote = null;
    const existingIndex = cart.findIndex(item => item.barcode === product.barcode);

    if (existingIndex > -1) {
        if (product.weight) {
            cart[existingIndex].quantity = quantity;
        } else {
            cart[existingIndex].quantity += quantity;
        }
    } else {
        cart.push({ ...product, quantity, ageApprovalId: null });
    }

    updateDisplay();
    showAlert('Dodano: ' + product.name, 'success');
}

async function removeFromCart(index) {
    // Usunięcie pozycji wymaga zatwierdzenia przez pracownika (HUB-351).
    const item = cart[index];
    const approved = await requestStaffApproval('cart-remove');
    if (!approved) return;
    if (!item) return;
    cart.currentQuote = null;
    cart.splice(index, 1);
    if (cart.length === 0) activeSaleId = null;
    updateDisplay();
    if (updateRequested && cart.length === 0) beginManagedUpdate();
}

function updateDisplay() {
    const cartList = document.getElementById('cartList');
    const totalAmount = document.getElementById('totalAmount');
    const itemsCount = document.getElementById('itemsCount');
    const loyaltyStatus = document.getElementById('loyaltyStatus');
    const loyaltyText = document.getElementById('loyaltyText');
    const savingsEl = document.getElementById('savingsAmount');

    if (cart.hasLoyaltyCard) {
        loyaltyStatus.classList.add('active');
        loyaltyText.textContent = storeSettings.storeName ? `Karta ${storeSettings.storeName}` : 'Karta Aktywna';
    } else {
        loyaltyStatus.classList.remove('active');
        loyaltyText.textContent = 'Brak karty';
    }

    if (cart.length === 0) {
        cartList.innerHTML = '<div class="empty-cart"><div class="empty-cart-icon" style="font-size: 3rem; color: #ccc; margin-top: 50px;">🛍️</div><div style="color: #999; margin-top: 10px;">Koszyk jest pusty</div></div>';
        const emptyCounter = document.getElementById('cartListCount');
        if (emptyCounter) emptyCounter.textContent = '0';
        totalAmount.textContent = '0.00 zł';
        itemsCount.textContent = '0 produktów';
        // Pusty koszyk = nowy klient: wyczyść oszczędności poprzedniej transakcji (HUB-341).
        if (savingsEl) {
            savingsEl.style.display = 'none';
            savingsEl.textContent = '';
        }
        syncTerminalCart([], 0, 0);
        return;
    }

    let total = 0;
    let totalSavings = 0;

    cartList.innerHTML = cart.map((item, index) => {
        const quoteItem = cart.currentQuote?.items?.find(quoted => quoted.barcode === item.barcode);
        const promoActive = item.promotionPrice && (!item.cardOnly || (item.cardOnly && cart.hasLoyaltyCard));
        const price = quoteItem ? quoteItem.unitPrice : (promoActive ? item.promotionPrice : item.price);
        const lineTotal = quoteItem ? quoteItem.lineTotal : item.quantity * price;
        total += lineTotal;

        if (promoActive) {
            totalSavings += item.quantity * (item.price - item.promotionPrice);
        }

        const formattedQty = item.weight ? item.quantity.toFixed(3) : item.quantity;

        return `
            <div class="pos-item">
                <div class="pos-item-name">${escapeHtml(item.name)}</div>
                <div class="pos-item-price">${lineTotal.toFixed(2)} zł</div>
                <div class="pos-item-unit">${formattedQty} ${escapeHtml(item.unit || 'szt')} × ${price.toFixed(2)} PLN</div>
                <div class="pos-item-actions">
                    <button class="pos-item-btn" onclick="showQuantityModal(${index})">Zmień ilość</button>
                    <button class="pos-item-btn danger" onclick="removeFromCart(${index})">Usuń</button>
                </div>
                ${promoActive ? `<div class="pos-item-note">Cena promocyjna ${price.toFixed(2)} zł (katalogowo ${item.price.toFixed(2)} zł)</div>` : ''}
                ${item.cardOnly && !cart.hasLoyaltyCard ? '<div class="pos-item-note" style="color:#e31e24">Zeskanuj kartę, aby oszczędzić!</div>' : ''}
                ${item.minimumAge ? `<div class="pos-item-note" style="color:${item.ageApprovalId ? '#198754' : '#dc3545'}">${item.ageApprovalId ? '✓ Wiek potwierdzony' : `⚠ Wymaga potwierdzenia ${item.minimumAge}+`}</div>` : ''}
            </div>
        `;
    }).join('');

    const counterEl = document.getElementById('cartListCount');
    if (counterEl) counterEl.textContent = String(cart.length);

    if (cart.currentQuote) totalSavings = cart.currentQuote.savings || 0;

    totalAmount.textContent = `${total.toFixed(2)} zł`;

    if (savingsEl) {
        if (totalSavings > 0) {
            savingsEl.style.display = 'block';
            savingsEl.textContent = `Twoje oszczędności: ${totalSavings.toFixed(2)} zł`;
        } else {
            savingsEl.style.display = 'none';
            savingsEl.textContent = '';
        }
    }

    itemsCount.textContent = `${cart.length} ${cart.length === 1 ? 'produkt' : 'produkty'}`;
    syncTerminalCart(cart.map(item => {
        const quoteItem = cart.currentQuote?.items?.find(quoted => quoted.barcode === item.barcode);
        const promoActive = item.promotionPrice && (!item.cardOnly || (item.cardOnly && cart.hasLoyaltyCard));
        const unitPrice = quoteItem ? quoteItem.unitPrice : (promoActive ? item.promotionPrice : item.price);
        const lineTotal = quoteItem ? quoteItem.lineTotal : item.quantity * unitPrice;
        return { name: item.name, quantity: item.quantity, unit: item.unit || 'szt.', unitPrice, lineTotal };
    }), total, totalSavings);
}

let terminalCartSyncTimer = null;
function syncTerminalCart(items, total, savings) {
    if (!window.terminalEmulator || !window.terminalEmulator.isEnabled()) return;
    clearTimeout(terminalCartSyncTimer);
    terminalCartSyncTimer = setTimeout(() => {
        fetch(`${API_URL}/terminal/cart`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ posId: POS_ID, items, total, savings })
        }).catch(() => {});
    }, 120);
}

// --- Scanning ---

async function scanBarcode() {
    if (updateRequested && cart.length === 0) { beginManagedUpdate(); return; }
    const barcode = barcodeInput.value.trim();
    if (!barcode) return;
    barcodeInput.value = '';

    try {
        showLoading('scanLoading', true);
        const res = await fetch(`${API_URL}/scan/${barcode}`);
        const data = await res.json();

        if (data.success) {
            if (data.isLoyaltyCard) {
                cart.currentQuote = null;
                cart.hasLoyaltyCard = true;
                cart.loyaltyCardCode = barcode;
                cart.loyaltyCardMessage = data.message;
                
                try {
                    const promoRes = await fetch(`${API_URL}/promotions`);
                    const allPromos = await promoRes.json();
                    
                    cart.forEach(item => {
                        const promo = allPromos.find(p => p.barcode === item.barcode);
                        if (promo) {
                            item.promotionPrice = promo.newPrice;
                            item.cardOnly = promo.cardOnly;
                        }
                    });
                } catch (e) { console.error('Failed to sync promos:', e); }

                showAlert('Karta lojalnościowa zaakceptowana', 'success');
                playVoiceEvent('loyalty-card-scanned');
                updateDisplay();
            } else {
                const product = data.product;
                if (product.weight) {
                    currentWeightProduct = product;
                    showWeightModal(product);
                } else {
                    addToCart(product, 1);
                }
            }
        } else {
            showAlert('Nieznany kod!', 'error');
        }
    } catch (err) {
        showAlert('Błąd serwera', 'error');
    } finally {
        showLoading('scanLoading', false);
    }
}

const CATEGORY_ICONS = {
    'pieczywo': '🍞', 'nabial': '🥛', 'owoce': '🍎', 'warzywa': '🥕',
    'mieso': '🥩', 'nabiał': '🥛', 'pieczyw': '🍞', 'owoce i warzywa': '🥦',
    'cukierki i bakalie': '🍬', 'papiery': '🧻', 'chemia': '🧴', 'inne': '📦'
};

function categoryIcon(category) {
    const name = String(category || '').toLowerCase();
    if (CATEGORY_ICONS[name]) return CATEGORY_ICONS[name];
    for (const [key, icon] of Object.entries(CATEGORY_ICONS)) {
        if (name.includes(key)) return icon;
    }
    return '📦';
}

// Ręczne wpisanie kodu produktu (HUB-349): pole jest niewidoczne,
// klawiatura ekranowa otwiera się po wyborze kafelka.
// Ręczne wpisanie kodu produktu (HUB-360): modal z numpadem EAN.
// Kasa normalnie reaguje na skaner kodów i wybór produktu z listy.
let barcodeDraft = '';
const BARCODE_MAX_DIGITS = 14;   // EAN-8, EAN-13 i EAN-14

function openBarcodeEntry() {
    barcodeDraft = '';
    renderBarcodeDraft();
    const modal = document.getElementById('barcodeModal');
    if (!modal) return;
    modal.classList.add('show');
    playUiSound('select');
}

function closeBarcodeEntry() {
    const modal = document.getElementById('barcodeModal');
    if (modal) modal.classList.remove('show');
    barcodeDraft = '';
    renderBarcodeDraft();
    barcodeInput.focus();
}

function renderBarcodeDraft() {
    const display = document.getElementById('barcodeDisplay');
    const counter = document.getElementById('barcodeCounter');
    if (counter) counter.textContent = `${barcodeDraft.length} / 13 cyfr`;
    if (!display) return;
    display.textContent = barcodeDraft || '—';
    display.classList.toggle('empty', !barcodeDraft);
    // Dłuższy kod — mniejsza czcionka, żeby wszystkie cyfry były widoczne.
    display.style.fontSize = barcodeDraft.length > 12 ? '1.5rem' : '2.2rem';
    display.style.letterSpacing = barcodeDraft.length > 12 ? '.14em' : '.28em';
}

function appendBarcodeDigit(digit) {
    if (barcodeDraft.length >= BARCODE_MAX_DIGITS) return;
    barcodeDraft += digit;
    renderBarcodeDraft();
    playUiSound('tap');
}

function backspaceBarcode() {
    barcodeDraft = barcodeDraft.slice(0, -1);
    renderBarcodeDraft();
    playUiSound('remove');
}

function clearBarcode() {
    barcodeDraft = '';
    renderBarcodeDraft();
    playUiSound('remove');
}

function submitBarcodeEntry() {
    const code = barcodeDraft.trim();
    const modal = document.getElementById('barcodeModal');
    if (modal) modal.classList.remove('show');
    barcodeDraft = '';
    renderBarcodeDraft();
    if (!code) { showAlert('Wpisz kod produktu.', 'error'); return; }
    barcodeInput.value = code;
    scanBarcode();
}

let catalogCategories = [];
let catalogCategoryPage = 0;
const CATEGORIES_PER_PAGE = 5;
let catalogProducts = [];
let catalogProductPage = 0;
const PRODUCTS_PER_PAGE = 9;
let activeCategoryName = '';

async function renderCategories() {
    const grid = document.getElementById('categoriesGrid');
    if (!grid) return;
    try {
        const [prodRes, catRes] = await Promise.all([
            fetch(`${API_URL}/products`),
            fetch(`${API_URL}/categories`).catch(() => null)
        ]);
        const products = await prodRes.json();
        const catPayload = catRes && catRes.ok ? await catRes.json() : null;
        const managedCats = Array.isArray(catPayload?.data) ? catPayload.data : [];
        const productCatNames = new Set(products.map(product => product.category).filter(Boolean));
        const ordered = managedCats.length
            ? managedCats.filter(c => productCatNames.has(c.name) || c.productCount > 0)
            : [...productCatNames].sort().map(name => ({ name, icon: categoryIcon(name) }));
        catalogCategories = [
            ...ordered,
            { name: '__all__', label: 'Wszystkie produkty', icon: '🧾' }
        ];
        if (catalogCategoryPage * CATEGORIES_PER_PAGE >= catalogCategories.length) catalogCategoryPage = 0;
        renderCategoryPage();
    } catch (error) {
        grid.innerHTML = '<span class="text-muted">Nie udało się pobrać kategorii.</span>';
    }
}

function renderCategoryPage() {
    const grid = document.getElementById('categoriesGrid');
    if (!grid) return;
    const totalPages = Math.max(1, Math.ceil(catalogCategories.length / CATEGORIES_PER_PAGE));
    const page = Math.max(0, Math.min(catalogCategoryPage, totalPages - 1));
    catalogCategoryPage = page;
    const slice = catalogCategories.slice(page * CATEGORIES_PER_PAGE, (page + 1) * CATEGORIES_PER_PAGE);
    const tiles = slice.map(c => {
        const isAll = c.name === '__all__';
        const label = c.label || c.name;
        const active = activeCategoryName === c.name ? 'active' : '';
        return `
            <button class="category-btn ${active}" onclick="showCategory('${escapeHtml(c.name).replace(/'/g, "\\'")}')">
                <span class="category-icon">${escapeHtml(c.icon || categoryIcon(c.name))}</span>
                <span>${escapeHtml(label)}</span>
            </button>`;
    }).join('');

    const pager = totalPages > 1 ? `
        <div class="pos-cat-pager">
            <button type="button" class="pos-pager-btn" onclick="changeCategoryPage(-1)" ${page === 0 ? 'disabled' : ''}>‹</button>
            <span class="pos-pager-info">Kategorie ${page + 1}/${totalPages}</span>
            <button type="button" class="pos-pager-btn" onclick="changeCategoryPage(1)" ${page >= totalPages - 1 ? 'disabled' : ''}>›</button>
        </div>` : '';
    grid.innerHTML = `<div class="categories-row">${tiles}</div>${pager}`;
}

function changeCategoryPage(delta) {
    const totalPages = Math.max(1, Math.ceil(catalogCategories.length / CATEGORIES_PER_PAGE));
    catalogCategoryPage = Math.max(0, Math.min(totalPages - 1, catalogCategoryPage + delta));
    renderCategoryPage();
}

async function showCategory(category) {
    try {
        activeCategoryName = category;
        renderCategoryPage();
        const res = await fetch(`${API_URL}/products`);
        const all = await res.json();
        catalogProducts = category === '__all__' ? all : all.filter(p => p.category === category);
        catalogProductPage = 0;
        renderProductPage();
    } catch (e) {
        showAlert('Błąd kategorii', 'error');
    }
}

function renderProductPage() {
    const list = document.getElementById('productsList');
    if (!list) return;
    if (!catalogProducts.length) {
        list.innerHTML = '<div class="text-muted" style="padding:20px;text-align:center;">Brak produktów w tej kategorii.</div>';
        return;
    }
    const totalPages = Math.max(1, Math.ceil(catalogProducts.length / PRODUCTS_PER_PAGE));
    const page = Math.max(0, Math.min(catalogProductPage, totalPages - 1));
    catalogProductPage = page;
    const startIdx = page * PRODUCTS_PER_PAGE;
    const slice = catalogProducts.slice(startIdx, startIdx + PRODUCTS_PER_PAGE);

    const cardsHtml = slice.map((p, i) => {
        const globalIndex = startIdx + i;
        const imgHtml = p.imagePath
            ? `<img src="${window.location.origin}${escapeHtml(p.imagePath)}" class="product-image">`
            : `<div class="product-image-placeholder">${escapeHtml(categoryIcon(p.category))}</div>`;
        const promotionActive = p.promotionPrice && (!p.cardOnly || cart.hasLoyaltyCard);
        const shownPrice = promotionActive ? Number(p.promotionPrice) : Number(p.price);
        return `
            <div class="product-card" data-product-index="${globalIndex}">
                ${imgHtml}
                <div class="product-name">${escapeHtml(p.name)}</div>
                <div class="product-price">${shownPrice.toFixed(2)} zł${p.weight ? '/kg' : ''}</div>
                ${promotionActive ? `<div class="small text-success">Promocja · było ${Number(p.price).toFixed(2)} zł${p.weight ? '/kg' : ''}</div>` : ''}
                ${p.cardOnly && !cart.hasLoyaltyCard ? '<div class="small text-muted">Cena promocyjna po zeskanowaniu karty</div>' : ''}
            </div>`;
    }).join('');

    const pagerHtml = totalPages > 1 ? `
        <div class="pos-products-pager">
            <button type="button" class="pos-pager-btn" onclick="changeProductPage(-1)" ${page === 0 ? 'disabled' : ''}>‹ Poprzednia</button>
            <span class="pos-pager-info">Ekran ${page + 1} z ${totalPages} (${catalogProducts.length} poz.)</span>
            <button type="button" class="pos-pager-btn" onclick="changeProductPage(1)" ${page >= totalPages - 1 ? 'disabled' : ''}>Następna ›</button>
        </div>` : '';

    list.innerHTML = `<div class="products-page-grid">${cardsHtml}</div>${pagerHtml}`;
    list.onclick = event => {
        const card = event.target.closest('[data-product-index]');
        const product = card && catalogProducts[Number(card.dataset.productIndex)];
        if (product) addToCart(product, 1);
    };
}

function changeProductPage(delta) {
    const totalPages = Math.max(1, Math.ceil(catalogProducts.length / PRODUCTS_PER_PAGE));
    catalogProductPage = Math.max(0, Math.min(totalPages - 1, catalogProductPage + delta));
    renderProductPage();
}

// Obsługa gestu przesunięcia w bok (swipe) na liście produktów
(() => {
    const list = document.getElementById('productsList');
    if (!list) return;
    let touchStartX = 0;
    list.addEventListener('touchstart', e => { touchStartX = e.changedTouches[0].screenX; }, { passive: true });
    list.addEventListener('touchend', e => {
        const delta = e.changedTouches[0].screenX - touchStartX;
        if (Math.abs(delta) > 55 && catalogProducts.length > PRODUCTS_PER_PAGE) {
            changeProductPage(delta < 0 ? 1 : -1);
        }
    }, { passive: true });
})();

// --- Modals ---

// --- Klawiatura ekranowa (HUB-343) ---
function openBuyerNipKeyboard() {
    if (!window.onScreenKeyboard) { showAlert('Klawiatura ekranowa nie jest dostępna.', 'error'); return; }
    window.onScreenKeyboard.open({
        target: 'buyerNipInput',
        title: 'NIP nabywcy (10 cyfr)',
        digitsOnly: true,
        maxLength: 10,
        onChange: value => { buyerNipDraft = value; },
        onSubmit: value => {
            buyerNipDraft = value;
            if (value && !isValidPolishNip(value)) showAlert('Sprawdź numer NIP (wymagane 10 cyfr)', 'error');
        }
    });
}

function openSystemControlKeyboard() {
    if (!window.onScreenKeyboard) { showAlert('Klawiatura ekranowa nie jest dostępna.', 'error'); return; }
    const holder = document.createElement('input');
    holder.type = 'password';
    holder.id = 'systemControlPin';
    holder.style.display = 'none';
    document.body.appendChild(holder);
    window.onScreenKeyboard.open({
        target: holder,
        title: 'System Kontrolny — PIN autoryzacyjny',
        digitsOnly: true,
        maxLength: 8,
        onSubmit: value => {
            holder.remove();
            if (value) verifyExitPin(value);
        },
        onCancel: () => holder.remove()
    });
}

function showWeightModal(product) {
    document.getElementById('weightProductName').textContent = product.name;
    document.getElementById('weightInput').value = '';
    document.getElementById('weightModal').classList.add('show');
}
function appendToWeight(v) { 
    const input = document.getElementById('weightInput');
    if ((v === ',' || v === '.') && (input.value.includes(',') || input.value.includes('.'))) return;
    input.value += v; 
}
function clearWeight() { document.getElementById('weightInput').value = ''; }
function cancelWeight() { 
    document.getElementById('weightModal').classList.remove('show'); 
    currentWeightProduct = null;
}
function confirmWeight() {
    const val = document.getElementById('weightInput').value.replace(',', '.');
    const w = parseFloat(val);
    if (w > 0) {
        const prod = { ...currentWeightProduct };
        currentWeightProduct = null; 
        addToCart(prod, w);
        cancelWeight();
    }
}

let currentQtyIdx = null;
async function showQuantityModal(idx) {
    // Zmiana ilości wymaga zatwierdzenia przez pracownika (HUB-351).
    const approved = await requestStaffApproval('cart-edit');
    if (!approved) return;
    currentQtyIdx = idx;
    document.getElementById('quantityProductName').textContent = cart[idx].name;
    document.getElementById('quantityInput').value = cart[idx].quantity;
    const unitEl = document.getElementById('quantityUnit');
    if (unitEl) unitEl.textContent = cart[idx].unit || 'szt.';
    document.getElementById('quantityModal').classList.add('show');
    playVoiceEvent('quantity-required');
}
function appendToQuantity(v) { document.getElementById('quantityInput').value += v; }
function clearQuantity() { document.getElementById('quantityInput').value = ''; }
function cancelQuantity() { document.getElementById('quantityModal').classList.remove('show'); }
function confirmQuantity() {
    const val = document.getElementById('quantityInput').value.replace(',', '.');
    const q = parseFloat(val);
    if (q > 0) {
        cart.currentQuote = null;
        cart[currentQtyIdx].quantity = q;
        updateDisplay();
        cancelQuantity();
    }
}

// --- Payment & Receipt ---

async function showPaymentModal() {
    if (cart.length === 0) return showAlert('Koszyk jest pusty', 'error');
    const pendingAgeCheck = cart.find(item => item.minimumAge && !item.ageApprovalId);
    if (pendingAgeCheck) return showAgeVerification(pendingAgeCheck);
    playVoiceEvent('payment-selected');
    let quote;
    try {
        const response = await fetch(`${API_URL}/transaction/quote`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items: cart.map(item => ({ barcode: item.barcode, quantity: item.quantity })), loyaltyCardCode: cart.loyaltyCardCode })
        });
        quote = await response.json();
        if (!response.ok || !quote.success) throw new Error(quote.message || 'Nie udało się podliczyć koszyka.');
        cart.currentQuote = quote;
        updateDisplay();
    } catch (error) {
        return showAlert(error.message || 'Brak połączenia z serwerem sklepu.', 'error');
    }
    const total = quote.total;

    const modal = document.getElementById('paymentModal');
    modal.innerHTML = `
        <div class="payment-modal-content" style="max-width: 600px;">
            <h2 style="margin-bottom: 10px;">Wybierz metodę płatności</h2>
            <div class="total-amount" style="margin: 10px 0 30px 0; font-size: 3rem; color: #28a745; font-weight: 800;">${total.toFixed(2)} zł</div>

            ${window.terminalEmulator && window.terminalEmulator.isEnabled() ? `<div style="margin:0 0 12px;padding:8px 12px;border:1px dashed #2f7d32;border-radius:8px;background:#f1f8f2;font-size:.85rem;color:#2f7d32;display:flex;justify-content:space-between;align-items:center;gap:8px"><span><strong>Terminal płatniczy (symulator)</strong> — aktywny (Karta + BLIK)</span><a href="/terminal?posId=${encodeURIComponent(POS_ID)}" target="_blank" rel="noopener" style="color:#15803d;font-weight:700;text-decoration:none">Otwórz osobny terminal ↗</a></div>` : ''}
            <label style="display:block;text-align:left;margin:0 0 8px"><input type="checkbox" id="buyerNipEnabled" onchange="toggleBuyerNip()"> Dodaj NIP nabywcy</label>
            <input id="buyerNipInput" type="text" inputmode="numeric" maxlength="10" placeholder="10 cyfr NIP" oninput="buyerNipDraft=this.value" onfocus="openBuyerNipKeyboard()" readonly class="field-plain" style="display:none;width:100%;margin-bottom:16px;letter-spacing:0.12em">
            
            <div class="payment-methods">
                <button class="payment-btn cash" onclick="processPayment('GOTÓWKA')">
                    <span>💵</span> Gotówka
                </button>
                <button class="payment-btn card" onclick="processPayment('KARTA')">
                    <span>💳</span> Karta
                </button>
                <button class="payment-btn blik" onclick="${window.terminalEmulator && window.terminalEmulator.isEnabled() ? "processPayment('BLIK')" : 'showBlikInput()'}">
                    <span>📱</span> BLIK
                </button>
            </div>
            
            <button class="modal-btn cancel" onclick="closePaymentModal()" style="width: 100%; margin-top: 10px;">ANULUJ</button>
        </div>
    `;
    modal.classList.add('show');
}

// Wspólny numpad POS — używany przez modal wagi, ilości i potwierdzenia wieku.
function numpadMarkup(appendFn, options = {}) {
    const digits = options.digits || ['1','2','3','4','5','6','7','8','9'];
    const extra = options.extra || [];
    return `<div class="numpad">
        ${digits.map(digit => `<button class="numpad-btn" onclick="${appendFn}('${digit}')">${digit}</button>`).join('')}
        ${extra.map(item => `<button class="numpad-btn" onclick="${item.fn}" style="${item.style || ''}">${item.label}</button>`).join('')}
    </div>`;
}

function showAgeVerification(item) {
    playVoiceEvent('approval-required');
    const modal = document.getElementById('paymentModal');
    modal.innerHTML = `
        <div class="payment-modal-content" style="max-width:560px">
            <h2>Potwierdzenie wieku ${item.minimumAge}+</h2>
            <p>Pracownik sklepu: sprawdź wiek klienta i wpisz własny PIN.</p>
            <div style="font-size:1.2rem;font-weight:bold;margin:20px 0">${escapeHtml(item.name)}</div>
            <input id="ageCheckPin" type="password" inputmode="numeric" maxlength="8" autocomplete="off" readonly placeholder="• • • •" class="age-pin-display" aria-label="PIN pracownika">
            <div id="ageCheckError" style="color:#dc3545;margin-top:8px"></div>
            ${numpadMarkup('appendAgeCheckDigit', { digits: ['1','2','3','4','5','6','7','8','9','0'], extra: [
                { label: 'C', fn: 'clearAgeCheckPin()' },
                { label: '⌫', fn: 'backspaceAgeCheckDigit()' }
            ] })}
            <div class="modal-buttons">
                <button class="modal-btn confirm" onclick="confirmAgeCheck('${item.barcode}')">✓ Potwierdź wiek</button>
                <button class="modal-btn cancel" onclick="closePaymentModal()">✗ Anuluj płatność</button>
            </div>
        </div>`;
    modal.classList.add('show');
    // Własny numpad w modalu — bez globalnej klawiatury ekranowej, która
    // nakładała się na modal (HUB-364).
    ageCheckDraft = '';
    renderAgeCheckPin();
}

// PIN wpisywany numpadem w modalu potwierdzenia wieku.
let ageCheckDraft = '';

function renderAgeCheckPin() {
    const input = document.getElementById('ageCheckPin');
    if (!input) return;
    input.value = ageCheckDraft;
    input.setAttribute('placeholder', ageCheckDraft ? '' : '• • • •');
}

function appendAgeCheckDigit(digit) {
    if (ageCheckDraft.length >= 8) return;
    ageCheckDraft += digit;
    renderAgeCheckPin();
    playUiSound('tap');
}

function backspaceAgeCheckDigit() {
    ageCheckDraft = ageCheckDraft.slice(0, -1);
    renderAgeCheckPin();
    playUiSound('remove');
}

function clearAgeCheckPin() {
    ageCheckDraft = '';
    renderAgeCheckPin();
    playUiSound('remove');
}

async function confirmAgeCheck(barcode) {
    const pinInput = document.getElementById('ageCheckPin');
    const errorEl = document.getElementById('ageCheckError');
    try {
        const response = await fetch(`${API_URL}/age-check`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', 'X-POS-ID': POS_ID },
            body: JSON.stringify({ pin: pinInput.value, barcode, posId: POS_ID })
        });
        const result = await response.json();
        if (!response.ok || !result.success) { errorEl.textContent = result.message || 'Nie udało się potwierdzić wieku.'; clearAgeCheckPin(); return; }
        const item = cart.find(entry => entry.barcode === barcode && entry.minimumAge && !entry.ageApprovalId);
        if (item) item.ageApprovalId = result.approvalId;
        updateDisplay();
        showPaymentModal();
    } catch (error) { errorEl.textContent = 'Brak połączenia z serwerem sklepu.'; }
}

function toggleBuyerNip() {
    const input = document.getElementById('buyerNipInput');
    input.style.display = document.getElementById('buyerNipEnabled').checked ? 'block' : 'none';
    if (input.style.display === 'none') buyerNipDraft = '';
    if (input.style.display === 'block') input.focus();
}

function isValidPolishNip(value) {
    const nip = String(value || '').replace(/[\s-]/g, '');
    if (!/^\d{10}$/.test(nip)) return false;
    const weights = [6, 5, 7, 2, 3, 4, 5, 6, 7];
    const checksum = weights.reduce((sum, weight, index) => sum + weight * Number(nip[index]), 0) % 11;
    return checksum !== 10 && checksum === Number(nip[9]);
}

function closePaymentModal() { document.getElementById('paymentModal').classList.remove('show'); }

async function processPayment(method) {
    if (helpLockActive) { showAlert('Sprzedaż jest wstrzymana do zakończenia pomocy.', 'info'); return; }

    const nipInput = document.getElementById('buyerNipInput');
    const buyerNip = nipInput ? (document.getElementById('buyerNipEnabled')?.checked ? nipInput.value.trim() : '') : buyerNipDraft.trim();
    if (buyerNip && !isValidPolishNip(buyerNip)) {
        showAlert('Sprawdź numer NIP (wymagane 10 cyfr)', 'error');
        return;
    }
    
    const items = cart.map(item => {
        const promoActive = item.promotionPrice && (!item.cardOnly || (item.cardOnly && cart.hasLoyaltyCard));
        const price = promoActive ? item.promotionPrice : item.price;
        return { ...item, finalPrice: price };
    });
    let total = cart.currentQuote?.total;
    if (!Number.isFinite(total)) {
        showAlert('Odświeżono wycenę. Otwórz ponownie wybór płatności.', 'error');
        return;
    }

    // Emulator terminala (HUB-339 / HUB-374): między wyceną a zapisem transakcji (KARTA i BLIK).
    // Gdy moduł jest wyłączony lub nieobecny, płatność idzie dotychczasową ścieżką.
    if (window.terminalEmulator && typeof window.terminalEmulator.authorize === 'function' && window.terminalEmulator.isEnabled() && ['KARTA', 'BLIK'].includes(String(method).toUpperCase())) {
        let terminalResult;
        try {
            terminalResult = await window.terminalEmulator.authorize({ method, total, items, posId: POS_ID, saleId: activeSaleId });
        } catch (error) {
            showAlert('Emulator terminala zgłosił błąd. Płatność nie została zatwierdzona.', 'error');
            return;
        }
        if (terminalResult.status !== 'APPROVED') {
            if (terminalResult.status === 'CANCELLED') {
                closePaymentModal();
                showAlert('Płatność anulowana.', 'info');
            } else {
                showAlert(terminalResult.message || 'Terminal odrzucił płatność.', 'error');
            }
            return;
        }
    }

    showLoading('paymentLoading', true);
    try {
        const response = await fetch(`${API_URL}/transaction`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json', 'X-POS-ID': POS_ID},
            body: JSON.stringify({ items, total, method, buyerNip, loyaltyCardCode: cart.loyaltyCardCode, posId: POS_ID, saleId: activeSaleId, date: new Date().toISOString() })
        });
        const result = await response.json();
        if (response.status === 409 && result.priceChanged) {
            cart.currentQuote = result;
            closePaymentModal();
            updateDisplay();
            showAlert('Cena zmieniła się przed płatnością. Sprawdź zaktualizowaną sumę i otwórz płatność ponownie.', 'error');
            return;
        }
        if (!response.ok || !result.success) throw new Error(result.message || 'Nie udało się zapisać transakcji.');
        total = result.total;
        for (const soldItem of result.items || []) {
            const cartItem = cart.find(item => item.barcode === soldItem.barcode);
            if (cartItem) { cartItem.finalPrice = soldItem.unitPrice; cartItem.finalLineTotal = soldItem.lineTotal; cartItem.vatRate = soldItem.vatRate; }
        }
        
        await new Promise(r => setTimeout(r, 1000));
        closePaymentModal();
        showReceipt(total, method, buyerNip, result.vatSummary || [], result.loyaltyCardCode || '', result.savings || 0, result.transactionId || '', result.receiptCode || '', result.date || new Date().toISOString());
    } catch (e) {
        showAlert(e.message || 'Błąd płatności', 'error');
    } finally {
        showLoading('paymentLoading', false);
    }
}

function showBlikInput() {
    const modal = document.getElementById('paymentModal');
    modal.innerHTML = `
        <div class="payment-modal-content">
            <h3>Płatność BLIK</h3>
            <input type="text" id="blikInput" class="blik-input field-plain" maxlength="6" placeholder="000 000" readonly>
            <div class="numpad">
                ${[1,2,3,4,5,6,7,8,9].map(n => `<button class="numpad-btn" onclick="appendToBlik('${n}')">${n}</button>`).join('')}
                <button class="numpad-btn" onclick="clearBlik()">C</button>
                <button class="numpad-btn" onclick="appendToBlik('0')">0</button>
                <button class="numpad-btn" onclick="confirmBlik()" style="background:green;color:white">OK</button>
            </div>
            <button class="modal-btn cancel" onclick="showPaymentModal()">Powrót</button>
        </div>
    `;
}
function appendToBlik(v) { 
    const i = document.getElementById('blikInput');
    if (i.value.length < 6) i.value += v;
}
function clearBlik() { document.getElementById('blikInput').value = ''; }
function confirmBlik() {
    if (document.getElementById('blikInput').value.length === 6) processPayment('BLIK');
    else showAlert('Wpisz 6 cyfr', 'error');
}

const VAT_GROUPS = { 23: 'A', 8: 'B', 5: 'C', 0: 'D' };
function vatGroup(rate) { return VAT_GROUPS[Number(rate)] ?? 'A'; }
function paymentLabel(method) {
    const labels = { KARTA: 'Karta płatnicza', GOTÓWKA: 'Gotówka', BLIK: 'BLIK' };
    return labels[method] || method;
}
function maskCardCode(code) {
    const text = String(code);
    return text.length > 2 ? `${'*'.repeat(Math.max(2, text.length - 2))}${text.slice(-2)}` : text;
}
// Kod kreskowy Code 39 generowany w SVG — bez zewnętrznych bibliotek.
// Wzorzec na znak: 9 elementów, 1 = szeroki, 0 = wąski.
const CODE39_PATTERNS = {
    '0': '000110100', '1': '100100001', '2': '001100001', '3': '101100000',
    '4': '000110001', '5': '100110000', '6': '001110000', '7': '000100101',
    '8': '100100100', '9': '001100100', 'A': '100001001', 'B': '001001001',
    'C': '101001000', 'D': '000011001', 'E': '100011000', 'F': '001011000',
    'G': '000001101', 'H': '100001100', 'I': '001001100', 'J': '000011100',
    'K': '100000011', 'L': '001000011', 'M': '101000010', 'N': '000010011',
    'O': '100010010', 'P': '001010010', 'Q': '000000111', 'R': '100000110',
    'S': '001000110', 'T': '000010110', 'U': '110000001', 'V': '011000001',
    'W': '111000000', 'X': '010010001', 'Y': '110010000', 'Z': '011010000',
    '-': '010000101', '.': '110000100', ' ': '011000100', '$': '010101000',
    '/': '010100010', '+': '010001010', '%': '000101010', '*': '010010100'
};

function barcodeCode39(value) {
    const text = String(value || '').toUpperCase().replace(/[^0-9A-Z.\- $/+%]/g, '');
    if (!text) return '';
    const narrow = 2;
    const wide = narrow * 3;
    const gap = narrow;
    const height = 44;
    const bars = [];
    let x = 0;
    const push = pattern => {
        for (const bit of pattern) {
            const width = bit === '1' ? wide : narrow;
            bars.push({ x, width });
            x += width;
        }
    };
    push(CODE39_PATTERNS['*']);
    for (const character of text) {
        const pattern = CODE39_PATTERNS[character];
        if (!pattern) continue;
        push(pattern);
        x += gap;
    }
    push(CODE39_PATTERNS['*']);
    const rects = bars.map(bar => `<rect x="${bar.x}" y="0" width="${bar.width}" height="${height}" fill="#000"/>`).join('');
    return `<svg class="receipt-barcode-svg" viewBox="0 0 ${x} ${height}" preserveAspectRatio="none" role="img" aria-label="Kod kreskowy paragonu">${rects}</svg>`;
}

function showReceipt(total, method, buyerNip = '', vatSummary = [], loyaltyCardCode = '', savings = 0, transactionId = '', receiptCode = '', saleDate = '') {
    const sale = saleDate ? new Date(saleDate) : new Date();
    const pad = value => String(value).padStart(2, '0');
    const stamp = `${pad(sale.getDate())}.${pad(sale.getMonth() + 1)}.${sale.getFullYear()} ${pad(sale.getHours())}:${pad(sale.getMinutes())}:${pad(sale.getSeconds())}`;

    const txEl = document.getElementById('receiptTransactionId');
    const posEl = document.getElementById('receiptPosId');
    const dateEl = document.getElementById('receiptDate');
    const methodEl = document.getElementById('receiptMethod');
    const codeEl = document.getElementById('receiptCode');
    const numberEl = document.getElementById('receiptNumber');
    if (txEl) txEl.textContent = transactionId ? transactionId.slice(0, 8).toUpperCase() : '—';
    if (posEl) posEl.textContent = POS_ID || '—';
    if (dateEl) dateEl.textContent = stamp;
    if (methodEl) methodEl.textContent = paymentLabel(method);
    if (codeEl) {
        codeEl.innerHTML = receiptCode ? `${barcodeCode39(receiptCode)}<div class="receipt-barcode-text">${escapeHtml(receiptCode)}</div>` : '';
    }
    if (numberEl) numberEl.textContent = receiptCode ? `nr: ${receiptCode.slice(-6)}` : '';

    const rows = cart.map(item => {
        const promoActive = item.promotionPrice && (!item.cardOnly || (item.cardOnly && cart.hasLoyaltyCard));
        const price = Number.isFinite(item.finalPrice) ? item.finalPrice : (promoActive ? item.promotionPrice : item.price);
        const quantity = item.weight ? item.quantity.toFixed(3) : item.quantity;
        const unit = item.unit || (item.weight ? 'kg' : 'szt.');
        const lineTotal = Number.isFinite(item.finalLineTotal) ? item.finalLineTotal : Number((item.quantity * price).toFixed(2));
        const rate = Number(item.vatRate ?? 23);
        const basePrice = Number(item.price) || price;
        const discount = Math.max(0, Number(((basePrice - price) * item.quantity).toFixed(2)));
        return { name: String(item.name), quantity, unit, price, lineTotal, rate, discount };
    });

    const content = document.getElementById('receiptContent');
    content.innerHTML = rows.map(row => `
        <div class="receipt-row">
            <span class="receipt-name">${escapeHtml(row.name.substring(0, 26))}</span>
            <span class="receipt-group">${vatGroup(row.rate)}</span>
            <span class="receipt-qty">${row.quantity} ${escapeHtml(row.unit)}</span>
            <span class="receipt-times">×</span>
            <span class="receipt-price">${row.price.toFixed(2)}</span>
            <span class="receipt-amount">${row.lineTotal.toFixed(2)}</span>
        </div>
        ${row.discount > 0 ? `<div class="receipt-row receipt-discount">
            <span class="receipt-name">OPUST ${escapeHtml(row.name.substring(0, 22))}</span>
            <span class="receipt-group">${vatGroup(row.rate)}</span>
            <span class="receipt-qty"></span>
            <span class="receipt-times"></span>
            <span class="receipt-price"></span>
            <span class="receipt-amount">-${row.discount.toFixed(2)}</span>
        </div>` : ''}
    `).join('');

    const groups = [...vatSummary].sort((a, b) => Number(b.rate) - Number(a.rate));
    const totalTax = groups.reduce((sum, row) => sum + Number(row.tax || 0), 0);
    const summaryEl = document.getElementById('receiptSummary');
    if (summaryEl) {
        summaryEl.innerHTML = `
            ${groups.map(row => `<div class="receipt-sum-row"><span>Sprzedaż opodatkowana ${vatGroup(row.rate)}</span><strong>${Number(row.gross).toFixed(2)}</strong></div>`).join('')}
            ${groups.map(row => `<div class="receipt-sum-row"><span>PTU ${vatGroup(row.rate)} ${Number(row.rate)}%</span><strong>${Number(row.tax).toFixed(2)}</strong></div>`).join('')}
            ${totalTax > 0 ? `<div class="receipt-sum-row"><span>Suma PTU</span><strong>${totalTax.toFixed(2)}</strong></div>` : ''}
            <div class="receipt-sum-row receipt-sum-total"><span>Suma PLN</span><strong>${total.toFixed(2)}</strong></div>
        `;
    }

    const paymentEl = document.getElementById('receiptPayment');
    if (paymentEl) {
        paymentEl.innerHTML = `
            <div class="receipt-payment-row"><span>${escapeHtml(paymentLabel(method))}</span><strong>${total.toFixed(2)}</strong></div>
            ${loyaltyCardCode ? `<div class="receipt-payment-row"><span>Numer karty</span><strong>${escapeHtml(maskCardCode(loyaltyCardCode))}</strong></div>` : ''}
            ${savings > 0 ? `<div class="receipt-payment-row"><span>Zaoszczędzono</span><strong>${Number(savings).toFixed(2)}</strong></div>` : ''}
            ${buyerNip ? `<div class="receipt-payment-row"><span>NIP nabywcy</span><strong>${escapeHtml(buyerNip)}</strong></div>` : ''}
        `;
    }

    // Reklama na dole paragonu (HUB-348) — jednostka reklamowa w miejscu 'receipt'.
    const receiptAd = document.getElementById('receiptAd');
    if (receiptAd) {
        const ad = bannersFor('receipt')[0];
        if (!ad) {
            receiptAd.style.display = 'none';
            receiptAd.innerHTML = '';
        } else {
            receiptAd.style.display = 'block';
            const scale = Math.min(200, Math.max(50, Number(ad.scale) || 100));
            receiptAd.innerHTML = `<img src="${window.location.origin}${ad.path}" alt="${escapeHtml(ad.label || 'Reklama')}" style="width: ${scale}%; max-width: 100%; border-radius: 6px;">`;
        }
    }

    document.getElementById('receiptModal').classList.add('show');
    const saleMsgId = voiceTriggerMap['sale-completed'];
    const saleAudio = saleMsgId ? document.getElementById(saleMsgId) : null;
    if (saleAudio) {
        saleAudio.addEventListener('ended', () => {
            if (document.getElementById('receiptModal')?.classList.contains('show')) {
                playVoiceEvent('receipt-gate');
            }
        }, { once: true });
    } else {
        playVoiceEvent('receipt-gate');
    }
    playVoiceEvent('sale-completed');
}

function closeReceiptModal() {
    document.getElementById('receiptModal').classList.remove('show');
    showStartScreen();
    if (updateRequested) beginManagedUpdate();
}

// --- Events ---

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { 
        cancelWeight(); 
        cancelQuantity(); 
        closePaymentModal(); 
    }
    if (e.key === 'Enter') {
        if (document.activeElement === barcodeInput) {
            scanBarcode();
        } else if (document.getElementById('weightModal').classList.contains('show')) {
            confirmWeight();
        }
    }
    if (/[0-9]/.test(e.key) && e.target.tagName !== 'INPUT') { 
        barcodeInput.focus(); 
    }
});

function startBarcodeFocusInterval() {
    setInterval(() => {
        const anyModal = document.querySelector('.show') || 
                         document.getElementById('maintenanceScreen').style.display === 'flex';
        if (!anyModal && document.activeElement !== barcodeInput) barcodeInput.focus();
    }, 1000);
}

let logoClickCount = 0;
function handleLogoClick() {
    logoClickCount++;
    if (logoClickCount >= 5) {
        logoClickCount = 0;
        openSystemControlKeyboard();
    }
    setTimeout(() => { logoClickCount = 0; }, 3000);
}

async function verifyExitPin(pin) {
    try {
        const res = await fetch(`${API_URL}/login`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ pin })
        });
        if (res.ok) {
            window.desktopAPI.quit();
        } else {
            showAlert('Błędny PIN!', 'error');
        }
    } catch(e) { console.error(e); }
}

init();
