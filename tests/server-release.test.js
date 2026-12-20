const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-checkout-release-'));
const port = 31473;
process.env.APP_HOST = '127.0.0.1';
process.env.APP_PORT = String(port);
process.env.APP_DATA_DIR = dataDir;
process.env.STORE_ID = 'TEST-STORE';

let server;
let setServerUpdateAdapter;
const baseUrl = `http://127.0.0.1:${port}`;

before(async () => {
    ({ ready: server, setServerUpdateAdapter } = require('../server'));
    server = await server;
});

after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
});

async function request(route, { method = 'GET', body, cookie, headers = {}, redirect } = {}) {
    const response = await fetch(`${baseUrl}${route}`, {
        method,
        redirect,
        headers: {
            ...(body instanceof FormData ? {} : body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...(cookie ? { Cookie: cookie } : {}),
            ...headers
        },
        body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body)
    });
    return response;
}

async function json(route, options) {
    const response = await request(route, options);
    return { response, data: await response.json() };
}

async function login(pin) {
    const response = await request('/api/login', { method: 'POST', body: { pin } });
    const data = await response.json();
    return { response, data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}

test('release smoke: core server features and authorization', async () => {
    const home = await request('/', { redirect: 'manual' });
    assert.equal(home.status, 302);
    assert.equal(home.headers.get('location'), '/admin');
    const adminPage = await request('/admin');
    assert.equal(adminPage.status, 200);
    const adminMarkup = await adminPage.text();
    for (const selector of ['loginOverlay', 'voiceMessagesTableBody', 'posStatusesTableBody', 'dailyReportCsv', 'settingNip', 'Aktualizacja serwera sklepu', 'Aktualizuj kasy online', 'Sprawdź aktualizację tego POS']) assert.ok(adminMarkup.includes(selector), `admin UI includes ${selector}`);
    const posPage = await request('/pos');
    assert.equal(posPage.status, 200);
    const posMarkup = await posPage.text();
    for (const selector of ['updateNotice', 'updateProgressOverlay', 'prosze-zeskanowac', 'PARAGON NIEFISKALNY', 'nie jest dokumentem fiskalnym']) assert.ok(posMarkup.includes(selector), `POS UI includes ${selector}`);
    assert.equal((await request('/src/app.css')).status, 200);
    assert.equal((await request('/scripts-js.js')).status, 200);
    const posScript = await (await request('/scripts-js.js')).text();
    for (const feature of ['minimumAge', 'buyerNip', 'activeSaleId', 'reportManagedUpdate', 'item.unit || (item.weight ? \'kg\' : \'szt.\')']) assert.ok(posScript.includes(feature), `POS behavior includes ${feature}`);
    // Błąd aktualizacji musi odblokować kasę — inaczej POS zostaje w trybie
    // serwisowym po nieudanej aktualizacji i nie wznawia sprzedaży.
    assert.ok(posScript.includes('failManagedUpdate'), 'POS script includes failManagedUpdate');
    for (const flag of ['managedUpdateRunning = false', 'updateRequested = false', 'pendingUpdateCommandId = null']) {
        assert.ok(posScript.includes(flag), `failed update resets ${flag}`);
    }
    for (const feature of ['/transaction/quote', 'finalLineTotal', 'Numer karty', 'Zaoszczędzono', 'receiptCode', 'receipt-row', 'receipt-group', 'Sprzedaż opodatkowana', 'Suma PTU', 'Suma PLN', 'receipt-barcode-text']) assert.ok(posScript.includes(feature), `receipt and server quote include ${feature}`);
    for (const feature of ['receipt-thead', 'receiptSummary', 'receiptPayment', 'receiptNumber']) assert.ok(posMarkup.includes(feature), `receipt markup includes ${feature}`);

    // HUB-341: pusty koszyk musi czyścić "Twoje oszczędności" poprzedniego klienta,
    // bo updateDisplay() ma wczesny return dla pustego koszyka.
    const updateDisplaySrc = posScript.slice(posScript.indexOf('function updateDisplay()'), posScript.indexOf('// --- Scanning ---'));
    const emptyCartBranch = updateDisplaySrc.slice(updateDisplaySrc.indexOf('if (cart.length === 0)'));
    assert.ok(emptyCartBranch.includes('savingsEl.style.display = \'none\''), 'empty cart hides the savings banner of the previous customer');
    assert.ok(updateDisplaySrc.includes('const savingsEl = document.getElementById(\'savingsAmount\')'), 'savings element is resolved once, before the early return');
    assert.equal((await request('/api/system/status')).headers.get('x-frame-options'), 'DENY');

    const blockedWrite = await json('/api/products', { method: 'POST', body: { barcode: 'X', name: 'No', price: 1, category: 'x' } });
    assert.equal(blockedWrite.response.status, 401, 'writes require an authenticated admin');

    const badLogin = await login('9999');
    assert.equal(badLogin.response.status, 401);
    const admin = await login('1234');
    assert.equal(admin.response.status, 200);
    assert.equal(admin.data.employee.role, 'admin');
    assert.ok(admin.cookie);

    // HUB-345: panel admina pokazuje adresy serwera w sieci (adres, panel admina, kasa).
    const networkRes = await json('/api/system/network', { cookie: admin.cookie });
    assert.equal(networkRes.response.status, 200, 'admin can read the network addresses');
    assert.equal(networkRes.data.port, Number(process.env.APP_PORT || 3000));
    assert.ok(Array.isArray(networkRes.data.lanUrls), 'network endpoint lists LAN urls');
    for (const entry of networkRes.data.lanUrls) {
        assert.ok(entry.serverUrl.startsWith('http://'), 'server url is http');
        assert.ok(entry.adminUrl.endsWith('/admin'), 'admin url points to /admin');
        assert.ok(entry.posUrl.endsWith('/pos'), 'pos url points to /pos');
    }
    const adminMarkupNetwork = await (await request('/admin')).text();
    for (const feature of ['networkCard', 'networkAddresses', 'posSetupWindows', 'posSetupLinux']) assert.ok(adminMarkupNetwork.includes(feature), `admin panel includes ${feature}`);

    // HUB-344: dźwięki interfejsu generowane w Web Audio + przełącznik w panelu admina.
    for (const feature of ['playUiSound', 'UI_SOUNDS', 'uiSoundsAllowed']) assert.ok(posScript.includes(feature), `POS script includes ${feature}`);
    for (const kind of ['tap', 'select', 'add', 'remove', 'error', 'success']) assert.ok(posScript.includes(`${kind}:`), `ui sound ${kind} is defined`);
    assert.ok(adminMarkupNetwork.includes('settingUiSounds'), 'admin panel includes the ui sounds switch');

    // HUB-338: centralne repozytorium transakcji — API listy, filtry i szczegóły.
    const repoList = await json('/api/transactions', { cookie: admin.cookie });
    assert.equal(repoList.response.status, 200, 'manager can list transactions');
    assert.ok(Array.isArray(repoList.data.data), 'transaction repository returns a list');
    assert.ok(Array.isArray(repoList.data.posIds), 'transaction repository lists known POS ids');
    const repoTransaction = await json('/api/transaction', {
        method: 'POST', cookie: admin.cookie, headers: { 'X-POS-ID': 'POS-01' },
        body: { items: [{ barcode: '5901234123457', quantity: 1 }], method: 'GOTÓWKA', posId: 'POS-01' }
    });
    assert.equal(repoTransaction.response.status, 200, 'transaction can be created for the repository');
    const createdId = repoTransaction.data.transactionId;
    const createdCode = repoTransaction.data.receiptCode;
    assert.match(createdCode, /^[0-9A-F]{12}$/, 'transaction exposes a receipt code');
    const repoByCode = await json(`/api/transactions?code=${createdCode}`, { cookie: admin.cookie });
    assert.equal(repoByCode.data.total, 1, 'transaction is found by its receipt code');
    const repoDetail = await json(`/api/transactions/${createdId}`, { cookie: admin.cookie });
    assert.equal(repoDetail.response.status, 200, 'transaction detail is available');
    assert.equal(repoDetail.data.data.receiptCode, createdCode, 'stored transaction keeps its receipt code');
    for (const feature of ['transactionsTableBody', 'transactionsPosFilter', 'transactionsCodeFilter', 'transactionDetailModal']) assert.ok(adminMarkupNetwork.includes(feature), `admin panel includes ${feature}`);

    // HUB-333: paragon — wyrównanie kolumn, znak × i kod kreskowy na dole.
    for (const feature of ['barcodeCode39', 'CODE39_PATTERNS', 'receipt-times', 'receipt-barcode-svg']) {
        assert.ok(posScript.includes(feature), `receipt script includes ${feature}`);
    }
    assert.ok(posMarkup.includes('receipt-thead'), 'receipt table has a header row');
    const receiptCss = await (await request('/src/app.css')).text();
    assert.ok(/\.receipt-name\s*\{[^}]*text-align:\s*left/s.test(receiptCss), 'only the product name is left aligned');
    assert.ok(/\.receipt-qty\s*\{[^}]*text-align:\s*center/s.test(receiptCss), 'quantity is centred under its header');
    assert.ok(/\.receipt-demo-notice\s*\{[^}]*background:\s*transparent/s.test(receiptCss), 'the non-fiscal note has no background');
    assert.ok(/\.receipt-demo-notice\s*\{[^}]*border:\s*none/s.test(receiptCss), 'the non-fiscal note has no border');

    // Ekran kasy w układzie kas samoobsługowych: lista artykułów, kategorie, pasek sumy.
    for (const feature of ['pos-layout', 'pos-main', 'pos-summary', 'cartListCount', 'categoriesGrid', 'pos-pay-button']) {
        assert.ok(posMarkup.includes(feature), `POS markup includes ${feature}`);
    }
    for (const feature of ['renderCategories', 'categoryIcon', 'pos-item-name', 'pos-item-unit']) {
        assert.ok(posScript.includes(feature), `POS script includes ${feature}`);
    }
    const posCss = await (await request('/src/app.css')).text();
    for (const feature of ['.pos-summary', '.pos-items', '.category-btn', '.pos-pay-button']) {
        assert.ok(posCss.includes(feature), `POS styles include ${feature}`);
    }
    // HUB-344: każde kliknięcie wydaje dźwięk, ton zależy od miejsca.
    for (const feature of ['bindUiSoundHandler', 'uiSoundForElement', 'UI_SOUND_BY_SELECTOR']) assert.ok(posScript.includes(feature), `POS script includes ${feature}`);
    for (const tone of ['tap', 'select', 'add', 'remove', 'error', 'success', 'nav', 'back', 'warn']) {
        assert.ok(posScript.includes(`${tone}:`), `ui sound ${tone} is defined`);
    }
    assert.ok(posScript.includes(".numpad-btn', 'tap'"), 'numpad uses the tap tone');
    assert.ok(posScript.includes(".payment-btn', 'select'"), 'payment buttons use the select tone');

    // HUB-342: pola do wpisywania bez tła i obramowania — tylko treść.
    const appCss = await (await request('/src/app.css')).text();
    assert.ok(appCss.includes('.field-plain'), 'plain field style is defined');
    assert.ok(/\.weight-input\s*\{[^}]*background:\s*transparent/s.test(appCss), 'weight input has transparent background');
    for (const field of ['buyerNipInput', 'ageCheckPin', 'blikInput']) {
        assert.ok(posScript.includes(`${field}" type`) || posScript.includes(`id="${field}"`), `field ${field} exists`);
    }
    assert.ok(posScript.includes('field-plain'), 'POS fields use the plain style');

    // HUB-345: spójny odstęp pionowy między kartami w kolumnie panelu.
    assert.ok(adminMarkupNetwork.includes('.card + .card'), 'admin panel spaces cards consistently');

    // HUB-357: ustawienia terminala są w konfiguracji wtyczki, nie w Ustawieniach.
    assert.ok(!adminMarkupNetwork.includes('paymentTerminalScenarioField'), 'terminal scenario picker left the settings tab');
    assert.ok(adminMarkupNetwork.includes('pluginConfigControls'), 'admin panel renders plugin configuration controls');
    assert.ok(adminMarkupNetwork.includes('savePluginConfig'), 'admin panel saves plugin configuration');
    assert.ok(adminMarkupNetwork.includes('enablePlugin'), 'admin panel enables and disables plugins');
    assert.ok(adminMarkupNetwork.includes('disablePlugin'), 'admin panel disables plugins');
    assert.ok(posScript.includes('payment-terminal-simulator'), 'POS reads the terminal emulator plugin state');
    assert.ok(posScript.includes('terminalPlugin.config?.scenario'), 'POS takes the terminal scenario from the plugin configuration');
    assert.ok(posScript.includes('Terminal płatniczy (symulator)'), 'POS shows the simulator hint in the payment modal');

    // HUB-346 / HUB-372: komunikaty głosowe bez muzyki tła.
    const announcementsJs = await (await request('/announcements.js')).text();
    for (const feature of ['bindFirstGesture', 'announcementVolume', 'playNextAnnouncement']) {
        assert.ok(announcementsJs.includes(feature), `announcements module includes ${feature}`);
    }
    assert.ok(!announcementsJs.includes('MUSIC_VARIANTS'), 'background music generator was removed');
    const announcementConfig = await json('/api/announcements/config', { cookie: admin.cookie });
    assert.equal(announcementConfig.response.status, 200, 'announcement config can be read');
    assert.ok('announcementVolume' in announcementConfig.data.data, 'announcement config has a volume for messages');
    assert.ok(!('music' in announcementConfig.data.data), 'announcement config has no music toggle');
    assert.ok(adminMarkupNetwork.includes('announcementMessageVolume'), 'admin panel exposes the message volume');
    assert.ok(adminMarkupNetwork.includes('data-pick-audio'), 'admin panel can upload announcement recordings');

    // HUB-339: emulator terminala płatniczego — moduł, scenariusze i neutralność.
    assert.equal((await request('/payment-terminal.js')).status, 200, 'payment terminal emulator module is served');    const terminalModule = await (await request('/payment-terminal.js')).text();
    for (const feature of ['terminalEmulator', 'authorize', 'MAX_ATTEMPTS', 'TIMEOUT_MS']) assert.ok(terminalModule.includes(feature), `terminal module includes ${feature}`);
    for (const scenario of ['approve', 'decline', 'error', 'timeout', 'cancel']) assert.ok(terminalModule.includes(scenario), `terminal scenario ${scenario} is supported`);
    for (const feature of ['terminal-illustration', 'terminalEmulatorTitle', 'terminalEmulatorHint']) {
        assert.ok(terminalModule.includes(feature), `terminal module includes ${feature}`);
    }
    assert.ok(!/ingenico|verifone|paypass|amex|visa|mastercard/i.test(terminalModule), 'terminal emulator stays neutral — no operator brands');
    assert.ok(posScript.includes('terminalEmulator.authorize'), 'POS asks the terminal emulator before committing the transaction');

    // HUB-374: osobno uruchamialny terminal płatniczy (/terminal) z obsługą karty i BLIK.
    const terminalPageRes = await request('/terminal');
    assert.equal(terminalPageRes.status, 200, 'standalone terminal page is served');
    const terminalPage = await terminalPageRes.text();
    assert.ok(!/ingenico|verifone|paypass|amex|visa|mastercard/i.test(terminalPage), 'standalone terminal stays neutral — no operator brands');
    for (const feature of ['BLIK', 'Zbliż kartę', '/api/terminal/heartbeat', '/api/terminal/request/']) {
        assert.ok(terminalPage.includes(feature), `standalone terminal includes ${feature}`);
    }
    const hb = await json('/api/terminal/heartbeat', { method: 'POST', body: { posId: 'POS-99' } });
    assert.equal(hb.response.status, 200, 'terminal heartbeat succeeds');
    const tStatus = await json('/api/terminal/status?posId=POS-99');
    assert.equal(tStatus.data.connected, true, 'terminal status reports connected after heartbeat');
    const blikReq = await json('/api/terminal/request', { method: 'POST', body: { posId: 'POS-99', method: 'BLIK', total: 19.99 } });
    assert.equal(blikReq.response.status, 200, 'BLIK request can be queued for external terminal');
    const hbWithReq = await json('/api/terminal/heartbeat', { method: 'POST', body: { posId: 'POS-99' } });
    assert.equal(hbWithReq.data.activeRequest?.id, blikReq.data.requestId, 'terminal receives pending BLIK request on heartbeat');
    const blikDone = await json(`/api/terminal/request/${encodeURIComponent(blikReq.data.requestId)}/complete`, {
        method: 'POST', body: { status: 'APPROVED', message: 'BLIK OK' }
    });
    assert.equal(blikDone.response.status, 200, 'external terminal can complete BLIK payment');
    const blikPoll = await json(`/api/terminal/request/${encodeURIComponent(blikReq.data.requestId)}`);
    assert.equal(blikPoll.data.request.status, 'APPROVED', 'POS sees completed BLIK status');

    // Katalog wtyczek — API dla panelu admina i publiczny widok dla kasy POS.
    const pluginCatalog = await json('/api/plugins', { cookie: admin.cookie });
    assert.equal(pluginCatalog.response.status, 200, 'admin can read the plugin catalog');
    assert.ok(Array.isArray(pluginCatalog.data.data), 'plugin catalog returns a list');
    const terminalPlugin = pluginCatalog.data.data.find(item => item.id === 'payment-terminal-simulator');
    assert.ok(terminalPlugin, 'payment terminal plugin is in the catalog');
    assert.equal(terminalPlugin.bundled, true, 'terminal plugin is bundled with the app');
    assert.ok(terminalPlugin.entry, 'terminal plugin declares an entry point');
    assert.equal(terminalPlugin.screenshots?.length, 4, 'terminal plugin declares 4 screenshots');
    assert.equal((await request(terminalPlugin.screenshots[0].url)).status, 200, 'terminal plugin screenshot asset is served');
    for (const feature of ['loadPlugins', 'installPlugin', 'enablePlugin', 'disablePlugin', 'savePluginConfig']) {
        assert.ok(adminMarkupNetwork.includes(feature), `admin panel includes ${feature}`);
    }
    const publicPlugins = await json('/api/plugins/enabled');
    assert.equal(publicPlugins.response.status, 200, 'POS can read enabled plugins without an admin session');
    assert.ok(Array.isArray(publicPlugins.data.data), 'enabled plugins endpoint returns a list');
    assert.ok(posScript.includes('loadEnabledPlugins'), 'POS loads enabled plugins');
    assert.ok(posScript.includes('/plugins/enabled'), 'POS reads the public enabled plugins endpoint');

    // HUB-388/389/390: instalacja wtyczki z ZIP oraz Panel Klienta (/klient) z e-paragonami.
    assert.equal((await request('/klient')).status, 404, 'customer portal is disabled before installation');
    assert.equal((await request('/api/customer/me')).status, 404, 'customer API is disabled when plugin is not active');
    const cpPlugin = pluginCatalog.data.data.find(item => item.id === 'customer-portal');
    assert.ok(cpPlugin, 'customer-portal plugin is listed in catalog');
    assert.equal(cpPlugin.bundled, false, 'customer-portal is optional (not bundled)');
    assert.equal(cpPlugin.installed, false, 'customer-portal is not installed by default');
    assert.equal((await json('/api/plugins/customer-portal/install', { method: 'POST', cookie: admin.cookie })).response.status, 200, 'admin can install customer-portal');
    assert.equal((await json('/api/plugins/customer-portal/enable', { method: 'POST', cookie: admin.cookie })).response.status, 200, 'admin can enable customer-portal');
    assert.equal((await request('/klient')).status, 200, 'customer portal page is served once enabled');

    await json('/api/loyalty-cards', { method: 'POST', cookie: admin.cookie, body: { barcode: 'CUST-1001', label: 'Testowy klient' } });
    const regRes = await request('/api/customer/register', {
        method: 'POST',
        body: { cardCode: 'CUST-1001', pin: '4321', name: 'Janek' }
    });
    assert.equal(regRes.status, 200, 'customer can register with a valid loyalty card');
    const custCookie = regRes.headers.get('set-cookie')?.split(';')[0];
    assert.ok(custCookie, 'customer session cookie is issued');
    const custMe = await json('/api/customer/me', { cookie: custCookie });
    assert.equal(custMe.data.customer.cardCode, 'CUST-1001', 'customer session belongs to registered card');
    const custReceipts = await json('/api/customer/receipts', { cookie: custCookie });
    assert.equal(custReceipts.response.status, 200, 'customer can fetch own e-receipts');
    assert.ok(Array.isArray(custReceipts.data.data), 'e-receipts endpoint returns a list');

    // HUB-400: blokada samodzielnej rejestracji PIN-u + tryby resetu PIN-u przez admina.
    const cfgPatch = await json('/api/plugins/customer-portal/config', {
        method: 'PATCH',
        cookie: admin.cookie,
        body: { allowSelfRegistration: false }
    });
    assert.equal(cfgPatch.response.status, 200, 'admin can disable customer self-registration');
    const custCfg = await json('/api/customer/config');
    assert.equal(custCfg.data.allowSelfRegistration, false, 'customer config reflects disabled self-registration');
    await json('/api/loyalty-cards', { method: 'POST', cookie: admin.cookie, body: { barcode: 'CUST-1002', label: 'Klient bez rejestracji' } });
    const blockedReg = await request('/api/customer/register', {
        method: 'POST',
        body: { cardCode: 'CUST-1002', pin: '1234', name: 'Marek' }
    });
    assert.equal(blockedReg.status, 403, 'customer self-registration is blocked when allowSelfRegistration is false');

    const genReset = await json('/api/loyalty-cards/CUST-1001/reset-pin', {
        method: 'POST',
        cookie: admin.cookie,
        body: { mode: 'generate' }
    });
    assert.equal(genReset.response.status, 200, 'admin can generate a new random PIN');
    assert.match(String(genReset.data.pin || ''), /^\d{6}$/, 'generated PIN is 6 digits');
    const loginGen = await request('/api/customer/login', {
        method: 'POST',
        body: { cardCode: 'CUST-1001', pin: genReset.data.pin }
    });
    assert.equal(loginGen.status, 200, 'customer can log in using generated PIN');

    const manualReset = await json('/api/loyalty-cards/CUST-1001/reset-pin', {
        method: 'POST',
        cookie: admin.cookie,
        body: { mode: 'manual', pin: '887766' }
    });
    assert.equal(manualReset.response.status, 200, 'admin can set a manual PIN');
    assert.equal(manualReset.data.pin, '887766', 'manual reset echoes assigned PIN');
    const loginManual = await request('/api/customer/login', {
        method: 'POST',
        body: { cardCode: 'CUST-1001', pin: '887766' }
    });
    assert.equal(loginManual.status, 200, 'customer can log in using manually assigned PIN');

    // Rozbudowa kart klienta: punkty, notatka i blokowanie karty.
    const cardUpdate = await json('/api/loyalty-cards/CUST-1001', {
        method: 'PUT',
        cookie: admin.cookie,
        body: { label: 'VIP Janek', points: 150, active: false, notes: 'Zgubiona karta' }
    });
    assert.equal(cardUpdate.response.status, 200, 'admin can update loyalty card metadata and status');
    assert.equal(cardUpdate.data.card?.points, 150, 'loyalty card points persist');
    assert.equal(cardUpdate.data.card?.active, false, 'loyalty card can be blocked');
    const blockedScan = await json('/api/scan/CUST-1001');
    assert.equal(blockedScan.data.success, false, 'blocked loyalty card cannot be scanned on POS');
    assert.equal(blockedScan.data.blocked, true, 'scan reports card as blocked');
    const blockedLogin = await request('/api/customer/login', {
        method: 'POST',
        body: { cardCode: 'CUST-1001', pin: '887766' }
    });
    assert.equal(blockedLogin.status, 403, 'blocked loyalty card cannot log into customer portal');

    await json('/api/loyalty-cards/CUST-1002', { method: 'DELETE', cookie: admin.cookie });
    await json('/api/plugins/customer-portal', { method: 'DELETE', cookie: admin.cookie });
    await json('/api/loyalty-cards/CUST-1001', { method: 'DELETE', cookie: admin.cookie });
    assert.equal((await request('/klient')).status, 404, 'customer portal returns 404 after uninstall');

    // HUB-401: system motywów (POS, Admin, Terminal).
    assert.equal((await request('/src/themes.css')).status, 200, 'themes.css is served');
    assert.equal((await request('/src/themes.js')).status, 200, 'themes.js is served');
    const prevSettings = (await json('/api/settings')).data;
    const themedSave = await json('/api/settings', {
        method: 'POST',
        cookie: admin.cookie,
        body: {
            ...prevSettings,
            themes: { pos: 'dark', admin: 'emerald', terminal: 'contrast', custom: { primary: '#0ea5e9' } },
            terminalModel: 'kiosk-pro'
        }
    });
    assert.equal(themedSave.response.status, 200, 'admin can save theme configuration');
    const afterSettings = (await json('/api/settings')).data;
    assert.equal(afterSettings.themes?.pos, 'dark', 'saved POS theme persists');
    assert.equal(afterSettings.themes?.admin, 'emerald', 'saved admin theme persists');
    assert.equal(afterSettings.themes?.terminal, 'contrast', 'saved terminal theme persists');
    assert.equal(afterSettings.themes?.custom?.primary, '#0ea5e9', 'saved custom primary color persists');
    assert.equal(afterSettings.terminalModel, 'kiosk-pro', 'saved terminal model persists');
    await json('/api/settings', { method: 'POST', cookie: admin.cookie, body: prevSettings });

    // Instalacja wtyczki z paczki ZIP (z odrzuceniem ścieżek Zip Slip).
    const AdmZip = require('adm-zip');
    const badZip = new AdmZip();
    badZip.addFile('manifest.json', Buffer.from(JSON.stringify({ id: 'bad-zip', name: 'Bad', version: '1.0.0', minAppVersion: '1.0.0', permissions: [] })));
    badZip.addFile('escape.txt', Buffer.from('nope'));
    badZip.getEntries()[1].entryName = '../escape.txt';
    const badForm = new FormData();
    badForm.append('package', new Blob([badZip.toBuffer()], { type: 'application/zip' }), 'bad.zip');
    const badZipRes = await request('/api/plugins/install-zip', { method: 'POST', headers: { Cookie: admin.cookie }, body: badForm });
    assert.equal(badZipRes.status, 400, 'Zip Slip path traversal in plugin archive is rejected');

    const goodZip = new AdmZip();
    goodZip.addFile('manifest.json', Buffer.from(JSON.stringify({ id: 'hello-zip', name: 'Hello ZIP', version: '1.0.0', minAppVersion: '1.0.0', permissions: ['settings:read'] })));
    goodZip.addFile('index.js', Buffer.from('console.log("hello plugin");'));
    const goodForm = new FormData();
    goodForm.append('package', new Blob([goodZip.toBuffer()], { type: 'application/zip' }), 'hello-zip.zip');
    const goodZipRes = await request('/api/plugins/install-zip', { method: 'POST', headers: { Cookie: admin.cookie }, body: goodForm });
    assert.equal(goodZipRes.status, 200, 'valid plugin ZIP package installs cleanly');
    await json('/api/plugins/hello-zip', { method: 'DELETE', cookie: admin.cookie });

    // HUB-360: wpisywanie EAN-13 przez modal z numpadem (zamiast bannera skanera).
    for (const feature of ['barcodeModal', 'barcodeDisplay', 'barcodeNumpad', 'appendBarcodeDigit', 'submitBarcodeEntry']) {
        assert.ok(posMarkup.includes(feature), `POS markup includes ${feature}`);
    }
    assert.ok(!posMarkup.includes('Zeskanuj kod kreskowy lub wybierz produkt'), 'the scanner banner is gone from the POS screen');
    assert.ok(posMarkup.includes('pos-code-button'), 'POS shows the EAN entry button');
    for (const feature of ['openBarcodeEntry', 'closeBarcodeEntry', 'renderBarcodeDraft']) {
        assert.ok(posScript.includes(feature), `POS script includes ${feature}`);
    }

    // HUB-361: autoryzacja pracownika daje sesję i widoczny pasek.
    for (const feature of ['staffApproval', 'grantStaffApproval', 'renderStaffMenu', 'releaseStaffApproval']) {
        assert.ok(posScript.includes(feature), `POS script includes ${feature}`);
    }
    assert.ok(posMarkup.includes('staffMenu'), 'POS markup includes the staff authorization bar');

    // HUB-348: jednostki reklamowe z miejscem wyświetlania i skalą.
    const bannerRes = await json('/api/banners');
    assert.equal(bannerRes.response.status, 200, 'banners can be listed');
    assert.ok(Array.isArray(bannerRes.data), 'banners endpoint returns a list');
    for (const feature of ['bannersFor', 'renderStartAd', 'receiptAd']) {
        assert.ok(posScript.includes(feature), `POS script includes ${feature}`);
    }
    for (const feature of ['bannerPlacement', 'bannerLabel', 'bannerScale', 'saveBanner']) {
        assert.ok(adminMarkupNetwork.includes(feature), `admin panel includes ${feature}`);
    }

    // HUB-372: muzyka tła usunięta z modułu nagłośnienia.
    assert.ok(!adminMarkupNetwork.includes('announcementMusicMode'), 'admin panel no longer shows music source controls');

    // HUB-356/359: nowy interfejs i stopka z autorem.
    for (const feature of ['admin-header', 'admin-footer']) {
        assert.ok(adminMarkupNetwork.includes(feature), `admin panel includes ${feature}`);
    }
    assert.ok(adminMarkupNetwork.includes('lukaszskowronski.pl'), 'admin panel links to the author portfolio');

    // HUB-364: menu boczne z grupowaniem zamiast rzędu zakładek.
    for (const feature of ['admin-sidebar', 'admin-nav-link', 'admin-nav-group', 'admin-shell']) {
        assert.ok(adminMarkupNetwork.includes(feature), `admin panel includes ${feature}`);
    }
    for (const group of ['Sklep', 'Sprzedaż i personel', 'Komunikacja', 'Konfiguracja', 'Administracja']) {
        assert.ok(adminMarkupNetwork.includes(group), `admin menu groups ${group}`);
    }
    // Bootstrap 5.3 wymaga kontenera .nav / [role="tablist"] — bez tego Tab._parent
    // jest null i przełączanie zakładek rzuca wyjątek.
    assert.ok(/<nav class="admin-sidebar nav"[^>]*role="tablist"/.test(adminMarkupNetwork), 'sidebar is a Bootstrap .nav container with role=tablist');
    assert.ok(!adminMarkupNetwork.includes('class="admin-tabs"'), 'the old tab strip is gone');
    // Dokładnie jeden .tab-content — zduplikowany kontener dwa razy ramkował treść.
    assert.equal((adminMarkupNetwork.match(/class="tab-content"/g) || []).length, 1, 'admin panel has exactly one tab-content container');
    // Panel startowy musi być aktywny, inaczej treść jest niewidoczna.
    assert.ok(/class="tab-pane fade show active"[^>]*id="products"/.test(adminMarkupNetwork), 'products panel starts active');
    assert.equal((adminMarkupNetwork.match(/role="tabpanel"/g) || []).length, 15, 'every admin panel is a tabpanel');
    assert.equal((adminMarkupNetwork.match(/role="tab"/g) || []).length, 15, 'every sidebar entry is a tab');
    // Klawiatura ekranowa musi być nad modalami, alertami i overlayem aktualizacji.
    const posAppCss = await (await request('/src/app.css')).text();
    const oskBlock = posAppCss.slice(appCss.indexOf('.osk-modal {'), appCss.indexOf('.osk-header'));
    const oskZIndex = Number((oskBlock.match(/z-index:\s*(\d+)/) || [])[1]);
    assert.ok(oskZIndex > 12000, `on-screen keyboard is above modals and overlays (z-index ${oskZIndex})`);
    // Alerty w motywie symulatora — muszą mieć wariant info.
    for (const variant of ['.alert.success', '.alert.error', '.alert.info', '.alert.warn']) {
        assert.ok(posAppCss.includes(variant), `alert style ${variant} is defined`);
    }

    // HUB-365: blokada aktualizacji po nieudanej aktualizacji kas.
    assert.ok(posScript.includes('failManagedUpdate'), 'POS script includes failManagedUpdate');
    for (const flag of ['managedUpdateRunning = false', 'updateRequested = false', 'pendingUpdateCommandId = null']) {
        assert.ok(posScript.includes(flag), `failed update resets ${flag}`);
    }
    assert.ok(adminMarkupNetwork.includes('cancelPosUpdate'), 'admin panel can cancel a running rollout');
    const cancelRollout = await json('/api/pos/update/cancel', { method: 'POST', cookie: admin.cookie });
    assert.ok([200, 409].includes(cancelRollout.response.status), 'rollout cancel endpoint responds');

    // HUB-366: diagnostyka dostępu do panelu z innego urządzenia.
    assert.ok(adminMarkupNetwork.includes('renderNetworkFirewall'), 'admin panel renders firewall diagnostics');
    assert.ok(adminMarkupNetwork.includes('networkFirewall'), 'admin panel has the firewall diagnostics container');
    const networkRes2 = await json('/api/system/network', { cookie: admin.cookie });
    assert.equal(networkRes2.response.status, 200);
    assert.ok('bindHost' in networkRes2.data, 'network endpoint reports the bind host');
    assert.ok('wildcard' in networkRes2.data, 'network endpoint reports whether the server listens on all interfaces');

    // HUB-360: kod EAN — limit i licznik cyfr.
    assert.ok(posScript.includes('BARCODE_MAX_DIGITS = 14'), 'POS accepts EAN-14 length codes');
    assert.ok(posMarkup.includes('barcodeCounter'), 'EAN modal shows the digit counter');

    // HUB-343: klawiatura ekranowa — moduł udostępnia API dla POS.
    assert.equal((await request('/on-screen-keyboard.js')).status, 200, 'on-screen keyboard module is served');
    const keyboardModule = await (await request('/on-screen-keyboard.js')).text();
    for (const feature of ['onScreenKeyboard', 'oskNumpad', 'oskOk', 'oskCancel']) assert.ok(keyboardModule.includes(feature), `keyboard module includes ${feature}`);
    // Klik otwierający klawiaturę dociera też do handlera 'klik poza zamyka'
    // (faza bubble) — bez zabezpieczenia klawiatura otwierała się i natychmiast
    // zamykała, przez co wyglądała jak niedziałająca (HUB-364).
    assert.ok(keyboardModule.includes('ignoreOutsideClose'), 'keyboard ignores the click that opened it');
    // Dla pól cyfrowych (PIN, EAN) klawiatura pokazuje tylko cyfry — pełna
    // klawiatura literowa wychodziła poza ekran kasy.
    assert.ok(keyboardModule.includes('digitsOnly'), 'keyboard adapts to numeric fields');
    for (const feature of ['openBuyerNipKeyboard', 'openSystemControlKeyboard']) assert.ok(posScript.includes(feature), `POS script includes ${feature}`);
    assert.ok(!posScript.includes('prompt('), 'POS no longer relies on the browser prompt() for PIN entry');

    // HUB-364: gwiazdki PIN-u — pole klawiatury jest maskowane, a wartość
    // trafia do elementu docelowego (ukrytego inputa).
    assert.ok(keyboardModule.includes('renderValue'), 'keyboard renders the masked value');
    assert.ok(keyboardModule.includes('targetInput'), 'keyboard writes the value to the target field');
    assert.ok(keyboardModule.includes("type = 'password'"), 'keyboard masks the entered code');
    assert.ok(posAppCss.includes('-webkit-text-security'), 'keyboard input masks the value with dots');
    assert.ok(posAppCss.includes('.osk-input'), 'keyboard input has its own style');

    // HUB-361: blokada kasy podczas operacji pracownika.
    assert.ok(posScript.includes('setPosLocked'), 'POS script includes setPosLocked');
    assert.ok(posScript.includes('posLockOverlay'), 'POS script references the lock overlay');
    assert.ok(posMarkup.includes('posLockOverlay'), 'POS markup includes the lock overlay');

    // HUB-364: potwierdzenie wieku ma własny numpad (bez nakładania modalów).
    assert.ok(posScript.includes('numpadMarkup'), 'POS script includes a shared numpad builder');
    assert.ok(posScript.includes('appendAgeCheckDigit'), 'age verification has its own numpad');
    assert.ok(!posScript.includes('openAgeCheckKeyboard'), 'age verification no longer opens a second overlay');
    assert.ok(posScript.includes('alertHideTimer'), 'POS keeps a single alert timer');

    // HUB-336: pełny CRUD produktów, promocji i kart.
    const productRes = await json('/api/products', { cookie: admin.cookie });
    assert.equal(productRes.response.status, 200, 'products can be listed');
    const sampleProduct = productRes.data.find(item => item.barcode === '5901234123457') || productRes.data[0];
    assert.ok(sampleProduct, 'there is a product to edit');
    const updatedProduct = await json(`/api/products/${encodeURIComponent(sampleProduct.barcode)}`, {
        method: 'PUT', cookie: admin.cookie, body: { name: 'Produkt po edycji', price: 1.23, vatRate: 8, category: 'testy', unit: 'szt.' }
    });
    assert.equal(updatedProduct.response.status, 200, 'product can be edited');
    assert.equal(updatedProduct.data.product.name, 'Produkt po edycji', 'edited product keeps the new name');
    assert.equal(updatedProduct.data.product.vatRate, 8, 'edited product keeps the new VAT rate');
    const promoSave = await json('/api/promotions', {
        method: 'POST', cookie: admin.cookie, body: { barcode: sampleProduct.barcode, newPrice: 0.99, cardOnly: true }
    });
    assert.equal(promoSave.response.status, 200, 'promotion can be created');
    const updatedPromo = await json(`/api/promotions/${encodeURIComponent(sampleProduct.barcode)}`, {
        method: 'PUT', cookie: admin.cookie, body: { newPrice: 0.88, cardOnly: false }
    });
    assert.equal(updatedPromo.response.status, 200, 'promotion can be edited');
    assert.equal(updatedPromo.data.promotion.newPrice, 0.88, 'edited promotion keeps the new price');
    const cardSave = await json('/api/loyalty-cards', {
        method: 'POST', cookie: admin.cookie, body: { barcode: 'TEST-CARD-CRUD', label: 'Opis karty' }
    });
    assert.equal(cardSave.response.status, 200, 'loyalty card can be created');
    const updatedCard = await json('/api/loyalty-cards/TEST-CARD-CRUD', {
        method: 'PUT', cookie: admin.cookie, body: { label: 'Nowy opis' }
    });
    assert.equal(updatedCard.response.status, 200, 'loyalty card can be edited');
    assert.equal(updatedCard.data.card.label, 'Nowy opis', 'edited card keeps the new label');
    const cardScan = await json('/api/scan/TEST-CARD-CRUD', { cookie: admin.cookie });
    assert.equal(cardScan.data.isLoyaltyCard, true, 'edited card is still recognised when scanned');
    await json('/api/loyalty-cards/TEST-CARD-CRUD', { method: 'DELETE', cookie: admin.cookie });
    for (const feature of ['editProduct', 'editPromo', 'editLoyaltyCard']) assert.ok(adminMarkupNetwork.includes(feature), `admin panel includes ${feature}`);

    // HUB-346 / HUB-372: moduł nagłośnień — tylko komunikaty głosowe.
    assert.equal((await request('/announcements.js')).status, 200, 'announcements module is served');
    const announcementsModule = await (await request('/announcements.js')).text();
    for (const feature of ['announcements', 'playNextAnnouncement', 'startAnnouncements']) assert.ok(announcementsModule.includes(feature), `announcements module includes ${feature}`);
    const configRes = await json('/api/announcements/config', { cookie: admin.cookie });
    assert.equal(configRes.response.status, 200, 'announcement config can be read');
    assert.equal(configRes.data.data.enabled, false, 'announcements are disabled by default');
    const savedConfig = await json('/api/announcements/config', {
        method: 'POST', cookie: admin.cookie,
        body: { enabled: true, announcementsEnabled: true, announcementVolume: 0.75, announcementIntervalMinutes: 15 }
    });
    assert.equal(savedConfig.response.status, 200, 'announcement config can be saved');
    assert.equal(savedConfig.data.data.announcementVolume, 0.75, 'saved config keeps the announcement volume');
    assert.equal(savedConfig.data.data.announcementIntervalMinutes, 15, 'saved config keeps the interval');
    const invalidConfig = await json('/api/announcements/config', {
        method: 'POST', cookie: admin.cookie, body: { announcementVolume: 5, announcementIntervalMinutes: 9999 }
    });
    assert.equal(invalidConfig.data.data.announcementVolume, 1, 'announcement volume is clamped');
    assert.ok(invalidConfig.data.data.announcementIntervalMinutes <= 240, 'interval is clamped');
    const announcementSave = await json('/api/announcements', {
        method: 'POST', cookie: admin.cookie, body: { label: 'Kierownik na linię kas', text: 'Proszę zgłosić się do kierownika' }
    });
    assert.equal(announcementSave.response.status, 200, 'announcement can be created');
    const announcementId = announcementSave.data.data.id;
    const announcementList = await json('/api/announcements', { cookie: admin.cookie });
    assert.ok(announcementList.data.data.some(item => item.id === announcementId), 'announcement appears in the list');
    await json(`/api/announcements/${encodeURIComponent(announcementId)}`, { method: 'DELETE', cookie: admin.cookie });
    for (const feature of ['announcementEnabled', 'announcementMessagesEnabled', 'announcementInterval', 'announcementsList']) assert.ok(adminMarkupNetwork.includes(feature), `admin panel includes ${feature}`);

    // przywrócenie danych testowych, aby nie wpływały na dalszą część testu
    await json(`/api/products/${encodeURIComponent(sampleProduct.barcode)}`, {
        method: 'PUT', cookie: admin.cookie,
        body: {
            name: sampleProduct.name, price: sampleProduct.price, vatRate: sampleProduct.vatRate,
            category: sampleProduct.category, unit: sampleProduct.unit || 'szt.', minimumAge: sampleProduct.minimumAge || ''
        }
    });
    const existingPromo = (await json('/api/promotions', { cookie: admin.cookie })).data.find(item => item.barcode === sampleProduct.barcode);
    if (existingPromo) {
        await json(`/api/promotions/${encodeURIComponent(sampleProduct.barcode)}`, {
            method: 'PUT', cookie: admin.cookie, body: { newPrice: existingPromo.newPrice, cardOnly: Boolean(existingPromo.cardOnly) }
        });
    } else {
        await json(`/api/promotions/${encodeURIComponent(sampleProduct.barcode)}`, { method: 'DELETE', cookie: admin.cookie });
    }
    assert.equal((await json('/api/auth/me', { cookie: admin.cookie })).data.authenticated, true);

    const changed = await json('/api/auth/change-pin', {
        method: 'POST', cookie: admin.cookie, body: { currentPin: '1234', newPin: '654321' }
    });
    assert.equal(changed.response.status, 200);
    const currentAdmin = changed.response.headers.get('set-cookie')?.split(';')[0];
    assert.ok(currentAdmin);
    assert.equal((await request('/api/system/server-update/status')).status, 401, 'server update status requires an admin session');
    const serverUpdateStatus = await json('/api/system/server-update/status', { cookie: currentAdmin });
    assert.equal(serverUpdateStatus.response.status, 200);
    assert.equal(serverUpdateStatus.data.currentVersion, require('../package.json').version);
    const publicServerUpdateStatus = await json('/api/system/server-update/public-status');
    assert.equal(publicServerUpdateStatus.response.status, 200, 'read-only update progress remains available after a service restart clears sessions');
    assert.equal(publicServerUpdateStatus.data.currentVersion, require('../package.json').version);
    assert.equal(publicServerUpdateStatus.data.state, 'idle');
    const serverUpdateStart = await json('/api/system/server-update/start', { method: 'POST', cookie: currentAdmin, body: {} });
    assert.equal(serverUpdateStart.response.status, 503, 'a server module loaded by the test runner cannot restart itself');
    assert.equal((await login('1234')).response.status, 401);
    assert.equal((await login('654321')).response.status, 200);

    const initialProducts = (await json('/api/products')).data;
    assert.ok(initialProducts.some(product => product.minimumAge === 18));
    const productSave = await json('/api/products', {
        method: 'POST', cookie: currentAdmin,
        body: { barcode: 'TEST-ITEM', name: 'Produkt testowy', price: 4.25, category: 'test', unit: 'szt.', minimumAge: null, vatRate: 0 }
    });
    assert.equal(productSave.response.status, 200);
    assert.equal((await json('/api/scan/TEST-ITEM')).data.product.name, 'Produkt testowy');
    assert.equal((await json('/api/products', { method: 'POST', cookie: currentAdmin, body: { barcode: 'BAD!', name: '', price: -1, category: 'x' } })).response.status, 400);

    const promotion = await json('/api/promotions', {
        method: 'POST', cookie: currentAdmin,
        body: { barcode: 'TEST-ITEM', newPrice: 3.5, cardOnly: false }
    });
    assert.equal(promotion.response.status, 200);
    assert.equal((await json('/api/scan/TEST-ITEM')).data.product.promotionPrice, 3.5);
    const categoryProducts = await json('/api/products');
    assert.equal(categoryProducts.data.find(product => product.barcode === 'TEST-ITEM').promotionPrice, 3.5, 'category product selection receives the same promotion price as barcode scanning');
    assert.equal((await json('/api/loyalty-cards', { method: 'POST', cookie: currentAdmin, body: { barcode: 'CARD-TEST' } })).response.status, 200);
    assert.equal((await json('/api/scan/CARD-TEST')).data.isLoyaltyCard, true);

    const settings = await json('/api/settings', { method: 'POST', cookie: currentAdmin, body: { storeName: 'Test Store', currency: 'zł' } });
    assert.equal(settings.response.status, 200);
    assert.equal((await json('/api/settings')).data.storeName, 'Test Store');

    const employee = await json('/api/employees', {
        method: 'POST', cookie: currentAdmin,
        body: { id: 'TEST-CASHIER', name: 'Kasjer testowy', pin: '4321', role: 'cashier' }
    });
    assert.equal(employee.response.status, 200);
    const employeeList = await json('/api/employees', { cookie: currentAdmin });
    assert.equal(employeeList.response.status, 200);
    assert.ok(employeeList.data.every(item => !('pin' in item) && !('pinHash' in item)));
    assert.equal((await json('/api/employees/TEST-CASHIER', { method: 'PUT', cookie: currentAdmin, body: { name: 'Kasjer po edycji', role: 'cashier' } })).response.status, 200, 'employees can be edited without resetting their PIN');
    assert.equal((await json('/api/employees', { cookie: currentAdmin })).data.find(item => item.id === 'TEST-CASHIER').name, 'Kasjer po edycji');
    assert.equal((await json('/api/employees/TEST-CASHIER', { method: 'PUT', cookie: currentAdmin, body: { name: 'Kasjer po edycji', role: 'cashier', active: false } })).response.status, 200, 'employees can be deactivated');
    assert.equal((await json('/api/employees', { cookie: currentAdmin })).data.find(item => item.id === 'TEST-CASHIER').active, false);
    assert.equal((await json('/api/employees/TEST-CASHIER', { method: 'PUT', cookie: currentAdmin, body: { name: 'Kasjer po edycji', role: 'cashier', active: true } })).response.status, 200, 'employees can be reactivated');

    const voiceList = await json('/api/voice-messages');
    assert.equal(voiceList.response.status, 200);
    assert.ok(voiceList.data.length > 0);
    const audio = new FormData();
    audio.append('audio', new Blob(['fake audio payload'], { type: 'audio/mpeg' }), 'voice-test.mp3');
    assert.equal((await request('/api/voice-messages/prosze-zeskanowac', { method: 'POST', cookie: currentAdmin, body: audio })).status, 200);
    assert.equal((await request('/api/voice-messages/prosze-zeskanowac/audio')).status, 200);
    assert.equal((await request('/api/voice-messages/prosze-zeskanowac', { method: 'DELETE', cookie: currentAdmin })).status, 200);
    const invalidVoice = new FormData();
    invalidVoice.append('audio', new Blob(['not audio'], { type: 'text/plain' }), 'voice.txt');
    assert.equal((await request('/api/voice-messages/prosze-zeskanowac', { method: 'POST', cookie: currentAdmin, body: invalidVoice })).status, 400);

    const image = new FormData();
    image.append('image', new Blob(['fake image payload'], { type: 'image/png' }), 'test.png');
    const imageUpload = await json('/api/upload-product-image', { method: 'POST', cookie: currentAdmin, body: image });
    assert.equal(imageUpload.response.status, 200);
    assert.equal((await request(imageUpload.data.imagePath)).status, 200);

    const banner = new FormData();
    banner.append('banner', new Blob(['fake image payload'], { type: 'image/png' }), 'banner.png');
    const bannerUpload = await json('/api/upload-banner', { method: 'POST', cookie: currentAdmin, body: banner });
    assert.equal(bannerUpload.response.status, 200);
    assert.equal((await request('/api/banners')).status, 200);
    const invalidBanner = new FormData();
    invalidBanner.append('banner', new Blob(['not an image'], { type: 'text/plain' }), 'banner.txt');
    assert.equal((await request('/api/upload-banner', { method: 'POST', cookie: currentAdmin, body: invalidBanner })).status, 400);
    assert.equal((await request(`/api/banners/${bannerUpload.data.banner.id}`, { method: 'DELETE', cookie: currentAdmin })).status, 200);

    const logo = new FormData();
    logo.append('logo', new Blob(['fake image payload'], { type: 'image/svg+xml' }), 'logo.svg');
    const logoUpload = await json('/api/upload-logo', { method: 'POST', cookie: currentAdmin, body: logo });
    assert.equal(logoUpload.response.status, 200);
    assert.equal((await request(logoUpload.data.logoPath)).status, 200);

    const cashierLogin = await login('4321');
    assert.equal(cashierLogin.data.employee.role, 'cashier');
    assert.equal((await request('/api/employees', { cookie: cashierLogin.cookie })).status, 403);
    const ageCheck = await json('/api/age-check', {
        method: 'POST', cookie: cashierLogin.cookie, headers: { 'X-POS-ID': 'POS-01' },
        body: { pin: '4321', barcode: '9788383800714', posId: 'POS-01' }
    });
    assert.equal(ageCheck.response.status, 200);
    const crossPosAttempt = await json('/api/transaction', {
        method: 'POST', headers: { 'X-POS-ID': 'POS-02' },
        body: { items: [{ barcode: '9788383800714', quantity: 1, ageApprovalId: ageCheck.data.approvalId }], method: 'KARTA', buyerNip: '5260250274' }
    });
    assert.equal(crossPosAttempt.response.status, 403, 'age approvals are tied to the originating POS');

    const quote = await json('/api/transaction/quote', { method: 'POST', body: {
        items: [{ barcode: '9788383800714', quantity: 1, ageApprovalId: ageCheck.data.approvalId }, { barcode: 'TEST-ITEM', quantity: 2 }], loyaltyCardCode: 'CARD-TEST'
    } });
    assert.equal(quote.response.status, 200);
    assert.equal(quote.data.total, 46.99);
    assert.equal(quote.data.savings, 16.5);
    const changedPrice = await request('/api/transaction', {
        method: 'POST', headers: { 'X-POS-ID': 'POS-01' },
        body: { items: [{ barcode: 'TEST-ITEM', quantity: 2 }], total: 18.9, method: 'KARTA', loyaltyCardCode: 'CARD-TEST', posId: 'POS-01' }
    });
    assert.equal(changedPrice.status, 409, 'server refuses to charge a stale cart total');
    const transaction = await json('/api/transaction', {
        method: 'POST', headers: { 'X-POS-ID': 'POS-01' },
        body: {
            items: [
                { barcode: '9788383800714', quantity: 1, ageApprovalId: ageCheck.data.approvalId },
                { barcode: 'TEST-ITEM', quantity: 2 }
            ],
            total: quote.data.total, method: 'KARTA', buyerNip: '5260250274', loyaltyCardCode: 'CARD-TEST', posId: 'POS-01'
        }
    });
    assert.equal(transaction.response.status, 200);
    assert.equal(transaction.data.total, 46.99, 'transaction uses the same server quote confirmed before payment');
    assert.equal(transaction.data.savings, 16.5);
    assert.equal(transaction.data.loyaltyCardCode, 'CARD-TEST');
    assert.equal(transaction.data.items.find(item => item.barcode === 'TEST-ITEM').lineTotal, 7);
    assert.equal(transaction.data.vatSummary.find(row => row.rate === 0).gross, 7);
    assert.match(transaction.data.transactionId, /^[0-9a-f-]{36}$/);
    assert.match(transaction.data.receiptCode, /^[0-9A-F]{12}$/);
    assert.equal((await json('/api/transaction', { method: 'POST', body: { items: [{ barcode: 'TEST-ITEM', quantity: 1 }], method: 'GOTÓWKA', buyerNip: '1234567890' } })).response.status, 400);
    assert.equal((await json('/api/transaction', { method: 'POST', body: { items: [{ barcode: '9788383800714', quantity: 1 }], method: 'GOTÓWKA' } })).response.status, 403);

    const manager = await json('/api/employees', {
        method: 'POST', cookie: currentAdmin,
        body: { id: 'TEST-MANAGER', name: 'Kierownik testowy', pin: '765432', role: 'manager' }
    });
    assert.equal(manager.response.status, 200);
    const managerLogin = await login('765432');
    assert.equal(managerLogin.data.employee.role, 'manager');
    assert.equal((await request('/api/reports/daily', { cookie: managerLogin.cookie })).status, 200);
    assert.equal((await request('/api/products', { method: 'POST', cookie: managerLogin.cookie, body: { barcode: 'X' } })).status, 403);
    const daily = await json('/api/reports/daily');
    assert.equal(daily.response.status, 401);
    const report = await json('/api/reports/daily', { cookie: managerLogin.cookie });
    assert.equal(report.data.storeId, 'TEST-STORE');
    assert.ok(report.data.transactionCount >= 1);
    assert.ok(report.data.total >= 46.99);
    assert.ok(report.data.byPos['POS-01']);
    assert.equal('buyerNip' in report.data, false, 'daily reports do not disclose the buyer NIP');
    const csv = await request('/api/reports/daily?format=csv', { cookie: managerLogin.cookie });
    assert.equal(csv.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.match(await csv.text(), /POS-01/);

    const backup = await request('/api/system/backup', { cookie: currentAdmin });
    assert.equal(backup.status, 200);
    assert.equal(backup.headers.get('content-type'), 'application/zip');
    assert.equal((await backup.arrayBuffer()).byteLength > 20, true);

    assert.equal((await json('/api/system/maintenance', { method: 'POST', cookie: currentAdmin, body: { active: true } })).data.maintenance, true);
    assert.equal((await json('/api/system/status')).data.maintenance, true);
    assert.equal((await json('/api/system/maintenance', { method: 'POST', cookie: currentAdmin, body: { active: false } })).data.maintenance, false);

    // HUB-394: zarządzanie kategoriami produktów (CRUD + zmiana nazwy + przenoszenie produktów).
    assert.equal((await json('/api/categories', { method: 'POST', cookie: currentAdmin, body: { name: 'Napoje', icon: '🥤', sortOrder: 5 } })).response.status, 200, 'category can be created');
    assert.equal((await json('/api/products', { method: 'POST', cookie: currentAdmin, body: { barcode: 'CAT-TEST', name: 'Sok', price: 4.5, category: 'Napoje' } })).response.status, 200);
    assert.equal((await json('/api/categories/Napoje', { method: 'PUT', cookie: currentAdmin, body: { name: 'Napoje zimne', icon: '🧊', sortOrder: 3 } })).response.status, 200, 'category can be renamed');
    const prodsAfterRename = await (await request('/api/products')).json();
    assert.equal(prodsAfterRename.find(p => p.barcode === 'CAT-TEST')?.category, 'Napoje zimne', 'renaming category updates matching products');
    assert.equal((await json('/api/categories/Napoje%20zimne', { method: 'DELETE', cookie: currentAdmin })).response.status, 200, 'category can be deleted');
    const prodsAfterCatDel = await (await request('/api/products')).json();
    assert.equal(prodsAfterCatDel.find(p => p.barcode === 'CAT-TEST')?.category, 'Inne', 'deleting category moves products to Inne');
    assert.equal((await request('/api/products/CAT-TEST', { method: 'DELETE', cookie: currentAdmin })).status, 200);

    await request('/api/logout', { method: 'POST', cookie: cashierLogin.cookie });
    assert.equal((await request('/api/auth/me', { cookie: cashierLogin.cookie })).status, 401);
    assert.equal((await request('/api/products/TEST-ITEM', { method: 'DELETE', cookie: currentAdmin })).status, 200);
    assert.equal((await request('/api/promotions/TEST-ITEM', { method: 'DELETE', cookie: currentAdmin })).status, 200);
    assert.equal((await request('/api/loyalty-cards/CARD-TEST', { method: 'DELETE', cookie: currentAdmin })).status, 200);
    assert.equal((await request('/api/employees/TEST-CASHIER', { method: 'DELETE', cookie: currentAdmin })).status, 200);
    assert.equal((await request('/api/employees/EMP001', { method: 'DELETE', cookie: currentAdmin })).status, 409, 'the last admin cannot be deactivated');

    const posHeaders = posId => ({ 'X-POS-ID': posId });
    assert.equal((await request('/api/pos/update/start', { method: 'POST', cookie: currentAdmin, body: {} })).status, 409, 'rollout requires an online POS');
    const activeSaleId = randomUUID();
    assert.equal((await request('/api/pos/heartbeat', { method: 'POST', headers: posHeaders('POS-01'), body: { state: 'sale-active', version: '1.0.0', saleId: activeSaleId } })).status, 200);
    assert.equal((await request('/api/pos/heartbeat', { method: 'POST', headers: posHeaders('POS-02'), body: { state: 'ready', version: '1.0.0' } })).status, 200);
    const startUpdate = await json('/api/pos/update/start', { method: 'POST', cookie: currentAdmin, body: {} });
    assert.equal(startUpdate.response.status, 200);
    assert.equal(startUpdate.data.targets.length, 2);
    const command01 = await json('/api/pos/heartbeat', { method: 'POST', headers: posHeaders('POS-01'), body: { state: 'sale-active', saleId: activeSaleId } });
    assert.equal(command01.data.command.id, startUpdate.data.updateId);
    const premature = await request('/api/pos/update/progress', {
        method: 'POST', headers: posHeaders('POS-02'), body: { updateId: startUpdate.data.updateId, state: 'downloading', progress: 10 }
    });
    assert.equal(premature.status, 409, 'queued POS cannot report update progress before its rollout turn');
    const newSaleDuringUpdate = await request('/api/transaction', {
        method: 'POST', headers: posHeaders('POS-01'),
        body: { items: [{ barcode: '5901234567890', quantity: 1 }], method: 'GOTÓWKA', saleId: randomUUID() }
    });
    assert.equal(newSaleDuringUpdate.status, 409, 'new sales cannot start once rollout begins');
    const drain = await request('/api/pos/update/progress', {
        method: 'POST', headers: posHeaders('POS-01'), body: { updateId: startUpdate.data.updateId, state: 'draining', progress: 0 }
    });
    assert.equal(drain.status, 200);
    const openSale = await json('/api/transaction', {
        method: 'POST', headers: posHeaders('POS-01'),
        body: { items: [{ barcode: '5901234567890', quantity: 1 }], method: 'GOTÓWKA', saleId: activeSaleId }
    });
    assert.equal(openSale.response.status, 200, 'the sale already active before rollout can finish');
    assert.equal(openSale.data.total, 3.5);
    const replaySale = await request('/api/transaction', {
        method: 'POST', headers: posHeaders('POS-01'),
        body: { items: [{ barcode: '5901234567890', quantity: 1 }], method: 'GOTÓWKA', saleId: activeSaleId }
    });
    assert.equal(replaySale.status, 409, 'a completed sale cannot be replayed during draining');
    for (const [state, progress] of [['maintenance', 0], ['checking', 0], ['downloading', 55], ['restarting', 100]]) {
        const progressResponse = await request('/api/pos/update/progress', {
            method: 'POST', headers: posHeaders('POS-01'), body: { updateId: startUpdate.data.updateId, state, progress }
        });
        assert.equal(progressResponse.status, 200, `progress state ${state}`);
    }
    const nextCommand = await json('/api/pos/heartbeat', { method: 'POST', headers: posHeaders('POS-01'), body: { state: 'ready' } });
    assert.equal(nextCommand.data.command, null);
    const command02 = await json('/api/pos/heartbeat', { method: 'POST', headers: posHeaders('POS-02'), body: { state: 'ready' } });
    assert.equal(command02.data.command.id, startUpdate.data.updateId);
    const posStatus = await json('/api/pos/status', { cookie: managerLogin.cookie });
    assert.equal(posStatus.data.terminals.length, 2);
    assert.equal(posStatus.data.terminals.find(item => item.posId === 'POS-01').state, 'completed');
    const finish02 = await request('/api/pos/update/progress', {
        method: 'POST', headers: posHeaders('POS-02'), body: { updateId: startUpdate.data.updateId, state: 'not-needed', progress: 100 }
    });
    assert.equal(finish02.status, 200);

    const failedRollout = await json('/api/pos/update/start', { method: 'POST', cookie: currentAdmin, body: { posIds: ['POS-02'] } });
    assert.equal(failedRollout.response.status, 200);
    assert.equal((await request('/api/pos/heartbeat', { method: 'POST', headers: posHeaders('POS-02'), body: { state: 'ready' } })).status, 200);
    assert.equal((await request('/api/pos/update/progress', {
        method: 'POST', headers: posHeaders('POS-02'), body: { updateId: failedRollout.data.updateId, state: 'failed', stage: 'symulowany błąd' }
    })).status, 200);
    assert.equal((await request('/api/transaction', {
        method: 'POST', headers: posHeaders('POS-02'),
        body: { items: [{ barcode: '5901234567890', quantity: 1 }], method: 'GOTÓWKA' }
    })).status, 409, 'a POS with a failed rollout remains in service mode');

    for (let attempt = 0; attempt < 8; attempt++) assert.equal((await login(`9${String(attempt).padStart(3, '0')}`)).response.status, 401);
    assert.equal((await login('9999')).response.status, 429, 'PIN attempts are rate limited');

    assert.equal((await request('/api/products', { method: 'POST', cookie: currentAdmin, body: { barcode: 'LAST', name: 'Last', price: 1, category: 'test' } })).status, 200);

    let installRequested = false;
    setServerUpdateAdapter({
        check: async () => ({ updateAvailable: true, version: '1.0.4' }),
        download: async reportProgress => { reportProgress(65); },
        install: () => { installRequested = true; }
    });
    const beginServerUpdate = await json('/api/system/server-update/start', { method: 'POST', cookie: currentAdmin, body: {} });
    assert.equal(beginServerUpdate.response.status, 202);
    await new Promise(resolve => setTimeout(resolve, 1100));
    const downloadingServerUpdate = await json('/api/system/server-update/status', { cookie: currentAdmin });
    assert.equal(downloadingServerUpdate.data.state, 'installing');
    assert.equal(downloadingServerUpdate.data.progress, 100);
    assert.equal((await request('/api/transaction', {
        method: 'POST', headers: posHeaders('POS-01'),
        body: { items: [{ barcode: '5901234567890', quantity: 1 }], method: 'GOTÓWKA', saleId: randomUUID() }
    })).status, 503, 'new transactions are held while the server restarts for update');
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(installRequested, true, 'the server invokes the host updater after download');
});
