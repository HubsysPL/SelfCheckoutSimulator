const express = require('express');
const fs = require('fs/promises');
const path = require('path');
const multer = require('multer');
const AdmZip = require('adm-zip');
const crypto = require('crypto');
const { spawn } = require('node:child_process');

const app = express();
const PORT = Number(process.env.APP_PORT || 3000);
const HOST = process.env.APP_HOST || '127.0.0.1';
const VERSION = require('./package.json').version;
const DATA_DIR = process.env.APP_DATA_DIR || path.join(__dirname, 'data');
const STORE_ID = process.env.STORE_ID || 'STORE-01';
const PACKAGE_MANAGED_SERVER = process.env.SELF_CHECKOUT_SERVER_MANAGED === 'deb';
const SERVER_UPDATE_STATUS_PATH = process.env.SERVER_UPDATE_STATUS_PATH || '';
const SERVER_UPDATE_REQUEST_PATH = process.env.SERVER_UPDATE_REQUEST_PATH || '';
const REPORT_TIMEZONE = process.env.REPORT_TIMEZONE || 'Europe/Warsaw';
const REPORT_GENERATE_AT = process.env.REPORT_GENERATE_AT || '23:59';
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const VOICE_DIR = path.join(MEDIA_DIR, 'audio');
const VOICE_MESSAGES = {
    'dziekuje-zapraszam-ponownie': { label: 'Podziękowanie za zakupy', file: 'dziekuje-zapraszam-ponownie.wav' },
    'karta-zostala-zeskanowana': { label: 'Karta została zeskanowana', file: 'karta-zostala-zeskanowana.mp3' },
    'konieczne-zatwierdzenie': { label: 'Konieczne zatwierdzenie przez personel', file: 'konieczne-zatwierdzenie.wav' },
    'nalezy-podac-ilosc': { label: 'Podaj ilość produktu', file: 'nalezy-podac-ilosc.mp3' },
    'poczekaj-na-pomoc': { label: 'Oczekiwanie na pomoc', file: 'poczekaj-na-pomoc.wav' },
    'prosze-zeskanowac': { label: 'Prośba o zeskanowanie produktu', file: 'prosze-zeskanowac.mp3' },
    'wez-paragon-aby-otworzyc-bramke-wyjsciowa': { label: 'Weź paragon, aby otworzyć bramkę wyjściową', file: 'wez-paragon-aby-otworzyc-bramke-wyjsciowa.wav' },
    'wybierz-metode-platnosci': { label: 'Wybór metody płatności', file: 'wybierz-metode-platnosci.mp3' }
};
const VOICE_TRIGGERS = {
    'start-screen': 'Ekran startowy — prośba o zeskanowanie',
    'loyalty-card-scanned': 'Zeskanowanie karty lojalnościowej',
    'quantity-required': 'Otwarcie wyboru ilości produktu',
    'assistance-requested': 'Wezwanie pomocy',
    'approval-required': 'Wymagane zatwierdzenie przez personel',
    'payment-selected': 'Przejście do płatności',
    'sale-completed': 'Zakończenie sprzedaży',
    'receipt-gate': 'Wydruk paragonu — otwarcie bramki wyjściowej'
};
const DEFAULT_VOICE_TRIGGER_BY_ID = {
    'prosze-zeskanowac': 'start-screen',
    'karta-zostala-zeskanowana': 'loyalty-card-scanned',
    'nalezy-podac-ilosc': 'quantity-required',
    'poczekaj-na-pomoc': 'assistance-requested',
    'konieczne-zatwierdzenie': 'approval-required',
    'wybierz-metode-platnosci': 'payment-selected',
    'dziekuje-zapraszam-ponownie': 'sale-completed',
    'wez-paragon-aby-otworzyc-bramke-wyjsciowa': 'receipt-gate'
};
function isNewerVersion(candidate, current) {
    const parse = value => String(value).split('.').slice(0, 3).map(part => Number(part.split('-')[0]));
    const a = parse(candidate), b = parse(current);
    for (let index = 0; index < 3; index++) {
        if ((a[index] || 0) > (b[index] || 0)) return true;
        if ((a[index] || 0) < (b[index] || 0)) return false;
    }
    return false;
}
const DEFAULT_VAT_RATES = [0, 5, 8, 23];
const configuredDefaultVat = settings => {
    const value = Number(settings?.defaultVat);
    return DEFAULT_VAT_RATES.includes(value) ? value : 23;
};
let isMaintenance = false;
const sessions = new Map();
const loginAttempts = new Map();
const ageApprovals = new Map();
const posStatuses = new Map();
let updateCommand = null;
let serverUpdateAdapter = null;
let serverUpdateStatus = { state: 'idle', stage: 'Brak aktywnej aktualizacji serwera', progress: 0 };
let serverUpdateDrainTimer = null;
let httpServer = null;
const standaloneServerUpdatesEnabled = require.main === module;

function parseCookies(header = '') {
    return Object.fromEntries(header.split(';').map(part => {
        const [key, value] = part.trim().split(/=(.*)/s).slice(0, 2);
        if (!key || value === undefined) return null;
        try { return [key, decodeURIComponent(value)]; } catch { return [key, '']; }
    }).filter(Boolean));
}

function sessionMiddleware(req, res, next) {
    const token = parseCookies(req.headers.cookie).scs_session;
    const session = token && sessions.get(token);
    if (session && session.expiresAt > Date.now()) {
        session.expiresAt = Date.now() + 8 * 60 * 60 * 1000;
        req.employee = session.employee;
        req.sessionToken = token;
    } else if (token) sessions.delete(token);
    next();
}

function requireEmployee(req, res, next) {
    if (!req.employee) return res.status(401).json({ success: false, message: 'Zaloguj się jako pracownik.' });
    next();
}

function requireRole(...roles) {
    return (req, res, next) => {
        if (!req.employee) return res.status(401).json({ success: false, message: 'Zaloguj się ponownie.' });
        if (!roles.includes(req.employee.role)) return res.status(403).json({ success: false, message: 'Brak uprawnień do tej operacji.' });
        next();
    };
}

const requireAdmin = requireRole('admin');
const requireManager = requireRole('admin', 'manager');
const pinHash = pin => {
    const salt = crypto.randomBytes(16).toString('hex');
    return `scrypt$${salt}$${crypto.scryptSync(String(pin), salt, 32).toString('hex')}`;
};

function pinMatches(employee, pin) {
    if (employee.pinHash && employee.pinHash.startsWith('scrypt$')) {
        const [, salt, stored] = employee.pinHash.split('$');
        const actual = crypto.scryptSync(String(pin), salt, 32);
        const expected = Buffer.from(stored, 'hex');
        return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    }
    return employee.pin === pin;
}

function validPin(pin) { return typeof pin === 'string' && /^\d{4,8}$/.test(pin); }
function validRolePin(pin, role) { return role === 'cashier' ? validPin(pin) : typeof pin === 'string' && /^\d{6,8}$/.test(pin); }

function checkPinAttempt(req, res) {
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const attempts = loginAttempts.get(key) || { count: 0, resetAt: Date.now() + 15 * 60 * 1000 };
    if (attempts.resetAt <= Date.now()) { attempts.count = 0; attempts.resetAt = Date.now() + 15 * 60 * 1000; }
    if (attempts.count >= 8) { res.status(429).json({ success: false, message: 'Zbyt wiele prób. Spróbuj ponownie za 15 minut.' }); return false; }
    attempts.count++;
    loginAttempts.set(key, attempts);
    return true;
}

function clearPinAttempts(req) { loginAttempts.delete(req.ip || req.socket.remoteAddress || 'unknown'); }

async function findEmployeeByPin(pin) {
    if (!validPin(pin)) return null;
    const employees = await readJson('employees.json');
    return employees.find(employee => employee.active !== false && pinMatches(employee, pin)) || null;
}

function publicEmployee(employee) {
    return { id: employee.id, name: employee.name, role: employee.role || 'cashier', active: employee.active !== false };
}

function issueSession(employee, res, req) {
    for (const [oldToken, session] of sessions) if (session.expiresAt <= Date.now()) sessions.delete(oldToken);
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { employee: publicEmployee(employee), expiresAt: Date.now() + 8 * 60 * 60 * 1000 });
    const secure = req.secure || process.env.APP_SECURE_COOKIE === 'true';
    res.setHeader('Set-Cookie', `scs_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${secure ? '; Secure' : ''}`);
}

function getPosId(req) {
    const posId = req.get('x-pos-id') || req.body?.posId || 'POS-01';
    return /^[A-Za-z0-9._-]{1,32}$/.test(posId) ? posId : null;
}

function dateKeyInZone(value, timezone = REPORT_TIMEZONE) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(value));
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}

async function buildDailyReport(date) {
    const [transactions, approvals, reports] = await Promise.all([readJson('transactions.json'), readJson('ageApprovals.json'), readJson('dailyReports.json')]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00Z`))) return null;
    const daily = transactions.filter(transaction => dateKeyInZone(transaction.date) === date);
    const byMethod = {};
    const byPos = {};
    for (const transaction of daily) {
        const method = transaction.method || 'UNKNOWN';
        byMethod[method] = byMethod[method] || { count: 0, total: 0 };
        byMethod[method].count++;
        byMethod[method].total += transaction.total;
        const posId = transaction.posId || 'POS-01';
        byPos[posId] = byPos[posId] || { count: 0, total: 0, byMethod: {} };
        byPos[posId].count++;
        byPos[posId].total += transaction.total;
        byPos[posId].byMethod[method] = byPos[posId].byMethod[method] || { count: 0, total: 0 };
        byPos[posId].byMethod[method].count++;
        byPos[posId].byMethod[method].total += transaction.total;
    }
    const report = {
        storeId: STORE_ID,
        date,
        timezone: REPORT_TIMEZONE,
        generatedAt: new Date().toISOString(),
        transactionCount: daily.length,
        total: Number(daily.reduce((sum, transaction) => sum + transaction.total, 0).toFixed(2)),
        byMethod,
        byPos,
        ageApprovalCount: approvals.filter(approval => dateKeyInZone(approval.approvedAt) === date).length
    };
    const savedReports = Array.isArray(reports) ? reports : [];
    const index = savedReports.findIndex(item => item.date === date);
    if (index >= 0) savedReports[index] = report; else savedReports.push(report);
    await writeJson('dailyReports.json', savedReports);
    return report;
}

app.use(express.json({ limit: '1mb' }));
app.use(sessionMiddleware);
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
});
// Serwowanie plików statycznych (JS/CSS) — używa fs.readFile zamiast sendFile,
// bo sendFile nie działa poprawnie z archiwum ASAR w pakowanych aplikacjach Electron.
async function serveFile(res, filePath, contentType) {
    try {
        const content = await fs.readFile(filePath, 'utf8');
        res.type(contentType).send(content);
    } catch (error) {
        res.status(404).send('Not found');
    }
}

app.get('/', (req, res) => res.redirect('/admin'));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'index.html')));
app.get('/pos', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/terminal', (req, res) => serveFile(res, path.join(__dirname, 'public', 'terminal', 'index.html'), 'text/html'));
app.get('/scripts-js.js', (req, res) => serveFile(res, path.join(__dirname, 'scripts-js.js'), 'text/javascript'));
app.get('/payment-terminal.js', (req, res) => serveFile(res, path.join(__dirname, 'plugins', 'payment-terminal-simulator', 'payment-terminal.js'), 'text/javascript'));
app.get('/on-screen-keyboard.js', (req, res) => serveFile(res, path.join(__dirname, 'src', 'js', 'on-screen-keyboard.js'), 'text/javascript'));
app.get('/announcements.js', (req, res) => serveFile(res, path.join(__dirname, 'announcements.js'), 'text/javascript'));
app.get('/src/app.css', (req, res) => serveFile(res, path.join(__dirname, 'src', 'app.css'), 'text/css'));
app.get('/src/themes.css', (req, res) => serveFile(res, path.join(__dirname, 'src', 'themes.css'), 'text/css'));
app.get('/src/themes.js', (req, res) => serveFile(res, path.join(__dirname, 'src', 'themes.js'), 'text/javascript'));
app.use('/assets', express.static(path.join(__dirname, 'assets')));
app.use('/src/audio', express.static(path.join(__dirname, 'src', 'audio')));
app.use('/src/images', express.static(path.join(DATA_DIR, 'images')));
app.use('/src/banners', express.static(path.join(DATA_DIR, 'banners')));
app.use('/media', express.static(MEDIA_DIR));

// Multer setup
const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        let dest = DATA_DIR;
        if (file.fieldname === 'logo') dest = MEDIA_DIR;
        if (file.fieldname === 'image') dest = path.join(DATA_DIR, 'images');
        if (file.fieldname === 'banner') dest = path.join(DATA_DIR, 'banners');
        cb(null, dest);
    },
    filename: (req, file, cb) => {
        const prefix = file.fieldname === 'logo' ? 'custom-logo' : 
                       file.fieldname === 'banner' ? 'banner-' + Date.now() : 'prod-' + Date.now();
        cb(null, prefix + path.extname(file.originalname));
    }
});
const upload = multer({ storage });
const bannerUpload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowed = new Set(['image/png', 'image/jpeg', 'image/webp']);
        const extension = path.extname(file.originalname).toLowerCase();
        const validExtension = ['.png', '.jpg', '.jpeg', '.webp'].includes(extension);
        cb(null, allowed.has(file.mimetype) && validExtension);
    }
});
function parseBannerUpload(req, res, next) {
    bannerUpload.single('banner')(req, res, error => {
        if (!error) return next();
        if (error.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ success: false, message: 'Baner może mieć maksymalnie 5 MB.' });
        return res.status(400).json({ success: false, message: 'Nie udało się odczytać pliku banera.' });
    });
}

async function ensureDirs() {
        await fs.mkdir(path.join(DATA_DIR, 'images'), { recursive: true });
        await fs.mkdir(path.join(DATA_DIR, 'banners'), { recursive: true });
        await fs.mkdir(MEDIA_DIR, { recursive: true });
        await fs.mkdir(VOICE_DIR, { recursive: true });
        for (const filename of ['products.json', 'promotions.json', 'loyaltyCards.json', 'settings.json', 'employees.json', 'banners.json']) {
            const target = path.join(DATA_DIR, filename);
            try { await fs.access(target); }
            catch { await fs.copyFile(path.join(__dirname, 'src', filename), target); }
        }
        for (const filename of ['transactions.json', 'ageApprovals.json', 'dailyReports.json', 'auditEvents.json', 'customerAccounts.json', 'categories.json']) {
            try { await fs.access(path.join(DATA_DIR, filename)); }
            catch { await writeJson(filename, []); }
        }
        const seededProducts = JSON.parse(await fs.readFile(path.join(__dirname, 'src', 'products.json'), 'utf-8'));
        const products = await readJson('products.json');
        let productsChanged = false;
        for (const product of products) {
            if (!Object.prototype.hasOwnProperty.call(product, 'minimumAge')) {
                const seed = seededProducts.find(item => item.barcode === product.barcode);
                product.minimumAge = seed?.minimumAge || null;
                productsChanged = true;
            }
        }
        if (productsChanged) await writeJson('products.json', products);
        const employees = await readJson('employees.json');
        let changed = false;
        for (const employee of employees) {
            if (employee.pin && !employee.pinHash) {
                if (employee.role === 'admin' && employee.pin === '1234') employee.mustChangePin = true;
                employee.pinHash = pinHash(employee.pin); delete employee.pin; changed = true;
            }
            if (employee.role === 'staff') { employee.role = 'cashier'; changed = true; }
        }
        const networkHost = !['127.0.0.1', '::1', 'localhost'].includes(HOST);
        const demoAdmins = employees.filter(employee => employee.role === 'admin' && employee.mustChangePin && employee.active !== false);
        if (networkHost) {
            for (const employee of employees) {
                if (employee.id === 'EMP002' && employee.name === 'Demo Clerk' && employee.active !== false) { employee.active = false; changed = true; }
            }
        }
        if (networkHost && demoAdmins.length) {
            if (!/^\d{6,8}$/.test(process.env.INITIAL_ADMIN_PIN || '')) throw new Error('Dla serwera dostępnego w sieci ustaw INITIAL_ADMIN_PIN (6–8 cyfr), aby zastąpić demonstracyjny PIN administratora.');
            demoAdmins.forEach(employee => { employee.pinHash = pinHash(process.env.INITIAL_ADMIN_PIN); employee.mustChangePin = false; });
            changed = true;
        }
        if (changed) await writeJson('employees.json', employees);
        await bootstrapBundledPlugins();
}

// Wtyczki dołączone do aplikacji (plugins/<id>/manifest.json z bundled: true) są
// instalowane i włączane przy pierwszym starcie serwera — katalog w panelu administratora
// pokazuje je jako „zainstalowane”, a pozostałe jako „dostępne w katalogu”.
async function bootstrapBundledPlugins() {
    const state = await readPluginState();
    let entries = [];
    try { entries = await fs.readdir(PLUGIN_CATALOG_DIR, { withFileTypes: true }); }
    catch (error) { return; }
    let changed = false;
    for (const entry of entries.filter(item => item.isDirectory())) {
        const manifest = await readPluginManifest(entry.name);
        if (!manifest || manifest.bundled !== true) continue;
        const installedDir = path.join(PLUGIN_INSTALLED_DIR, manifest.id);
        let installed = false;
        try { await fs.access(path.join(installedDir, 'manifest.json')); installed = true; } catch (error) { installed = false; }
        if (!installed) {
            try {
                await fs.mkdir(path.dirname(installedDir), { recursive: true });
                await fs.cp(path.join(PLUGIN_CATALOG_DIR, manifest.id), installedDir, { recursive: true });
            } catch (error) { continue; }
        }
        if (!state[manifest.id]) {
            // Konfiguracja startuje od wartości domyślnych z manifestu (np. scenariusz terminala).
            const schema = manifest.config && typeof manifest.config === 'object' ? manifest.config : {};
            const defaultConfig = {};
            for (const [key, definition] of Object.entries(schema)) {
                if (definition && definition.default !== undefined) defaultConfig[key] = definition.default;
            }
            state[manifest.id] = { enabled: manifest.defaultEnabled === true, installedAt: new Date().toISOString(), config: defaultConfig };
            changed = true;
        }
    }
    if (changed) await writeJson(PLUGIN_STATE_FILE, state);
}
async function readJson(filename) {
    try {
        const data = await fs.readFile(path.join(DATA_DIR, filename), 'utf-8');
        return JSON.parse(data);
    } catch (error) { return []; }
}

const writeQueues = new Map();
const mutationQueues = new Map();
async function mutateJson(filename, mutator, fallback = []) {
    const previous = mutationQueues.get(filename) || Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
        const current = await readJson(filename);
        const result = await mutator(current);
        if (result === undefined) return current;
        return await writeJson(filename, result) ? result : null;
    });
    mutationQueues.set(filename, operation);
    return operation;
}

async function recordAudit(type, req, details = {}) {
    const event = {
        id: crypto.randomUUID(), type, at: new Date().toISOString(), storeId: STORE_ID,
        actorId: req.employee?.id || details.employeeId || null,
        posId: req?.get ? getPosId(req) : null, details
    };
    await mutateJson('auditEvents.json', current => [...(Array.isArray(current) ? current : []), event]);
}

async function writeJson(filename, data) {
    const previous = writeQueues.get(filename) || Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
        const target = path.join(DATA_DIR, filename);
        const temporary = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        try {
            await fs.writeFile(temporary, JSON.stringify(data, null, 2), 'utf-8');
            await fs.rename(temporary, target);
            return true;
        } catch (error) {
            await fs.rm(temporary, { force: true }).catch(() => {});
            return false;
        }
    });
    writeQueues.set(filename, operation);
    return operation;
}

function isValidNip(value) {
    const nip = String(value || '').replace(/[\s-]/g, '');
    if (!/^\d{10}$/.test(nip)) return false;
    const weights = [6, 5, 7, 2, 3, 4, 5, 6, 7];
    const checksum = weights.reduce((sum, weight, index) => sum + weight * Number(nip[index]), 0) % 11;
    return checksum !== 10 && checksum === Number(nip[9]);
}

async function readVoiceConfig() {
    try { return JSON.parse(await fs.readFile(path.join(DATA_DIR, 'voiceMessages.json'), 'utf-8')); }
    catch (error) { return {}; }
}

// --- SYSTEM API ---
app.get('/api/system/status', (req, res) => {
    res.json({ version: VERSION, storeId: STORE_ID, maintenance: isMaintenance, uptime: process.uptime() });
});

// Adresy serwera w sieci LAN — panel admina pokazuje je kasom (HUB-345).
app.get('/api/system/network', requireManager, (req, res) => {
    const os = require('node:os');
    const addresses = [];
    const interfaces = os.networkInterfaces();
    for (const [name, entries] of Object.entries(interfaces)) {
        for (const entry of entries || []) {
            if (entry.family !== 'IPv4' || entry.internal) continue;
            if (addresses.some(item => item.address === entry.address)) continue;
            addresses.push({ address: entry.address, interface: name });
        }
    }
    const publicHost = HOST && !['127.0.0.1', '::1', 'localhost'].includes(HOST) ? HOST : null;
    const wildcard = publicHost === '0.0.0.0' || publicHost === '::';
    const buildUrl = host => `http://${host}:${PORT}`;
    // 0.0.0.0 to adres-wildcard, nie nadaje się do wpisania na kasie — wtedy podajemy realny IP.
    const reachableHost = wildcard ? (addresses[0]?.address || null) : publicHost;
    // Kolejność: adresy LAN (RFC1918) → VPN (100.64/10) → pozostałe.
    const rank = address => {
        if (/^192\.168\./.test(address) || /^10\./.test(address) || /^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 0;
        if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address)) return 1;
        return 2;
    };
    addresses.sort((a, b) => rank(a.address) - rank(b.address) || a.address.localeCompare(b.address));
    res.json({
        port: PORT,
        bindHost: HOST,
        publicHost,
        wildcard,
        addresses,
        serverUrl: reachableHost ? buildUrl(reachableHost) : null,
        adminUrl: reachableHost ? `${buildUrl(reachableHost)}/admin` : null,
        posUrl: reachableHost ? `${buildUrl(reachableHost)}/pos` : null,
        lanUrls: addresses.map(item => ({
            address: item.address,
            interface: item.interface,
            serverUrl: buildUrl(item.address),
            adminUrl: `${buildUrl(item.address)}/admin`,
            posUrl: `${buildUrl(item.address)}/pos`
        }))
    });
});

app.get('/api/system/update-check', async (req, res) => {
    try {
        const response = await fetch('https://api.github.com/repos/HubsysPL/SelfCheckoutSimulator/releases/latest', {
            headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'SelfCheckoutSimulator' },
            signal: AbortSignal.timeout(6000)
        });
        if (!response.ok) return res.status(502).json({ success: false, message: 'GitHub nie udostępnił informacji o wydaniu.' });
        const release = await response.json();
        const latestVersion = String(release.tag_name || '').replace(/^v/, '');
        if (!/^\d+\.\d+\.\d+/.test(latestVersion)) return res.status(502).json({ success: false, message: 'Nie udało się odczytać numeru najnowszej wersji.' });
        const updateAvailable = isNewerVersion(latestVersion, VERSION);
        if (PACKAGE_MANAGED_SERVER && updateAvailable) {
            const assetName = `self-checkout-server_${latestVersion}_amd64.deb`;
            const asset = release.assets?.find(item => item.name === assetName);
            if (!asset?.browser_download_url || !/^sha256:[0-9a-f]{64}$/.test(asset.digest || '')) {
                return res.status(502).json({ success: false, message: `Wydanie ${latestVersion} nie zawiera zweryfikowanego pakietu .deb.` });
            }
        }
        res.json({ success: true, currentVersion: VERSION, latestVersion, updateAvailable, releaseUrl: release.html_url });
    } catch (error) {
        res.status(502).json({ success: false, message: 'Brak połączenia z GitHubem. Spróbuj ponownie później.' });
    }
});

async function fetchLatestRelease() {
    const response = await fetch('https://api.github.com/repos/HubsysPL/SelfCheckoutSimulator/releases/latest', {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'SelfCheckoutSimulator' },
        signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) throw new Error('GitHub nie udostępnił informacji o wydaniu.');
    const release = await response.json();
    const version = String(release.tag_name || '').replace(/^v/, '');
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Nie udało się odczytać numeru najnowszej wersji.');
    return { release, version };
}

async function triggerDebPackageUpdate() {
    if (!SERVER_UPDATE_REQUEST_PATH) throw new Error('Nie skonfigurowano kanału aktualizacji pakietu serwera.');
    await fs.writeFile(SERVER_UPDATE_REQUEST_PATH, '', { flag: 'wx', mode: 0o600 });
}

async function getServerUpdateStatus() {
    if (PACKAGE_MANAGED_SERVER && SERVER_UPDATE_STATUS_PATH) {
        try {
            const status = JSON.parse(await fs.readFile(SERVER_UPDATE_STATUS_PATH, 'utf8'));
            const localUpdateIsActive = ['draining', 'checking', 'downloading', 'installing'].includes(serverUpdateStatus.state);
            const localStartedAt = Date.parse(serverUpdateStatus.startedAt || '');
            if (localUpdateIsActive && Number.isFinite(localStartedAt)) {
                const persistedStat = await fs.stat(SERVER_UPDATE_STATUS_PATH);
                if (persistedStat.mtimeMs < localStartedAt) return serverUpdateStatus;
            }
            if (status.state === 'completed') return { ...status, state: 'idle' };
            return status;
        } catch {}
    }
    return serverUpdateStatus;
}

async function downloadStandaloneServerBundle(version, assetUrl, reportProgress) {
    const stage = path.join(__dirname, `.server-update-stage-${crypto.randomUUID()}`);
    await fs.mkdir(stage, { recursive: false });
    try {
        const response = await fetch(assetUrl, {
            headers: { Accept: 'application/octet-stream', 'User-Agent': 'SelfCheckoutSimulator' },
            signal: AbortSignal.timeout(180_000)
        });
        if (!response.ok || !response.body) throw new Error('Nie udało się pobrać paczki serwera.');
        const total = Number(response.headers.get('content-length')) || 0;
        const reader = response.body.getReader();
        const chunks = [];
        let received = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(Buffer.from(value));
            received += value.byteLength;
            reportProgress(total ? Math.min(85, Math.round(received / total * 85)) : 35);
        }
        reportProgress(88);
        const archive = new AdmZip(Buffer.concat(chunks));
        const allowed = new Set(['package.json', 'package-lock.json', 'server.js', 'server-update-helper.js', 'index.html', 'scripts-js.js', 'payment-terminal.js', 'on-screen-keyboard.js', 'announcements.js', 'public', 'assets', 'src', 'plugins', 'node_modules']);
        for (const entry of archive.getEntries()) {
            const normalized = String(entry.entryName || '').replace(/\\/g, '/');
            const parts = normalized.split('/');
            if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || parts.some(part => part === '..')) throw new Error('Paczka serwera zawiera nieprawidłową ścieżkę.');
            if (!allowed.has(parts[0])) continue;
            const destination = path.resolve(stage, ...parts);
            if (!destination.startsWith(`${stage}${path.sep}`)) throw new Error('Paczka serwera zawiera nieprawidłową ścieżkę.');
            if (entry.isDirectory) await fs.mkdir(destination, { recursive: true });
            else {
                await fs.mkdir(path.dirname(destination), { recursive: true });
                await fs.writeFile(destination, entry.getData());
            }
        }
        const packageInfo = JSON.parse(await fs.readFile(path.join(stage, 'package.json'), 'utf8'));
        if (packageInfo.version !== version) throw new Error('Wersja paczki nie zgadza się z wydaniem.');
        for (const name of ['package-lock.json', 'server.js', 'server-update-helper.js', 'public/admin/index.html', 'node_modules/express/package.json']) {
            await fs.access(path.join(stage, name));
        }
        reportProgress(100);
        return stage;
    } catch (error) {
        await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
        throw error;
    }
}

function beginStandaloneServerRestart(stage, version) {
    const helperPath = path.join(stage, 'server-update-helper.js');
    const helper = spawn(process.execPath, [helperPath, String(process.pid), __dirname, stage, version, HOST, String(PORT)], {
        cwd: __dirname, env: process.env, detached: true, stdio: 'ignore'
    });
    helper.once('error', error => {
        isMaintenance = false;
        serverUpdateStatus = { ...serverUpdateStatus, state: 'failed', stage: `Nie udało się uruchomić instalatora: ${error.message}`, progress: 0 };
    });
    helper.unref();
    setTimeout(() => {
        const forceClose = setTimeout(() => httpServer?.closeAllConnections?.(), 1500);
        forceClose.unref?.();
        httpServer.close(error => {
            clearTimeout(forceClose);
            if (error) {
                isMaintenance = false;
                serverUpdateStatus = { ...serverUpdateStatus, state: 'failed', stage: `Nie udało się zatrzymać serwera: ${error.message}`, progress: 0 };
                return;
            }
            process.exit(0);
        });
    }, 500).unref?.();
}

async function prepareServerUpdate(reportProgress) {
    if (PACKAGE_MANAGED_SERVER) {
        const { release, version } = await fetchLatestRelease();
        if (!isNewerVersion(version, VERSION)) return { updateAvailable: false };
        const expectedAsset = `self-checkout-server_${version}_amd64.deb`;
        const asset = release.assets?.find(item => item.name === expectedAsset);
        if (!asset?.browser_download_url || !/^sha256:[0-9a-f]{64}$/.test(asset.digest || '')) {
            throw new Error(`Wydanie ${version} nie zawiera zweryfikowanej paczki serwera .deb.`);
        }
        reportProgress(100);
        return { updateAvailable: true, version, install: triggerDebPackageUpdate };
    }
    if (serverUpdateAdapter) {
        const result = await serverUpdateAdapter.check();
        if (!result?.updateAvailable) return { updateAvailable: false };
        await serverUpdateAdapter.download(reportProgress);
        return { updateAvailable: true, version: result.version, install: () => serverUpdateAdapter.install() };
    }
    const { release, version } = await fetchLatestRelease();
    if (!isNewerVersion(version, VERSION)) return { updateAvailable: false };
    const asset = release.assets?.find(item => item.name === `SelfCheckoutServer-${version}.zip`);
    if (!asset?.browser_download_url) throw new Error(`Wydanie ${version} nie zawiera paczki serwera.`);
    const stage = await downloadStandaloneServerBundle(version, asset.browser_download_url, reportProgress);
    return { updateAvailable: true, version, install: () => beginStandaloneServerRestart(stage, version) };
}

app.get('/api/system/server-update/status', requireAdmin, async (req, res) => {
    res.json({ currentVersion: VERSION, ...await getServerUpdateStatus() });
});

// Read-only update progress remains available while a package restart clears admin sessions.
app.get('/api/system/server-update/public-status', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ currentVersion: VERSION, ...await getServerUpdateStatus() });
});

app.post('/api/system/server-update/start', requireAdmin, async (req, res) => {
    if (!serverUpdateAdapter && !standaloneServerUpdatesEnabled) {
        return res.status(503).json({ success: false, message: 'Aktualizator serwera nie jest dostępny w tym trybie uruchomienia.' });
    }
    if (!['idle', 'current', 'failed'].includes(serverUpdateStatus.state)) {
        return res.status(409).json({ success: false, message: 'Aktualizacja serwera jest już w toku.' });
    }
    expireStaleUpdateTargets();
    if (updateCommand?.targets.some(target => !POS_UPDATE_FINAL_STATES.includes(target.state))) {
        return res.status(409).json({ success: false, message: 'Zakończ najpierw aktualizację kas POS.' });
    }
    serverUpdateStatus = { state: 'draining', stage: 'Oczekiwanie na zakończenie aktywnych paragonów', progress: 0, startedAt: new Date().toISOString() };
    await recordAudit('server_update_started', req, { version: VERSION });
    let checking = false;
    serverUpdateDrainTimer = setInterval(async () => {
        if (checking) return;
        checking = true;
        const now = Date.now();
        const activeSales = [...posStatuses.values()].filter(status => now - Date.parse(status.lastSeen) < 30_000 && status.saleActive && status.saleId);
        if (activeSales.length) {
            serverUpdateStatus = { ...serverUpdateStatus, stage: `Oczekiwanie na zakończenie sprzedaży: ${activeSales.map(item => item.posId).join(', ')}`, progress: 0 };
            checking = false;
            return;
        }
        clearInterval(serverUpdateDrainTimer);
        serverUpdateDrainTimer = null;
        isMaintenance = true;
        try {
            serverUpdateStatus = { ...serverUpdateStatus, state: 'checking', stage: 'Sprawdzanie wydania serwera', progress: 5 };
            const result = await prepareServerUpdate(progress => {
                serverUpdateStatus = { ...serverUpdateStatus, state: 'downloading', stage: 'Pobieranie aktualizacji serwera', progress: Math.max(0, Math.min(100, Math.round(progress || 0))) };
            });
            if (!result.updateAvailable) {
                isMaintenance = false;
                serverUpdateStatus = { ...serverUpdateStatus, state: 'current', stage: 'Serwer ma już najnowszą wersję', progress: 100 };
                return;
            }
            serverUpdateStatus = { ...serverUpdateStatus, state: 'installing', stage: 'Restart serwera i instalowanie aktualizacji', progress: 100, latestVersion: result.version };
            setTimeout(async () => {
                try { await result.install(); }
                catch (error) {
                    isMaintenance = false;
                    serverUpdateStatus = { ...serverUpdateStatus, state: 'failed', stage: `Nie udało się uruchomić instalatora: ${error.message || 'nieznany błąd'}`, progress: 0 };
                }
            }, 1200).unref?.();
        } catch (error) {
            isMaintenance = false;
            serverUpdateStatus = { ...serverUpdateStatus, state: 'failed', stage: `Aktualizacja nie powiodła się: ${error.message || 'nieznany błąd'}`, progress: 0 };
        }
    }, 1000);
    serverUpdateDrainTimer.unref?.();
    res.status(202).json({ success: true, status: serverUpdateStatus });
});

function setServerUpdateAdapter(adapter) {
    serverUpdateAdapter = adapter;
}

app.post('/api/system/maintenance', requireAdmin, async (req, res) => {
    isMaintenance = req.body.active;
    await recordAudit('maintenance_changed', req, { active: isMaintenance });
    res.json({ success: true, maintenance: isMaintenance });
});

app.get('/api/system/backup', requireAdmin, async (req, res) => {
    const zip = new AdmZip();
    const files = ['products.json', 'promotions.json', 'loyaltyCards.json', 'settings.json', 'employees.json', 'banners.json', 'transactions.json', 'ageApprovals.json', 'dailyReports.json', 'auditEvents.json'];
    for (const f of files) {
        try {
            const content = await fs.readFile(path.join(DATA_DIR, f));
            zip.addFile(f, content);
        } catch(e) {}
    }
    try { zip.addFile('voiceMessages.json', await fs.readFile(path.join(DATA_DIR, 'voiceMessages.json'))); } catch (e) {}
    try {
        for (const name of await fs.readdir(VOICE_DIR)) {
            const filePath = path.join(VOICE_DIR, name);
            if ((await fs.stat(filePath)).isFile()) zip.addFile(`media/audio/${name}`, await fs.readFile(filePath));
        }
    } catch (e) {}
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename=backup-${Date.now()}.zip`);
    res.send(zip.toBuffer());
});

// --- VOICE MESSAGES ---
const voiceUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 }, fileFilter: (req, file, cb) => {
    const extension = path.extname(file.originalname).toLowerCase();
    cb(null, ['.mp3', '.wav', '.ogg', '.m4a'].includes(extension));
} });
// --- NAGŁOŚNIENIE (HUB-346) ---
const announcementUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 }, fileFilter: (req, file, cb) => {
    const extension = path.extname(file.originalname).toLowerCase();
    cb(null, ['.mp3', '.wav', '.ogg', '.m4a'].includes(extension));
} });
const voiceFilePath = async (id) => {
    const custom = await readVoiceConfig();
    const name = custom[id];
    return name && path.basename(name) === name ? path.join(VOICE_DIR, name) : null;
};
// --- NAGŁOŚNIENIE (HUB-346 / HUB-372) ---
// Cykliczne odtwarzanie komunikatów głosowych wgrywanych przez admina.
const ANNOUNCEMENTS_DIR = path.join(MEDIA_DIR, 'announcements');
const DEFAULT_ANNOUNCEMENT_CONFIG = {
    enabled: false,
    announcementsEnabled: false,
    announcementVolume: 0.9,
    announcementIntervalMinutes: 30,
    announcementIds: []
};
function normalizeAnnouncementConfig(raw) {
    const config = { ...DEFAULT_ANNOUNCEMENT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) };
    config.enabled = config.enabled === true;
    config.announcementVolume = Math.min(1, Math.max(0, Number(config.announcementVolume ?? 0.9)));
    config.announcementsEnabled = config.announcementsEnabled === true;
    config.announcementIntervalMinutes = Math.min(240, Math.max(1, Number(config.announcementIntervalMinutes) || 30));
    config.announcementIds = Array.isArray(config.announcementIds) ? config.announcementIds.map(String) : [];
    return {
        enabled: config.enabled,
        announcementsEnabled: config.announcementsEnabled,
        announcementVolume: config.announcementVolume,
        announcementIntervalMinutes: config.announcementIntervalMinutes,
        announcementIds: config.announcementIds
    };
}
app.get('/api/announcements/config', async (req, res) => {
    const config = normalizeAnnouncementConfig(await readJson('announcements.json'));
    res.json({ data: config });
});
app.post('/api/announcements/config', requireAdmin, async (req, res) => {
    const config = normalizeAnnouncementConfig(req.body || {});
    if (!await writeJson('announcements.json', config)) return res.status(500).json({ success: false, message: 'Nie udało się zapisać konfiguracji.' });
    res.json({ success: true, data: config });
});
app.get('/api/announcements', async (req, res) => {
    const list = await readJson('announcementList.json');
    const items = Array.isArray(list) ? list : [];
    res.json({ data: items.map(item => ({
        id: String(item.id || ''),
        label: String(item.label || ''),
        text: String(item.text || ''),
        audioUrl: item.audioUrl || null
    })).filter(item => item.id) });
});
app.post('/api/announcements', requireAdmin, async (req, res) => {
    const list = await readJson('announcementList.json');
    const items = Array.isArray(list) ? list : [];
    const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 80) : '';
    const text = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 240) : '';
    if (!label) return res.status(400).json({ success: false, message: 'Podaj nazwę komunikatu.' });
    const id = `ann-${Date.now()}`;
    items.push({ id, label, text, audioUrl: null });
    if (!await writeJson('announcementList.json', items)) return res.status(500).json({ success: false, message: 'Nie udało się zapisać komunikatu.' });
    res.json({ success: true, data: { id, label, text, audioUrl: null } });
});
app.post('/api/announcements/:id/audio', requireAdmin, announcementUpload.single('audio'), async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, message: 'Wybierz plik MP3, WAV, OGG lub M4A (maksymalnie 10 MB).' });
    const id = String(req.params.id || '');
    const list = await readJson('announcementList.json');
    const items = Array.isArray(list) ? list : [];
    const item = items.find(entry => String(entry.id) === id);
    if (!item) return res.status(404).json({ success: false, message: 'Nie znaleziono komunikatu.' });
    await fs.mkdir(ANNOUNCEMENTS_DIR, { recursive: true });
    const ext = path.extname(req.file.originalname).toLowerCase() || '.mp3';
    const filename = `${id}${ext}`;
    await fs.writeFile(path.join(ANNOUNCEMENTS_DIR, filename), req.file.buffer);
    item.audioUrl = `/api/announcements/${id}/audio`;
    await writeJson('announcementList.json', items);
    res.json({ success: true, data: { id, label: item.label, text: item.text, audioUrl: item.audioUrl } });
});
app.get('/api/announcements/:id/download', async (req, res) => {
    const id = String(req.params.id || '');
    const files = await fs.readdir(ANNOUNCEMENTS_DIR).catch(() => []);
    const file = files.find(name => name.startsWith(`${id}.`));
    if (!file) return res.sendStatus(404);
    res.sendFile(path.join(ANNOUNCEMENTS_DIR, file));
});
let liveAnnouncementBroadcast = null;
app.post('/api/announcements/:id/broadcast', requireAdmin, async (req, res) => {
    const id = String(req.params.id || '');
    const list = await readJson('announcementList.json');
    const items = Array.isArray(list) ? list : [];
    const item = items.find(entry => String(entry.id) === id);
    if (!item) return res.status(404).json({ success: false, message: 'Nie znaleziono komunikatu.' });
    if (!item.audioUrl) return res.status(400).json({ success: false, message: 'Ten komunikat nie ma wgranego nagrania audio.' });
    liveAnnouncementBroadcast = { seq: Date.now(), id, label: item.label, audioUrl: item.audioUrl, at: new Date().toISOString() };
    res.json({ success: true, data: liveAnnouncementBroadcast });
});
app.get('/api/announcements/live', (req, res) => {
    res.json({ data: liveAnnouncementBroadcast });
});
app.delete('/api/announcements/:id', requireAdmin, async (req, res) => {
    const id = String(req.params.id || '');
    const list = await readJson('announcementList.json');
    const items = Array.isArray(list) ? list : [];
    const files = await fs.readdir(ANNOUNCEMENTS_DIR).catch(() => []);
    for (const file of files.filter(name => name.startsWith(`${id}.`))) {
        await fs.rm(path.join(ANNOUNCEMENTS_DIR, file), { force: true });
    }
    await writeJson('announcementList.json', items.filter(item => String(item.id) !== id));
    res.json({ success: true });
});

app.get('/api/voice-messages', async (req, res) => {
    const custom = await readVoiceConfig();
    const configuredTriggers = { ...DEFAULT_VOICE_TRIGGER_BY_ID, ...(custom.__triggers || {}) };
    res.json(Object.entries(VOICE_MESSAGES).map(([id, message]) => ({ id, label: message.label, custom: Boolean(custom[id]), trigger: configuredTriggers[id] || '', audioUrl: `/api/voice-messages/${id}/audio` })));
});
app.put('/api/voice-messages/triggers', requireAdmin, async (req, res) => {
    const triggers = req.body?.triggers;
    if (!triggers || typeof triggers !== 'object' || Array.isArray(triggers)) return res.status(400).json({ success: false, message: 'Nieprawidłowa konfiguracja odtwarzania.' });
    const configured = {};
    const used = new Set();
    for (const id of Object.keys(VOICE_MESSAGES)) {
        const trigger = triggers[id] || '';
        if (typeof trigger !== 'string' || (trigger && !Object.hasOwn(VOICE_TRIGGERS, trigger))) return res.status(400).json({ success: false, message: 'Wybierz jedno z dostępnych zdarzeń.' });
        if (trigger && used.has(trigger)) return res.status(400).json({ success: false, message: 'Każde zdarzenie może odtwarzać tylko jeden komunikat.' });
        if (trigger) used.add(trigger);
        configured[id] = trigger;
    }
    const custom = await readVoiceConfig();
    custom.__triggers = configured;
    if (!await writeJson('voiceMessages.json', custom)) return res.status(500).json({ success: false, message: 'Nie udało się zapisać ustawień komunikatów.' });
    res.json({ success: true, triggers: configured });
});
app.get('/api/voice-messages/:id/audio', async (req, res) => {
    const message = VOICE_MESSAGES[req.params.id];
    if (!message) return res.sendStatus(404);
    const custom = await voiceFilePath(req.params.id);
    const source = custom || path.join(__dirname, 'src', 'audio', message.file);
    res.sendFile(source, error => { if (error && !res.headersSent) res.sendStatus(404); });
});
app.post('/api/voice-messages/:id', requireAdmin, (req, res, next) => {
    if (!VOICE_MESSAGES[req.params.id]) return res.sendStatus(404);
    next();
}, voiceUpload.single('audio'), async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, message: 'Wybierz plik MP3, WAV, OGG lub M4A (maksymalnie 10 MB).' });
    const id = req.params.id;
    const ext = path.extname(req.file.originalname).toLowerCase();
    const filename = `${id}${ext}`;
    const previousPath = await voiceFilePath(id);
    await fs.writeFile(path.join(VOICE_DIR, filename), req.file.buffer);
    const custom = await readVoiceConfig();
    custom[id] = filename;
    if (!await writeJson('voiceMessages.json', custom)) return res.status(500).json({ success: false });
    if (previousPath && previousPath !== path.join(VOICE_DIR, filename)) await fs.rm(previousPath, { force: true });
    res.json({ success: true });
});
app.delete('/api/voice-messages/:id', requireAdmin, async (req, res) => {
    if (!VOICE_MESSAGES[req.params.id]) return res.sendStatus(404);
    const previousPath = await voiceFilePath(req.params.id);
    const custom = await readVoiceConfig();
    delete custom[req.params.id];
    if (!await writeJson('voiceMessages.json', custom)) return res.status(500).json({ success: false });
    if (previousPath) await fs.rm(previousPath, { force: true });
    res.json({ success: true });
});

// --- AUTH ---
app.post('/api/login', async (req, res) => {
    if (!checkPinAttempt(req, res)) return;
    const employee = await findEmployeeByPin(req.body?.pin);
    if (!employee) { await recordAudit('login_failed', req); return res.status(401).json({ success: false, message: 'Błędny PIN lub konto nieaktywne.' }); }
    clearPinAttempts(req);
    const normalized = { ...employee, role: employee.role === 'staff' ? 'cashier' : (employee.role || 'cashier') };
    issueSession(normalized, res, req);
    req.employee = publicEmployee(normalized);
    await recordAudit('login_success', req);
    res.json({ success: true, employee: publicEmployee(normalized) });
});

app.get('/api/auth/me', (req, res) => {
    if (!req.employee) return res.status(401).json({ authenticated: false });
    res.json({ authenticated: true, employee: req.employee });
});

app.post('/api/logout', (req, res) => {
    if (req.sessionToken) sessions.delete(req.sessionToken);
    recordAudit('logout', req);
    res.setHeader('Set-Cookie', 'scs_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
    res.json({ success: true });
});

app.post('/api/auth/change-pin', requireEmployee, async (req, res) => {
    const { currentPin, newPin } = req.body || {};
    if (!validRolePin(newPin, req.employee.role)) return res.status(400).json({ success: false, message: req.employee.role === 'cashier' ? 'PIN musi mieć 4–8 cyfr.' : 'PIN administratora lub kierownika musi mieć 6–8 cyfr.' });
    const employees = await readJson('employees.json');
    const employee = employees.find(item => item.id === req.employee.id && item.active !== false);
    if (!employee || !pinMatches(employee, currentPin)) return res.status(401).json({ success: false, message: 'Obecny PIN jest nieprawidłowy.' });
    if (employees.some(item => item.id !== employee.id && item.active !== false && pinMatches(item, newPin))) return res.status(409).json({ success: false, message: 'Ten PIN jest już używany.' });
    employee.pinHash = pinHash(newPin);
    delete employee.pin;
    employee.mustChangePin = false;
    if (!await writeJson('employees.json', employees)) return res.status(500).json({ success: false, message: 'Nie udało się zapisać nowego PIN-u.' });
    for (const [token, session] of sessions) if (session.employee.id === employee.id) sessions.delete(token);
    issueSession(employee, res, req);
    await recordAudit('employee_pin_changed', req, { employeeId: employee.id });
    res.json({ success: true });
});

// Jednorazowa autoryzacja PIN-em pracownika — dla operacji wymagających nadzoru
// (pomoc klienta, zmiana ilości lub usunięcie pozycji w koszyku). HUB-350 / HUB-351.
app.post('/api/authorize', async (req, res) => {
    if (!checkPinAttempt(req, res)) return;
    const { pin, action } = req.body || {};
    if (typeof pin !== 'string' || !pin) return res.status(400).json({ success: false, message: 'Podaj PIN pracownika.' });
    const employee = await findEmployeeByPin(pin);
    if (!employee) return res.status(401).json({ success: false, message: 'Nieprawidłowy PIN pracownika.' });
    clearPinAttempts(req);
    await recordAudit('staff_authorized', req, { action: String(action || ''), employeeId: employee.id, employeeName: employee.name });
    res.json({ success: true, employee: { id: employee.id, name: employee.name, role: employee.role }, action: String(action || '') });
});

app.post('/api/age-check', async (req, res) => {
    if (!checkPinAttempt(req, res)) return;
    const { pin, barcode } = req.body || {};
    const posId = getPosId(req);
    if (!posId || typeof barcode !== 'string') return res.status(400).json({ success: false, message: 'Nieprawidłowe dane stanowiska lub produktu.' });
    const [employee, products] = await Promise.all([findEmployeeByPin(pin), readJson('products.json')]);
    if (!employee) return res.status(401).json({ success: false, message: 'Nieprawidłowy PIN pracownika.' });
    const product = products.find(item => item.barcode === barcode);
    if (!product || !Number(product.minimumAge)) return res.status(400).json({ success: false, message: 'Ten produkt nie wymaga kontroli wieku.' });
    clearPinAttempts(req);
    const approvalId = crypto.randomUUID();
    const approval = { id: approvalId, storeId: STORE_ID, posId, barcode, employeeId: employee.id, employeeName: employee.name, minimumAge: Number(product.minimumAge), approvedAt: new Date().toISOString(), used: false };
    ageApprovals.set(approvalId, approval);
    const saved = await mutateJson('ageApprovals.json', current => [...(Array.isArray(current) ? current : []), approval]);
    if (!saved) {
        ageApprovals.delete(approvalId);
        return res.status(500).json({ success: false, message: 'Nie udało się zapisać potwierdzenia wieku.' });
    }
    await recordAudit('age_approved', req, { barcode, employeeId: employee.id, minimumAge: approval.minimumAge });
    res.json({ success: true, approvalId, employeeName: employee.name });
});

// --- PRODUCTS ---
app.get('/api/products', async (req, res) => {
    const [products, promotions, settings] = await Promise.all([readJson('products.json'), readJson('promotions.json'), readJson('settings.json')]);
    const defaultVat = configuredDefaultVat(settings);
    res.json(products.map(product => {
        const promotion = promotions.find(item => item.barcode === product.barcode);
        return {
            ...product,
            vatRate: Number.isFinite(Number(product.vatRate)) ? Number(product.vatRate) : defaultVat,
            ...(promotion ? { promotionPrice: promotion.newPrice, cardOnly: Boolean(promotion.cardOnly) } : {})
        };
    }));
});
app.post('/api/products', requireAdmin, async (req, res) => {
    let products = await readJson('products.json');
    const settings = await readJson('settings.json');
    const product = { ...req.body, minimumAge: req.body.minimumAge ? Number(req.body.minimumAge) : null, vatRate: Number(req.body.vatRate ?? configuredDefaultVat(settings)) };
    if (typeof product.barcode !== 'string' || !/^[A-Za-z0-9._-]{1,32}$/.test(product.barcode) || typeof product.name !== 'string' || !product.name.trim() || product.name.length > 120 || !Number.isFinite(Number(product.price)) || Number(product.price) < 0 || typeof product.category !== 'string' || product.category.length > 60) {
        return res.status(400).json({ success: false, message: 'Sprawdź kod, nazwę, cenę i kategorię produktu.' });
    }
    product.name = product.name.trim();
    product.price = Number(product.price);
    if (![0, 5, 8, 23].includes(product.vatRate)) return res.status(400).json({ success: false, message: 'Wybierz stawkę VAT: 23%, 8%, 5% lub 0%.' });
    if (product.minimumAge && (!Number.isInteger(product.minimumAge) || product.minimumAge < 18 || product.minimumAge > 99)) return res.status(400).json({ success: false, message: 'Nieprawidłowe ograniczenie wieku.' });
    const existing = products.findIndex(p => p.barcode === product.barcode);
    if (existing > -1) products[existing] = product; else products.push(product);
    await writeJson('products.json', products);
    await recordAudit('product_saved', req, { barcode: product.barcode });
    res.json({ success: true });
});

// --- CATEGORIES ---
function defaultCategoryIcon(name) {
    const key = String(name || '').toLowerCase();
    if (key.includes('pieczyw')) return '🥖';
    if (key.includes('owoc')) return '🍎';
    if (key.includes('warzyw')) return '🥕';
    if (key.includes('napoj') || key.includes('napój')) return '🥤';
    if (key.includes('nabiał')) return '🧀';
    if (key.includes('książ') || key.includes('ksiaz')) return '📚';
    if (key.includes('mięs') || key.includes('mies')) return '🥩';
    if (key.includes('słodycz') || key.includes('slodycz')) return '🍫';
    return '📦';
}

async function getMergedCategories() {
    const [rawCats, rawProducts] = await Promise.all([readJson('categories.json'), readJson('products.json')]);
    const saved = Array.isArray(rawCats) ? rawCats : [];
    const products = Array.isArray(rawProducts) ? rawProducts : [];
    const byKey = new Map();
    for (const c of saved) {
        const name = String(c?.name || '').trim();
        if (!name) continue;
        byKey.set(name.toLowerCase(), {
            name,
            icon: String(c?.icon || '').trim() || defaultCategoryIcon(name),
            sortOrder: Number.isFinite(Number(c?.sortOrder)) ? Number(c.sortOrder) : 100
        });
    }
    for (const p of products) {
        const name = String(p?.category || '').trim();
        if (!name) continue;
        const key = name.toLowerCase();
        const existing = byKey.get(key);
        if (existing) {
            existing.productCount = (existing.productCount || 0) + 1;
        } else {
            byKey.set(key, { name, icon: defaultCategoryIcon(name), sortOrder: 100, productCount: 1 });
        }
    }
    return [...byKey.values()]
        .map(c => ({ ...c, productCount: c.productCount || 0 }))
        .sort((a, b) => (a.sortOrder - b.sortOrder) || a.name.localeCompare(b.name, 'pl'));
}

app.get('/api/categories', async (req, res) => {
    res.json({ success: true, data: await getMergedCategories() });
});

app.post('/api/categories', requireAdmin, async (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 60);
    const icon = String(req.body?.icon || '').trim().slice(0, 12) || defaultCategoryIcon(name);
    const sortOrder = Number.isFinite(Number(req.body?.sortOrder)) ? Number(req.body.sortOrder) : 100;
    if (!name) return res.status(400).json({ success: false, message: 'Podaj nazwę kategorii.' });
    const rawCats = await readJson('categories.json');
    const cats = Array.isArray(rawCats) ? rawCats : [];
    const idx = cats.findIndex(c => String(c?.name || '').toLowerCase() === name.toLowerCase());
    const entry = { name, icon, sortOrder };
    if (idx > -1) cats[idx] = entry;
    else cats.push(entry);
    await writeJson('categories.json', cats);
    await recordAudit('category_saved', req, { name });
    res.json({ success: true, data: entry });
});

app.put('/api/categories/:name', requireAdmin, async (req, res) => {
    const oldName = String(req.params.name || '').trim();
    const newName = String(req.body?.name || oldName).trim().slice(0, 60);
    if (!oldName || !newName) return res.status(400).json({ success: false, message: 'Podaj nazwę kategorii.' });
    const icon = String(req.body?.icon || '').trim().slice(0, 12) || defaultCategoryIcon(newName);
    const sortOrder = Number.isFinite(Number(req.body?.sortOrder)) ? Number(req.body.sortOrder) : 100;
    const rawCats = await readJson('categories.json');
    const cats = Array.isArray(rawCats) ? rawCats : [];
    const filtered = cats.filter(c => String(c?.name || '').toLowerCase() !== oldName.toLowerCase() && String(c?.name || '').toLowerCase() !== newName.toLowerCase());
    filtered.push({ name: newName, icon, sortOrder });
    await writeJson('categories.json', filtered);

    if (oldName.toLowerCase() !== newName.toLowerCase()) {
        const products = await readJson('products.json');
        if (Array.isArray(products)) {
            let changed = false;
            for (const p of products) {
                if (String(p.category || '').trim().toLowerCase() === oldName.toLowerCase()) {
                    p.category = newName;
                    changed = true;
                }
            }
            if (changed) await writeJson('products.json', products);
        }
    }
    await recordAudit('category_updated', req, { oldName, newName });
    res.json({ success: true, data: { name: newName, icon, sortOrder } });
});

app.delete('/api/categories/:name', requireAdmin, async (req, res) => {
    const targetName = String(req.params.name || '').trim();
    if (!targetName) return res.status(400).json({ success: false, message: 'Nieprawidłowa nazwa kategorii.' });
    const rawCats = await readJson('categories.json');
    const cats = (Array.isArray(rawCats) ? rawCats : []).filter(c => String(c?.name || '').toLowerCase() !== targetName.toLowerCase());
    await writeJson('categories.json', cats);
    const products = await readJson('products.json');
    if (Array.isArray(products)) {
        let changed = false;
        for (const p of products) {
            if (String(p.category || '').trim().toLowerCase() === targetName.toLowerCase()) {
                p.category = 'Inne';
                changed = true;
            }
        }
        if (changed) await writeJson('products.json', products);
    }
    await recordAudit('category_deleted', req, { name: targetName });
    res.json({ success: true });
});
app.post('/api/products/import', requireAdmin, async (req, res) => {
    const incoming = Array.isArray(req.body?.products) ? req.body.products : [];
    if (!incoming.length) return res.status(400).json({ success: false, message: 'Brak produktów do zaimportowania.' });
    if (incoming.length > 1000) return res.status(400).json({ success: false, message: 'Maksymalnie 1000 produktów w jednym imporcie.' });
    let products = await readJson('products.json');
    if (!Array.isArray(products)) products = [];
    const settings = await readJson('settings.json');
    const defaultVat = configuredDefaultVat(settings);
    let imported = 0;
    let skipped = 0;
    for (const raw of incoming) {
        const barcode = String(raw?.barcode || '').trim();
        const name = String(raw?.name || '').trim();
        const price = Number(raw?.price);
        const category = String(raw?.category || 'Inne').trim().slice(0, 60) || 'Inne';
        const vatRate = Number(raw?.vatRate ?? defaultVat);
        const unit = String(raw?.unit || 'szt.').trim().slice(0, 16) || 'szt.';
        const weight = Boolean(raw?.weight);
        const minimumAge = raw?.minimumAge ? Number(raw.minimumAge) : null;
        if (!/^[A-Za-z0-9._-]{1,32}$/.test(barcode) || !name || name.length > 120 || !Number.isFinite(price) || price < 0 || ![0, 5, 8, 23].includes(vatRate)) {
            skipped += 1;
            continue;
        }
        const entry = {
            barcode,
            name,
            price: Math.round(price * 100) / 100,
            vatRate,
            category,
            unit,
            weight,
            minimumAge: minimumAge && Number.isInteger(minimumAge) && minimumAge >= 18 && minimumAge <= 99 ? minimumAge : null,
            image: typeof raw?.image === 'string' ? raw.image : ''
        };
        const idx = products.findIndex(p => p.barcode === barcode);
        if (idx > -1) products[idx] = { ...products[idx], ...entry };
        else products.push(entry);
        imported += 1;
    }
    if (!imported) return res.status(400).json({ success: false, message: 'Żaden wiersz nie przeszedł walidacji.' });
    await writeJson('products.json', products);
    await recordAudit('products_imported', req, { imported, skipped });
    res.json({ success: true, imported, skipped });
});
app.put('/api/products/:barcode', requireAdmin, async (req, res) => {
    const products = await readJson('products.json');
    const index = products.findIndex(product => product.barcode === req.params.barcode);
    if (index === -1) return res.status(404).json({ success: false, message: 'Nie znaleziono produktu.' });
    const current = products[index];
    const settings = await readJson('settings.json');
    const body = req.body || {};
    const price = Number(body.price ?? current.price);
    const vatRate = Number(body.vatRate ?? current.vatRate ?? configuredDefaultVat(settings));
    if (!Number.isFinite(price) || price < 0) return res.status(400).json({ success: false, message: 'Podaj poprawną cenę.' });
    if (![0, 5, 8, 23].includes(vatRate)) return res.status(400).json({ success: false, message: 'Wybierz stawkę VAT: 23%, 8%, 5% lub 0%.' });
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : current.name;
    if (name.length > 120) return res.status(400).json({ success: false, message: 'Nazwa produktu jest za długa.' });
    const category = typeof body.category === 'string' && body.category.trim() ? body.category.trim() : current.category;
    if (category.length > 60) return res.status(400).json({ success: false, message: 'Nazwa kategorii jest za długa.' });
    const unit = typeof body.unit === 'string' && body.unit.trim() ? body.unit.trim() : (current.unit || 'szt.');
    const minimumAge = body.minimumAge === '' || body.minimumAge === undefined || body.minimumAge === null
        ? null
        : Number(body.minimumAge);
    if (minimumAge !== null && (!Number.isInteger(minimumAge) || minimumAge < 18 || minimumAge > 99)) {
        return res.status(400).json({ success: false, message: 'Nieprawidłowe ograniczenie wieku.' });
    }
    products[index] = {
        ...current,
        name,
        price,
        vatRate,
        category,
        unit,
        minimumAge,
        weight: body.weight === undefined ? current.weight : Boolean(body.weight)
    };
    await writeJson('products.json', products);
    await recordAudit('product_updated', req, { barcode: req.params.barcode });
    res.json({ success: true, product: products[index] });
});
app.delete('/api/products/:barcode', requireAdmin, async (req, res) => {
    let products = await readJson('products.json');
    await writeJson('products.json', products.filter(p => p.barcode !== req.params.barcode));
    res.json({ success: true });
});

// --- BANNER & LOGO UPLOAD ---
// Jednostka reklamowa (HUB-348): grafika z własną konfiguracją — miejsce
// wyświetlania (ekran powitalny / pasek POS / dół paragonu), nazwa, link
// oraz skala dopasowana do dostępnej przestrzeni.
const BANNER_PLACEMENTS = ['top', 'start', 'receipt', 'terminal'];
function normalizeBanner(raw) {
    const banner = raw && typeof raw === 'object' ? raw : {};
    return {
        id: banner.id,
        path: typeof banner.path === 'string' ? banner.path : '',
        label: typeof banner.label === 'string' ? banner.label.slice(0, 80) : '',
        placement: BANNER_PLACEMENTS.includes(banner.placement) ? banner.placement : 'top',
        link: typeof banner.link === 'string' && /^https?:\/\//i.test(banner.link) ? banner.link.slice(0, 300) : '',
        scale: Math.min(200, Math.max(50, Number(banner.scale) || 100))
    };
}
app.post('/api/upload-product-image', requireAdmin, upload.single('image'), (req, res) => res.json({ success: true, imagePath: '/src/images/' + req.file.filename }));
app.post('/api/upload-logo', requireAdmin, upload.single('logo'), (req, res) => res.json({ success: true, logoPath: '/media/' + req.file.filename }));
app.get('/api/banners', async (req, res) => {
    const banners = await readJson('banners.json');
    res.json((Array.isArray(banners) ? banners : []).map(normalizeBanner));
});
app.post('/api/upload-banner', requireAdmin, parseBannerUpload, async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, message: 'Wybierz baner PNG, JPG lub WebP.' });
    let banners = await readJson('banners.json');
    if (!Array.isArray(banners)) banners = [];
    const b = normalizeBanner({
        id: Date.now(),
        path: '/src/banners/' + req.file.filename,
        label: req.body?.label,
        placement: req.body?.placement,
        link: req.body?.link,
        scale: req.body?.scale
    });
    banners.push(b);
    await writeJson('banners.json', banners);
    res.json({ success: true, banner: b });
});
app.patch('/api/banners/:id', requireAdmin, async (req, res) => {
    const banners = await readJson('banners.json');
    const list = Array.isArray(banners) ? banners : [];
    const index = list.findIndex(item => String(item.id) === String(req.params.id));
    if (index < 0) return res.status(404).json({ success: false, message: 'Nie znaleziono jednostki reklamowej.' });
    list[index] = normalizeBanner({ ...list[index], ...req.body, id: list[index].id, path: list[index].path });
    await writeJson('banners.json', list);
    res.json({ success: true, banner: list[index] });
});
app.delete('/api/banners/:id', requireAdmin, async (req, res) => {
    let banners = await readJson('banners.json');
    await writeJson('banners.json', banners.filter(b => b.id != req.params.id));
    res.json({ success: true });
});

// --- PROMOS & CARDS ---
app.get('/api/promotions', async (req, res) => res.json(await readJson('promotions.json')));
app.post('/api/promotions', requireAdmin, async (req, res) => {
    let promos = await readJson('promotions.json');
    const idx = promos.findIndex(p => p.barcode === req.body.barcode);
    if (idx > -1) promos[idx] = req.body; else promos.push(req.body);
    await writeJson('promotions.json', promos);
    res.json({ success: true });
});
app.put('/api/promotions/:barcode', requireAdmin, async (req, res) => {
    const promos = await readJson('promotions.json');
    const index = promos.findIndex(promo => promo.barcode === req.params.barcode);
    if (index === -1) return res.status(404).json({ success: false, message: 'Nie znaleziono promocji.' });
    const body = req.body || {};
    const newPrice = Number(body.newPrice ?? promos[index].newPrice);
    if (!Number.isFinite(newPrice) || newPrice < 0) return res.status(400).json({ success: false, message: 'Podaj poprawną cenę promocyjną.' });
    promos[index] = {
        ...promos[index],
        newPrice,
        cardOnly: body.cardOnly === undefined ? Boolean(promos[index].cardOnly) : Boolean(body.cardOnly)
    };
    await writeJson('promotions.json', promos);
    await recordAudit('promotion_updated', req, { barcode: req.params.barcode });
    res.json({ success: true, promotion: promos[index] });
});
app.delete('/api/promotions/:barcode', requireAdmin, async (req, res) => {
    let promos = await readJson('promotions.json');
    await writeJson('promotions.json', promos.filter(p => p.barcode !== req.params.barcode));
    res.json({ success: true });
});
function normalizeLoyaltyCards(cards) {
    if (!Array.isArray(cards)) return [];
    return cards.map(card => (typeof card === 'string'
        ? { code: card, label: '', active: true, points: 0, notes: '', createdAt: null }
        : {
            code: String(card.code || ''),
            label: String(card.label || ''),
            active: card.active !== false,
            points: Number.isFinite(Number(card.points)) ? Math.max(0, Math.round(Number(card.points))) : 0,
            notes: String(card.notes || ''),
            createdAt: card.createdAt || null
        }));
}
app.get('/api/loyalty-cards', async (req, res) => res.json(normalizeLoyaltyCards(await readJson('loyaltyCards.json'))));
app.post('/api/loyalty-cards', requireAdmin, async (req, res) => {
    const cards = normalizeLoyaltyCards(await readJson('loyaltyCards.json'));
    const barcode = req.body?.barcode;
    if (typeof barcode !== 'string' || !/^[A-Za-z0-9._-]{1,32}$/.test(barcode)) return res.status(400).json({ success: false, message: 'Nieprawidłowy kod karty.' });
    const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 60) : '';
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim().slice(0, 200) : '';
    const active = req.body?.active !== false;
    const points = Number.isFinite(Number(req.body?.points)) ? Math.max(0, Math.round(Number(req.body.points))) : 0;
    const index = cards.findIndex(card => card.code === barcode);
    if (index > -1) {
        cards[index] = {
            ...cards[index],
            code: barcode,
            label,
            active: req.body?.active === undefined ? cards[index].active : active,
            points: req.body?.points === undefined ? cards[index].points : points,
            notes: req.body?.notes === undefined ? cards[index].notes : notes
        };
    } else {
        cards.push({ code: barcode, label, active, points, notes, createdAt: new Date().toISOString() });
    }
    await writeJson('loyaltyCards.json', cards);
    res.json({ success: true, card: cards.find(card => card.code === barcode) });
});
app.put('/api/loyalty-cards/:barcode', requireAdmin, async (req, res) => {
    const cards = normalizeLoyaltyCards(await readJson('loyaltyCards.json'));
    const index = cards.findIndex(card => card.code === req.params.barcode);
    if (index === -1) return res.status(404).json({ success: false, message: 'Nie znaleziono karty.' });
    cards[index] = {
        ...cards[index],
        code: cards[index].code,
        label: typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 60) : cards[index].label,
        active: req.body?.active === undefined ? cards[index].active : Boolean(req.body.active),
        points: req.body?.points === undefined
            ? cards[index].points
            : (Number.isFinite(Number(req.body.points)) ? Math.max(0, Math.round(Number(req.body.points))) : cards[index].points),
        notes: typeof req.body?.notes === 'string' ? req.body.notes.trim().slice(0, 200) : cards[index].notes
    };
    await writeJson('loyaltyCards.json', cards);
    res.json({ success: true, card: cards[index] });
});
app.delete('/api/loyalty-cards/:barcode', requireAdmin, async (req, res) => {
    const cards = normalizeLoyaltyCards(await readJson('loyaltyCards.json'));
    await writeJson('loyaltyCards.json', cards.filter(card => card.code !== req.params.barcode));
    res.json({ success: true });
});
app.post('/api/loyalty-cards/:barcode/reset-pin', requireAdmin, async (req, res) => {
    const cardCode = String(req.params.barcode || '').trim();
    const cards = normalizeLoyaltyCards(await readJson('loyaltyCards.json'));
    const card = cards.find(c => c.code === cardCode);
    if (!card) return res.status(404).json({ success: false, message: 'Nie znaleziono karty.' });

    const mode = ['manual', 'generate', 'clear'].includes(req.body?.mode) ? req.body.mode : 'clear';
    const rawAccounts = await readJson('customerAccounts.json');
    const list = Array.isArray(rawAccounts) ? rawAccounts : [];

    if (mode === 'clear') {
        await writeJson('customerAccounts.json', list.filter(acc => acc.cardCode !== cardCode));
        await recordAudit('customer_pin_reset', req, { cardCode, mode });
        return res.json({ success: true, mode });
    }

    const newPin = mode === 'generate'
        ? String(crypto.randomInt(100000, 999999))
        : String(req.body?.pin || '').trim();
    if (!/^\d{4,8}$/.test(newPin)) {
        return res.status(400).json({ success: false, message: 'PIN musi mieć 4–8 cyfr.' });
    }
    const idx = list.findIndex(acc => acc.cardCode === cardCode);
    const updated = {
        cardCode,
        name: (idx > -1 ? list[idx].name : '') || card.label || 'Klient',
        pinHash: pinHash(newPin),
        createdAt: idx > -1 ? list[idx].createdAt : new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };
    if (idx > -1) list[idx] = updated;
    else list.push(updated);
    await writeJson('customerAccounts.json', list);
    await recordAudit('customer_pin_set', req, { cardCode, mode });
    res.json({ success: true, mode, pin: newPin });
});

// --- CUSTOMER PORTAL API (wtyczka customer-portal) ---
const customerSessions = new Map();
const CUSTOMER_SESSION_COOKIE = 'scs_customer_session';

async function isPluginEnabled(pluginId) {
    const state = await readPluginState();
    const installedDir = path.join(PLUGIN_INSTALLED_DIR, pluginId);
    try { await fs.access(path.join(installedDir, 'manifest.json')); } catch { return false; }
    return state[pluginId]?.enabled === true;
}

async function requireCustomerPlugin(req, res, next) {
    if (!await isPluginEnabled('customer-portal')) {
        return res.status(404).json({ success: false, message: 'Portal klienta nie jest zainstalowany lub włączony.' });
    }
    next();
}

function requireCustomer(req, res, next) {
    const token = parseCookies(req.headers.cookie)[CUSTOMER_SESSION_COOKIE];
    const session = token && customerSessions.get(token);
    if (!session || session.expiresAt <= Date.now()) {
        if (token) customerSessions.delete(token);
        return res.status(401).json({ success: false, message: 'Zaloguj się Kartą Klienta.' });
    }
    session.expiresAt = Date.now() + 24 * 60 * 60 * 1000;
    req.customer = session;
    req.customerSessionToken = token;
    next();
}

function setCustomerSessionCookie(res, token) {
    res.setHeader('Set-Cookie', `${CUSTOMER_SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/`);
}

async function isCustomerSelfRegistrationAllowed() {
    const state = await readPluginState();
    return state['customer-portal']?.config?.allowSelfRegistration !== false;
}

app.get('/api/customer/config', requireCustomerPlugin, async (req, res) => {
    res.json({ success: true, allowSelfRegistration: await isCustomerSelfRegistrationAllowed() });
});

app.post('/api/customer/register', requireCustomerPlugin, async (req, res) => {
    if (!await isCustomerSelfRegistrationAllowed()) {
        return res.status(403).json({ success: false, message: 'Samodzielna rejestracja PIN-u jest wyłączona — poproś obsługę sklepu o ustawienie PIN-u.' });
    }
    const cardCode = String(req.body?.cardCode || '').trim();
    const pin = String(req.body?.pin || '').trim();
    const name = String(req.body?.name || '').trim().slice(0, 60);
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(cardCode) || !/^\d{4,8}$/.test(pin)) {
        return res.status(400).json({ success: false, message: 'Podaj poprawny numer Karty Klienta oraz PIN (4–8 cyfr).' });
    }
    const cards = normalizeLoyaltyCards(await readJson('loyaltyCards.json'));
    const card = cards.find(c => c.code === cardCode);
    if (!card) return res.status(404).json({ success: false, message: 'Nie znaleziono takiej Karty Klienta w sklepie.' });
    if (card.active === false) return res.status(403).json({ success: false, message: 'Ta Karta Klienta została zablokowana przez obsługę sklepu.' });
    const accounts = await readJson('customerAccounts.json');
    const list = Array.isArray(accounts) ? accounts : [];
    if (list.some(acc => acc.cardCode === cardCode)) {
        return res.status(409).json({ success: false, message: 'Konto dla tej karty już istnieje — zaloguj się.' });
    }
    const account = {
        cardCode,
        name: name || card.label || 'Klient',
        pinHash: pinHash(pin),
        createdAt: new Date().toISOString()
    };
    list.push(account);
    await writeJson('customerAccounts.json', list);
    const token = crypto.randomBytes(24).toString('hex');
    customerSessions.set(token, { cardCode: account.cardCode, name: account.name, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
    setCustomerSessionCookie(res, token);
    res.json({ success: true, customer: { cardCode: account.cardCode, name: account.name } });
});

app.post('/api/customer/login', requireCustomerPlugin, async (req, res) => {
    const cardCode = String(req.body?.cardCode || '').trim();
    const pin = String(req.body?.pin || '').trim();
    if (!cardCode || !pin) return res.status(400).json({ success: false, message: 'Podaj numer karty i PIN.' });
    const accounts = await readJson('customerAccounts.json');
    const account = (Array.isArray(accounts) ? accounts : []).find(acc => acc.cardCode === cardCode);
    if (!account || !pinMatches(account, pin)) {
        return res.status(401).json({ success: false, message: 'Nieprawidłowy numer karty lub PIN.' });
    }
    const cards = normalizeLoyaltyCards(await readJson('loyaltyCards.json'));
    const card = cards.find(c => c.code === cardCode);
    if (card && card.active === false) {
        return res.status(403).json({ success: false, message: 'Ta Karta Klienta została zablokowana przez obsługę sklepu.' });
    }
    const token = crypto.randomBytes(24).toString('hex');
    customerSessions.set(token, { cardCode: account.cardCode, name: account.name, expiresAt: Date.now() + 24 * 60 * 60 * 1000 });
    setCustomerSessionCookie(res, token);
    res.json({ success: true, customer: { cardCode: account.cardCode, name: account.name } });
});

app.post('/api/customer/logout', (req, res) => {
    const token = parseCookies(req.headers.cookie)[CUSTOMER_SESSION_COOKIE];
    if (token) customerSessions.delete(token);
    res.setHeader('Set-Cookie', `${CUSTOMER_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.json({ success: true });
});

app.get('/api/customer/me', requireCustomerPlugin, requireCustomer, async (req, res) => {
    const transactions = await readJson('transactions.json');
    const own = (Array.isArray(transactions) ? transactions : []).filter(t => t.loyaltyCardCode === req.customer.cardCode);
    const totalSpent = own.reduce((sum, t) => sum + Number(t.total || 0), 0);
    const totalSavings = own.reduce((sum, t) => sum + Number(t.savings || 0), 0);
    const settings = await readJson('settings.json');
    res.json({
        success: true,
        customer: {
            cardCode: req.customer.cardCode,
            name: req.customer.name,
            storeName: settings?.storeName || 'Sklep',
            receiptCount: own.length,
            totalSpent: Math.round(totalSpent * 100) / 100,
            totalSavings: Math.round(totalSavings * 100) / 100
        }
    });
});

app.get('/api/customer/receipts', requireCustomerPlugin, requireCustomer, async (req, res) => {
    const transactions = await readJson('transactions.json');
    const own = (Array.isArray(transactions) ? transactions : [])
        .filter(t => t.loyaltyCardCode === req.customer.cardCode)
        .sort((a, b) => new Date(b.date) - new Date(a.date));
    res.json({ success: true, data: own });
});

app.get('/api/customer/receipts/:id', requireCustomerPlugin, requireCustomer, async (req, res) => {
    const transactions = await readJson('transactions.json');
    const tx = (Array.isArray(transactions) ? transactions : [])
        .find(t => String(t.id) === String(req.params.id) && t.loyaltyCardCode === req.customer.cardCode);
    if (!tx) return res.status(404).json({ success: false, message: 'Nie znaleziono e-paragonu.' });
    res.json({ success: true, data: tx });
});

app.get('/klient', requireCustomerPlugin, async (req, res) => {
    await serveFile(res, path.join(PLUGIN_INSTALLED_DIR, 'customer-portal', 'public', 'index.html'), 'text/html');
});

// --- PLUGIN CATALOG ---
// Katalog wtyżek: manifesty w plugins/<id>/manifest.json, stan instalacji w plugins.json,
// zainstalowane pliki w DATA_DIR/plugins/<id>. Manifest określa uprawnienia, minimalną
// wersję aplikacji, pliki (z sumami kontrolnymi) oraz schemat konfiguracji.
const PLUGIN_CATALOG_DIR = path.join(__dirname, 'plugins');
const PLUGIN_STATE_FILE = 'plugins.json';
const PLUGIN_INSTALLED_DIR = path.join(DATA_DIR, 'plugins');
const DEFAULT_PLUGIN_REGISTRY_URL = process.env.PLUGIN_REGISTRY_URL || 'https://raw.githubusercontent.com/HubsysPL/SelfCheckoutPlugins/main/registry.json';
const ALLOWED_PLUGIN_PERMISSIONS = [
    'settings:read', 'settings:write',
    'transaction:read', 'transaction:write',
    'employees:read', 'media:write',
    'loyalty:read', 'receipts:read', 'customer:auth', 'routes:register'
];
let remoteRegistryCache = { fetchedAt: 0, url: '', plugins: [], offline: false };
const pluginZipUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 },
    fileFilter: (req, file, cb) => cb(null, /\.zip$/i.test(file.originalname || ''))
});

function compareVersions(left, right) {
    const a = String(left || '0').split('.').map(Number);
    const b = String(right || '0').split('.').map(Number);
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
        const diff = (a[index] || 0) - (b[index] || 0);
        if (diff !== 0) return diff > 0 ? 1 : -1;
    }
    return 0;
}

async function readPluginState() {
    const state = await readJson(PLUGIN_STATE_FILE);
    return state && typeof state === 'object' && !Array.isArray(state) ? state : {};
}

async function readPluginManifest(pluginId) {
    for (const baseDir of [PLUGIN_CATALOG_DIR, PLUGIN_INSTALLED_DIR]) {
        const file = path.join(baseDir, pluginId, 'manifest.json');
        try {
            const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
            if (manifest && typeof manifest === 'object') return manifest;
        } catch (error) {}
    }
    return null;
}

async function fetchRemotePluginRegistry(force = false) {
    const settings = await readJson('settings.json');
    const url = String(settings?.pluginRegistryUrl || DEFAULT_PLUGIN_REGISTRY_URL).trim();
    if (!url || !/^https?:\/\//i.test(url)) return { url: '', plugins: [], offline: true };
    if (!force && remoteRegistryCache.url === url && (Date.now() - remoteRegistryCache.fetchedAt) < 5 * 60_000) {
        return remoteRegistryCache;
    }
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3500);
        const res = await fetch(url, { signal: controller.signal, headers: { 'Accept': 'application/json' } });
        clearTimeout(timer);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const plugins = Array.isArray(data?.plugins) ? data.plugins : [];
        remoteRegistryCache = { fetchedAt: Date.now(), url, plugins, offline: false };
        return remoteRegistryCache;
    } catch (error) {
        remoteRegistryCache = { fetchedAt: Date.now(), url, plugins: [], offline: true };
        return remoteRegistryCache;
    }
}

function normalizePluginScreenshots(pluginId, raw) {
    if (!Array.isArray(raw)) return [];
    return raw.map(item => {
        const entry = typeof item === 'string' ? { url: item, caption: '' } : (item && typeof item === 'object' ? item : null);
        if (!entry) return null;
        const rawUrl = String(entry.url || entry.src || '').trim();
        if (!rawUrl) return null;
        let url = '';
        if (/^https?:\/\//i.test(rawUrl) || rawUrl.startsWith('/')) {
            url = rawUrl;
        } else {
            const clean = rawUrl.replace(/^\.?\//, '');
            if (!clean || clean.includes('..') || clean.includes('\\')) return null;
            url = `/api/plugins/${encodeURIComponent(pluginId)}/assets/${clean}`;
        }
        return { url, caption: String(entry.caption || entry.title || '').trim() };
    }).filter(Boolean);
}

async function listPluginCatalog(forceRegistry = false) {
    const state = await readPluginState();
    const byId = new Map();

    // 1. Wtyczki lokalne (w katalogu aplikacji plugins/) oraz już zainstalowane (DATA_DIR/plugins/)
    for (const baseDir of [PLUGIN_CATALOG_DIR, PLUGIN_INSTALLED_DIR]) {
        let entries = [];
        try { entries = await fs.readdir(baseDir, { withFileTypes: true }); } catch { entries = []; }
        for (const entry of entries.filter(item => item.isDirectory())) {
            const manifest = await readPluginManifest(entry.name);
            if (!manifest || !manifest.id || byId.has(manifest.id)) continue;
            byId.set(manifest.id, { manifest, source: baseDir === PLUGIN_CATALOG_DIR ? 'local' : 'installed' });
        }
    }

    // 2. Wtyczki ze zdalnego rejestru (registry.json)
    const registry = await fetchRemotePluginRegistry(forceRegistry);
    for (const remoteItem of registry.plugins) {
        if (!remoteItem || !remoteItem.id) continue;
        const existing = byId.get(remoteItem.id);
        if (existing) {
            existing.remote = remoteItem;
        } else {
            byId.set(remoteItem.id, { manifest: remoteItem, remote: remoteItem, source: 'remote' });
        }
    }

    const catalog = [];
    for (const { manifest, remote, source } of byId.values()) {
        const pluginState = state[manifest.id] || {};
        const installedDir = path.join(PLUGIN_INSTALLED_DIR, manifest.id);
        let installed = false;
        let installedManifest = null;
        try {
            installedManifest = JSON.parse(await fs.readFile(path.join(installedDir, 'manifest.json'), 'utf8'));
            installed = Boolean(installedManifest);
        } catch { installed = false; }
        const effective = installedManifest || manifest;
        const latestVersion = remote?.version || manifest.version || '0.0.0';
        const currentVersion = effective.version || '0.0.0';
        catalog.push({
            id: effective.id,
            name: effective.name || effective.id,
            version: currentVersion,
            latestVersion,
            updateAvailable: Boolean(installed && remote && compareVersions(latestVersion, currentVersion) > 0),
            description: effective.description || '',
            author: effective.author || '',
            license: effective.license || '',
            entry: effective.entry || '',
            launchUrl: typeof effective.launchUrl === 'string' && effective.launchUrl.startsWith('/') ? effective.launchUrl : '',
            minAppVersion: effective.minAppVersion || '0.0.0',
            permissions: Array.isArray(effective.permissions) ? effective.permissions : [],
            screenshots: normalizePluginScreenshots(effective.id, Array.isArray(effective.screenshots) ? effective.screenshots : (Array.isArray(remote?.screenshots) ? remote.screenshots : [])),
            configSchema: effective.config && typeof effective.config === 'object' ? effective.config : {},
            files: effective.files && typeof effective.files === 'object' ? effective.files : {},
            bundled: effective.bundled === true,
            remote: source === 'remote' || Boolean(remote),
            verified: Boolean(remote?.verified || effective.bundled),
            downloadUrl: remote?.downloadUrl || '',
            defaultEnabled: effective.defaultEnabled === true,
            compatible: compareVersions(VERSION, effective.minAppVersion || '0.0.0') >= 0,
            installed,
            enabled: pluginState.enabled === true,
            config: Object.fromEntries(
                Object.entries(effective.config && typeof effective.config === 'object' ? effective.config : {})
                    .map(([key, def]) => [key, pluginState.config?.[key] !== undefined ? pluginState.config[key] : def?.default])
                    .concat(Object.entries(pluginState.config && typeof pluginState.config === 'object' ? pluginState.config : {}))
            ),
            installedAt: pluginState.installedAt || null
        });
    }
    return {
        catalog: catalog.sort((a, b) => a.name.localeCompare(b.name, 'pl')),
        registry: { url: registry.url, offline: registry.offline }
    };
}

async function finalizeInstalledPlugin(manifest, targetDir, req, res) {
    for (const [file, expected] of Object.entries(manifest.files || {})) {
        const filePath = path.join(targetDir, file);
        try {
            const digest = `sha256:${crypto.createHash('sha256').update(await fs.readFile(filePath)).digest('hex')}`;
            if (digest !== expected) {
                await fs.rm(targetDir, { recursive: true, force: true });
                return res.status(500).json({ success: false, message: `Weryfikacja pliku ${file} nie powiodła się — wtyczka nie została zainstalowana.` });
            }
        } catch (error) {
            await fs.rm(targetDir, { recursive: true, force: true });
            return res.status(500).json({ success: false, message: `Brak pliku ${file} w paczce wtyczki.` });
        }
    }
    const state = await readPluginState();
    const schema = manifest.config && typeof manifest.config === 'object' ? manifest.config : {};
    const defaultConfig = {};
    for (const [key, def] of Object.entries(schema)) {
        if (def && def.default !== undefined) defaultConfig[key] = def.default;
    }
    state[manifest.id] = {
        enabled: state[manifest.id]?.enabled === true || manifest.defaultEnabled === true,
        installedAt: new Date().toISOString(),
        config: { ...defaultConfig, ...(state[manifest.id]?.config && typeof state[manifest.id].config === 'object' ? state[manifest.id].config : {}) }
    };
    if (!await writeJson(PLUGIN_STATE_FILE, state)) return res.status(500).json({ success: false, message: 'Nie udało się zapisać stanu wtyczek.' });
    await recordAudit('plugin_installed', req, { pluginId: manifest.id, version: manifest.version });
    res.json({ success: true, plugin: manifest.id, version: manifest.version });
}

async function installPluginFromZipBuffer(zipBuffer, expectedSha256, req, res) {
    if (expectedSha256) {
        const actual = `sha256:${crypto.createHash('sha256').update(zipBuffer).digest('hex')}`;
        const normalizedExpected = expectedSha256.startsWith('sha256:') ? expectedSha256 : `sha256:${expectedSha256}`;
        if (actual !== normalizedExpected) {
            return res.status(400).json({ success: false, message: 'Suma kontrolna SHA-256 paczki ZIP nie zgadza się.' });
        }
    }
    let zip;
    try { zip = new AdmZip(zipBuffer); }
    catch { return res.status(400).json({ success: false, message: 'Nieprawidłowe archiwum ZIP.' }); }
    const entries = zip.getEntries().filter(entry => !entry.isDirectory);
    const manifestEntry = entries.find(entry => entry.entryName === 'manifest.json' || /^[^/]+\/manifest\.json$/.test(entry.entryName));
    if (!manifestEntry) return res.status(400).json({ success: false, message: 'Brak pliku manifest.json w paczce ZIP.' });
    const prefix = manifestEntry.entryName.includes('/') ? `${manifestEntry.entryName.split('/')[0]}/` : '';

    let manifest;
    try { manifest = JSON.parse(manifestEntry.getData().toString('utf8')); }
    catch { return res.status(400).json({ success: false, message: 'Plik manifest.json ma nieprawidłowy format JSON.' }); }
    if (!manifest || typeof manifest.id !== 'string' || !/^[a-z0-9-]+$/.test(manifest.id)) {
        return res.status(400).json({ success: false, message: 'Nieprawidłowe ID wtyczki w manifest.json.' });
    }
    const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
    const unknown = permissions.filter(permission => !ALLOWED_PLUGIN_PERMISSIONS.includes(permission));
    if (unknown.length) return res.status(400).json({ success: false, message: `Wtyczka prosi o nieznane uprawnienia: ${unknown.join(', ')}.` });
    if (compareVersions(VERSION, manifest.minAppVersion || '0.0.0') < 0) {
        return res.status(409).json({ success: false, message: `Wtyczka wymaga wersji ${manifest.minAppVersion} albo nowszej (aplikacja: ${VERSION}).` });
    }

    const targetDir = path.resolve(PLUGIN_INSTALLED_DIR, manifest.id);
    await fs.rm(targetDir, { recursive: true, force: true });
    await fs.mkdir(targetDir, { recursive: true });
    try {
        for (const entry of entries) {
            if (prefix && !entry.entryName.startsWith(prefix)) continue;
            const rel = prefix ? entry.entryName.slice(prefix.length) : entry.entryName;
            if (!rel || rel.includes('..') || path.isAbsolute(rel)) {
                await fs.rm(targetDir, { recursive: true, force: true });
                return res.status(400).json({ success: false, message: 'Wykryto niedozwoloną ścieżkę w archiwum ZIP.' });
            }
            const dest = path.resolve(targetDir, rel);
            if (!dest.startsWith(targetDir + path.sep)) {
                await fs.rm(targetDir, { recursive: true, force: true });
                return res.status(400).json({ success: false, message: 'Wykryto próbę wyjścia poza katalog wtyczki.' });
            }
            await fs.mkdir(path.dirname(dest), { recursive: true });
            await fs.writeFile(dest, entry.getData());
        }
    } catch (error) {
        await fs.rm(targetDir, { recursive: true, force: true });
        return res.status(500).json({ success: false, message: `Nie udało się rozpakować wtyczki: ${error.message}` });
    }
    await finalizeInstalledPlugin(manifest, targetDir, req, res);
}

async function installPlugin(pluginId, req, res) {
    const localManifestFile = path.join(PLUGIN_CATALOG_DIR, pluginId, 'manifest.json');
    let hasLocal = false;
    try { await fs.access(localManifestFile); hasLocal = true; } catch { hasLocal = false; }

    if (!hasLocal) {
        const registry = await fetchRemotePluginRegistry(true);
        const remote = registry.plugins.find(item => item.id === pluginId);
        if (!remote || !remote.downloadUrl) {
            return res.status(404).json({ success: false, message: 'Nie znaleziono wtyczki w katalogu lokalnym ani zdalnym.' });
        }
        try {
            const response = await fetch(remote.downloadUrl);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const buffer = Buffer.from(await response.arrayBuffer());
            return await installPluginFromZipBuffer(buffer, remote.sha256 || '', req, res);
        } catch (error) {
            return res.status(502).json({ success: false, message: `Nie udało się pobrać wtyczki: ${error.message}` });
        }
    }

    const manifest = await readPluginManifest(pluginId);
    if (!manifest) return res.status(404).json({ success: false, message: 'Nie znaleziono wtyczki w katalogu.' });
    const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
    const unknown = permissions.filter(permission => !ALLOWED_PLUGIN_PERMISSIONS.includes(permission));
    if (unknown.length) return res.status(400).json({ success: false, message: `Wtyczka prosi o nieznane uprawnienia: ${unknown.join(', ')}.` });
    if (compareVersions(VERSION, manifest.minAppVersion || '0.0.0') < 0) {
        return res.status(409).json({ success: false, message: `Wtyczka wymaga wersji ${manifest.minAppVersion} albo nowszej (aplikacja: ${VERSION}).` });
    }
    const sourceDir = path.join(PLUGIN_CATALOG_DIR, manifest.id);
    const targetDir = path.join(PLUGIN_INSTALLED_DIR, manifest.id);
    try {
        await fs.rm(targetDir, { recursive: true, force: true });
        await fs.mkdir(path.dirname(targetDir), { recursive: true });
        await fs.cp(sourceDir, targetDir, { recursive: true });
    } catch (error) {
        return res.status(500).json({ success: false, message: `Nie udało się zainstalować wtyczki: ${error.message}` });
    }
    await finalizeInstalledPlugin(manifest, targetDir, req, res);
}

// Publiczny widok dla kasy POS — tylko wtyczki zainstalowane i włączone.
// Nie wymaga sesji admina, bo kasa ładuje moduły bez logowania.
app.get('/api/plugins/enabled', async (req, res) => {
    const { catalog } = await listPluginCatalog();
    res.json({
        data: catalog
            .filter(plugin => plugin.installed && plugin.enabled)
            .map(plugin => ({
                id: plugin.id,
                name: plugin.name,
                version: plugin.version,
                entry: plugin.entry,
                launchUrl: plugin.launchUrl,
                bundled: plugin.bundled,
                config: plugin.config
            }))
    });
});
app.get('/api/plugins', requireAdmin, async (req, res) => {
    const force = req.query.refresh === '1';
    const { catalog, registry } = await listPluginCatalog(force);
    res.json({ data: catalog, registry, version: VERSION, permissions: ALLOWED_PLUGIN_PERMISSIONS });
});
app.get('/api/plugins/:id/assets/*assetPath', async (req, res) => {
    const pluginId = String(req.params.id || '');
    if (!/^[a-z0-9-]+$/.test(pluginId)) return res.status(400).end();
    const rawParts = req.params.assetPath;
    const rel = (Array.isArray(rawParts) ? rawParts.join('/') : String(rawParts || '')).replace(/^\/+/, '');
    if (!rel || rel.includes('..') || !/\.(png|jpe?g|webp|gif|svg)$/i.test(rel)) return res.status(404).end();
    for (const baseDir of [PLUGIN_INSTALLED_DIR, PLUGIN_CATALOG_DIR]) {
        const pluginRoot = path.resolve(baseDir, pluginId);
        const filePath = path.resolve(pluginRoot, rel);
        if (!filePath.startsWith(pluginRoot + path.sep)) continue;
        try {
            await fs.access(filePath);
            return res.sendFile(filePath);
        } catch {}
    }
    res.status(404).end();
});
app.get('/plugins/:id/app', async (req, res) => {
    const pluginId = String(req.params.id || '');
    if (!/^[a-z0-9-]+$/.test(pluginId)) return res.status(400).send('Nieprawidłowy identyfikator wtyczki.');
    if (!await isPluginEnabled(pluginId)) return res.status(404).send('Wtyczka nie jest zainstalowana lub włączona.');
    const manifest = await readPluginManifest(pluginId);
    const perms = Array.isArray(manifest?.permissions) ? manifest.permissions : [];
    if (!perms.includes('routes:register')) return res.status(403).send('Wtyczka nie deklaruje uprawnienia routes:register.');
    await serveFile(res, path.join(PLUGIN_INSTALLED_DIR, pluginId, 'public', 'index.html'), 'text/html');
});
app.post('/api/plugins/install-zip', requireAdmin, pluginZipUpload.single('package'), async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, message: 'Wybierz paczkę wtyczki (.zip).' });
    await installPluginFromZipBuffer(req.file.buffer, '', req, res);
});
app.post('/api/plugins/:id/install', requireAdmin, async (req, res) => {
    await installPlugin(req.params.id, req, res);
});
app.post('/api/plugins/:id/enable', requireAdmin, async (req, res) => {
    const manifest = await readPluginManifest(req.params.id);
    if (!manifest) return res.status(404).json({ success: false, message: 'Nie znaleziono wtyczki w katalogu.' });
    const state = await readPluginState();
    const installedDir = path.join(PLUGIN_INSTALLED_DIR, manifest.id);
    try { await fs.access(path.join(installedDir, 'manifest.json')); }
    catch (error) { return res.status(409).json({ success: false, message: 'Wtyczka nie jest zainstalowana.' }); }
    state[manifest.id] = { ...(state[manifest.id] || {}), enabled: true };
    if (!await writeJson(PLUGIN_STATE_FILE, state)) return res.status(500).json({ success: false, message: 'Nie udało się zapisać stanu wtyczek.' });
    await recordAudit('plugin_enabled', req, { pluginId: manifest.id });
    res.json({ success: true });
});
app.post('/api/plugins/:id/disable', requireAdmin, async (req, res) => {
    const state = await readPluginState();
    if (!state[req.params.id]) return res.status(404).json({ success: false, message: 'Wtyczka nie jest zainstalowana.' });
    state[req.params.id] = { ...state[req.params.id], enabled: false };
    if (!await writeJson(PLUGIN_STATE_FILE, state)) return res.status(500).json({ success: false, message: 'Nie udało się zapisać stanu wtyczek.' });
    await recordAudit('plugin_disabled', req, { pluginId: req.params.id });
    res.json({ success: true });
});
app.patch('/api/plugins/:id/config', requireAdmin, async (req, res) => {
    const manifest = await readPluginManifest(req.params.id);
    if (!manifest) return res.status(404).json({ success: false, message: 'Nie znaleziono wtyczki w katalogu.' });
    const state = await readPluginState();
    if (!state[req.params.id]) return res.status(409).json({ success: false, message: 'Wtyczka nie jest zainstalowana.' });
    const schema = manifest.config && typeof manifest.config === 'object' ? manifest.config : {};
    const config = {};
    for (const [key, definition] of Object.entries(schema)) {
        const value = req.body?.[key] !== undefined ? req.body[key] : (state[req.params.id].config?.[key] ?? definition.default);
        if (definition.type === 'enum' && !definition.options.includes(value)) {
            return res.status(400).json({ success: false, message: `Nieprawidłowa wartość ${key}.` });
        }
        if (definition.type === 'boolean') {
            config[key] = value === true || value === 'true';
            continue;
        }
        if (definition.type === 'number') {
            const num = Number(value);
            if (!Number.isFinite(num)) return res.status(400).json({ success: false, message: `Nieprawidłowa liczba dla ${key}.` });
            config[key] = num;
            continue;
        }
        config[key] = typeof value === 'string' ? value.trim() : value;
    }
    state[req.params.id] = { ...state[req.params.id], config };
    if (!await writeJson(PLUGIN_STATE_FILE, state)) return res.status(500).json({ success: false, message: 'Nie udało się zapisać konfiguracji wtyczki.' });
    await recordAudit('plugin_configured', req, { pluginId: req.params.id });
    res.json({ success: true, config });
});
app.delete('/api/plugins/:id', requireAdmin, async (req, res) => {
    const state = await readPluginState();
    const targetDir = path.join(PLUGIN_INSTALLED_DIR, req.params.id);
    await fs.rm(targetDir, { recursive: true, force: true });
    delete state[req.params.id];
    if (!await writeJson(PLUGIN_STATE_FILE, state)) return res.status(500).json({ success: false, message: 'Nie udało się zapisać stanu wtyczek.' });
    await recordAudit('plugin_uninstalled', req, { pluginId: req.params.id });
    res.json({ success: true });
});
// Pliki zainstalowanej wtyczki — dla klienta POS.
app.get('/api/plugins/:id/download', async (req, res) => {
    const pluginId = String(req.params.id || '');
    const fileName = String(req.query.file || '');
    if (!/^[A-Za-z0-9._-]+$/.test(pluginId) || !fileName || !/^[A-Za-z0-9._-]+$/.test(fileName)) {
        return res.status(400).sendStatus(404);
    }
    const filePath = path.join(PLUGIN_INSTALLED_DIR, pluginId, fileName);
    try {
        await fs.access(filePath);
        res.sendFile(filePath);
    } catch (error) {
        return res.status(404).sendStatus(404);
    }
});

// --- TERMINAL PŁATNICZY (HUB-374) — komunikacja kasy POS z osobnym ekranem terminala ---
const terminalDevices = new Map();
const terminalRequests = new Map();
const terminalCarts = new Map();
const terminalSseClients = new Map();
const TERMINAL_ONLINE_TTL_MS = 35000;

function normalizePosId(value) {
    const clean = String(value || 'POS-01').trim().slice(0, 32);
    return /^[A-Za-z0-9._-]+$/.test(clean) ? clean : 'POS-01';
}

function isTerminalConnected(posId) {
    const target = normalizePosId(posId);
    const sseSet = terminalSseClients.get(target);
    if (sseSet && sseSet.size > 0) return true;
    const entry = terminalDevices.get(target);
    return Boolean(entry && (Date.now() - entry.lastSeen) <= TERMINAL_ONLINE_TTL_MS);
}

function pushTerminalEvent(posId, eventName, payload) {
    const target = normalizePosId(posId);
    const sseSet = terminalSseClients.get(target);
    if (!sseSet || !sseSet.size) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const clientRes of sseSet) {
        try { clientRes.write(frame); } catch {}
    }
}

function findPendingTerminalRequest(posId) {
    const target = normalizePosId(posId);
    let latest = null;
    for (const reqItem of terminalRequests.values()) {
        if (reqItem.posId === target && reqItem.status === 'PENDING') {
            if (!latest || reqItem.createdAt > latest.createdAt) latest = reqItem;
        }
    }
    return latest;
}

app.post('/api/terminal/heartbeat', async (req, res) => {
    const posId = normalizePosId(req.body?.posId);
    const previous = terminalDevices.get(posId) || {};
    const updateStatus = ['idle', 'downloading', 'installing', 'restarting', 'completed'].includes(req.body?.updateStatus)
        ? req.body.updateStatus
        : (previous.updateStatus || 'idle');
    const updateProgress = Number.isFinite(Number(req.body?.updateProgress))
        ? Math.max(0, Math.min(100, Number(req.body.updateProgress)))
        : (previous.updateProgress || 0);
    const updateRequested = ['downloading', 'installing', 'restarting', 'completed'].includes(updateStatus)
        ? false
        : Boolean(previous.updateRequested);

    terminalDevices.set(posId, {
        posId,
        lastSeen: Date.now(),
        deviceName: String(req.body?.deviceName || 'Terminal POS').slice(0, 60),
        version: String(req.body?.version || VERSION).slice(0, 40),
        updateStatus,
        updateProgress,
        updateRequested
    });
    const state = await readPluginState();
    const pluginConfig = state['payment-terminal-simulator']?.config || {};
    const activeRequest = findPendingTerminalRequest(posId);
    const liveCart = terminalCarts.get(posId) || null;
    res.json({
        success: true,
        posId,
        activeRequest,
        liveCart,
        config: pluginConfig,
        updateCommand: updateRequested ? { targetVersion: VERSION } : null
    });
});

app.get('/api/terminal/events', (req, res) => {
    const posId = normalizePosId(req.query.posId);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    if (!terminalSseClients.has(posId)) terminalSseClients.set(posId, new Set());
    terminalSseClients.get(posId).add(res);
    const prev = terminalDevices.get(posId) || {};
    terminalDevices.set(posId, {
        posId,
        lastSeen: Date.now(),
        deviceName: prev.deviceName || 'Terminal POS',
        version: prev.version || VERSION,
        updateStatus: prev.updateStatus || 'idle',
        updateProgress: prev.updateProgress || 0,
        updateRequested: Boolean(prev.updateRequested)
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ posId })}\n\n`);
    const keepAlive = setInterval(() => {
        try { res.write(': ping\n\n'); } catch {}
    }, 15000);
    req.on('close', () => {
        clearInterval(keepAlive);
        const set = terminalSseClients.get(posId);
        if (set) {
            set.delete(res);
            if (!set.size) terminalSseClients.delete(posId);
        }
    });
});

app.post('/api/terminal/cart', (req, res) => {
    const posId = normalizePosId(req.body?.posId);
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 50).map(item => ({
        name: String(item?.name || '').slice(0, 80),
        quantity: Number(item?.quantity || 0),
        unit: String(item?.unit || 'szt.').slice(0, 12),
        unitPrice: Number(item?.unitPrice || 0),
        lineTotal: Number(item?.lineTotal || 0)
    })) : [];
    const total = Number(req.body?.total || 0);
    const savings = Number(req.body?.savings || 0);
    const cartSnapshot = {
        items,
        total: Number.isFinite(total) ? Math.round(total * 100) / 100 : 0,
        savings: Number.isFinite(savings) ? Math.round(savings * 100) / 100 : 0,
        updatedAt: Date.now()
    };
    terminalCarts.set(posId, cartSnapshot);
    pushTerminalEvent(posId, 'cart_update', cartSnapshot);
    res.json({ success: true });
});

app.get('/api/terminal/status', (req, res) => {
    const posId = normalizePosId(req.query.posId);
    const activeRequest = findPendingTerminalRequest(posId);
    res.json({
        success: true,
        posId,
        connected: isTerminalConnected(posId),
        activeRequestId: activeRequest ? activeRequest.id : null
    });
});

app.get('/api/terminal/devices', (req, res) => {
    const devices = [...terminalDevices.values()].map(d => ({
        posId: d.posId,
        deviceName: d.deviceName,
        version: d.version || VERSION,
        updateStatus: d.updateStatus || 'idle',
        updateProgress: d.updateProgress || 0,
        connected: isTerminalConnected(d.posId),
        lastSeen: new Date(d.lastSeen).toISOString(),
        activeRequestId: findPendingTerminalRequest(d.posId)?.id || null
    }));
    res.json({ success: true, data: devices });
});

app.post('/api/terminal/update', requireAdmin, (req, res) => {
    const requestedPosId = req.body?.posId ? normalizePosId(req.body.posId) : null;
    let targeted = 0;
    for (const device of terminalDevices.values()) {
        if (requestedPosId && device.posId !== requestedPosId) continue;
        if (!isTerminalConnected(device.posId)) continue;
        device.updateRequested = true;
        device.updateStatus = 'idle';
        device.updateProgress = 0;
        pushTerminalEvent(device.posId, 'update_command', { targetVersion: VERSION });
        targeted += 1;
    }
    if (!targeted) {
        return res.status(409).json({ success: false, message: 'Brak podłączonych terminali online do aktualizacji.' });
    }
    res.json({ success: true, targeted });
});

app.post('/api/terminal/request', (req, res) => {
    const posId = normalizePosId(req.body?.posId);
    const method = String(req.body?.method || 'KARTA').toUpperCase();
    const total = Number(req.body?.total || 0);
    if (!['KARTA', 'BLIK'].includes(method) || !Number.isFinite(total) || total <= 0) {
        return res.status(400).json({ success: false, message: 'Nieprawidłowa metoda lub kwota płatności.' });
    }
    for (const existing of terminalRequests.values()) {
        if (existing.posId === posId && existing.status === 'PENDING') {
            existing.status = 'CANCELLED';
            existing.message = 'Zastąpiono nowym żądaniem płatności.';
            existing.updatedAt = Date.now();
        }
    }
    const id = `TERM-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const requestItem = {
        id,
        posId,
        method,
        total: Math.round(total * 100) / 100,
        saleId: String(req.body?.saleId || ''),
        scenario: String(req.body?.scenario || 'approve'),
        requirePinAbove: Number.isFinite(Number(req.body?.requirePinAbove)) ? Number(req.body.requirePinAbove) : 100,
        status: 'PENDING',
        message: '',
        createdAt: Date.now(),
        updatedAt: Date.now()
    };
    terminalRequests.set(id, requestItem);
    if (terminalRequests.size > 100) {
        const oldestKey = terminalRequests.keys().next().value;
        if (oldestKey) terminalRequests.delete(oldestKey);
    }
    pushTerminalEvent(posId, 'payment_request', requestItem);
    res.json({ success: true, requestId: id, request: requestItem });
});

app.get('/api/terminal/request/:id', (req, res) => {
    const item = terminalRequests.get(String(req.params.id || ''));
    if (!item) return res.status(404).json({ success: false, message: 'Nie znaleziono żądania terminala.' });
    res.json({ success: true, request: item });
});

app.post('/api/terminal/request/:id/complete', (req, res) => {
    const item = terminalRequests.get(String(req.params.id || ''));
    if (!item) return res.status(404).json({ success: false, message: 'Nie znaleziono żądania terminala.' });
    const allowed = ['APPROVED', 'DECLINED', 'CANCELLED', 'ERROR'];
    const status = String(req.body?.status || '').toUpperCase();
    if (!allowed.includes(status)) return res.status(400).json({ success: false, message: 'Nieprawidłowy status terminala.' });
    item.status = status;
    item.message = String(req.body?.message || '');
    item.updatedAt = Date.now();
    res.json({ success: true, request: item });
});

app.post('/api/terminal/request/:id/cancel', (req, res) => {
    const item = terminalRequests.get(String(req.params.id || ''));
    if (!item) return res.status(404).json({ success: false, message: 'Nie znaleziono żądania terminala.' });
    if (item.status === 'PENDING') {
        item.status = 'CANCELLED';
        item.message = String(req.body?.message || 'Anulowano na kasie POS.');
        item.updatedAt = Date.now();
        pushTerminalEvent(item.posId, 'payment_cancelled', { id: item.id });
    }
    res.json({ success: true, request: item });
});

// --- SETTINGS & EMPLOYEES ---
app.get('/api/settings', async (req, res) => res.json(await readJson('settings.json')));
app.post('/api/settings', requireAdmin, async (req, res) => {
    if (req.body.defaultVat !== undefined && !DEFAULT_VAT_RATES.includes(Number(req.body.defaultVat))) return res.status(400).json({ success: false, message: 'Wybierz domyślną stawkę VAT: 23%, 8%, 5% lub 0%.' });
    const success = await writeJson('settings.json', { ...req.body, ...(req.body.defaultVat === undefined ? {} : { defaultVat: Number(req.body.defaultVat) }) });
    res.status(success ? 200 : 500).json({ success });
});
app.get('/api/employees', requireAdmin, async (req, res) => res.json((await readJson('employees.json')).map(publicEmployee)));
app.post('/api/employees', requireAdmin, async (req, res) => {
    let emps = await readJson('employees.json');
    const { id, name, pin, role = 'cashier' } = req.body || {};
    if (typeof name !== 'string' || !name.trim() || name.length > 100 || !['admin', 'manager', 'cashier'].includes(role) || !validRolePin(pin, role) || (id && !/^[A-Za-z0-9._-]{1,40}$/.test(id))) return res.status(400).json({ success: false, message: 'Kasjer: PIN 4–8 cyfr. Kierownik/admin: PIN 6–8 cyfr. Sprawdź również imię, ID i rolę.' });
    if (emps.some(employee => employee.id === id || (employee.pinHash && pinMatches(employee, pin)))) return res.status(409).json({ success: false, message: 'ID pracownika lub PIN jest już używany.' });
    emps.push({ id: id || `EMP${Date.now()}`, name: String(name).trim(), role, pinHash: pinHash(pin), active: true });
    await writeJson('employees.json', emps); await recordAudit('employee_created', req, { employeeId: id || emps[emps.length - 1].id, role }); res.json({ success: true });
});
app.put('/api/employees/:id', requireAdmin, async (req, res) => {
    const employees = await readJson('employees.json');
    const target = employees.find(employee => employee.id === req.params.id);
    if (!target) return res.status(404).json({ success: false, message: 'Nie znaleziono pracownika.' });
    const { name, role, pin, active } = req.body || {};
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || !['admin', 'manager', 'cashier'].includes(role) || (active !== undefined && typeof active !== 'boolean')) {
        return res.status(400).json({ success: false, message: 'Sprawdź imię, rolę i status pracownika.' });
    }
    const roleChanged = role !== target.role;
    if ((roleChanged && !pin) || (pin !== undefined && pin !== '' && !validRolePin(pin, role))) {
        return res.status(400).json({ success: false, message: roleChanged ? 'Przy zmianie roli ustaw nowy PIN.' : 'Kasjer: PIN 4–8 cyfr. Kierownik/admin: PIN 6–8 cyfr.' });
    }
    if (pin && employees.some(employee => employee.id !== target.id && employee.pinHash && pinMatches(employee, pin))) {
        return res.status(409).json({ success: false, message: 'Ten PIN jest już używany.' });
    }
    const nextActive = active === undefined ? target.active !== false : active;
    if (target.role === 'admin' && target.active !== false && (role !== 'admin' || !nextActive) && employees.filter(employee => employee.role === 'admin' && employee.active !== false).length <= 1) {
        return res.status(409).json({ success: false, message: 'Nie można dezaktywować ani zmienić roli ostatniego administratora.' });
    }
    target.name = name.trim();
    target.role = role;
    target.active = nextActive;
    if (pin) { target.pinHash = pinHash(pin); delete target.pin; }
    if (!await writeJson('employees.json', employees)) return res.status(500).json({ success: false, message: 'Nie udało się zapisać pracownika.' });
    for (const [token, session] of sessions) if (session.employee.id === target.id) sessions.delete(token);
    await recordAudit('employee_updated', req, { employeeId: target.id, role, active: nextActive, pinChanged: Boolean(pin) });
    res.json({ success: true, employee: publicEmployee(target) });
});
app.delete('/api/employees/:id', requireAdmin, async (req, res) => {
    const employees = await readJson('employees.json');
    const target = employees.find(employee => employee.id === req.params.id && employee.active !== false);
    if (!target) return res.sendStatus(404);
    if (target.role === 'admin' && employees.filter(employee => employee.role === 'admin' && employee.active !== false).length <= 1) {
        return res.status(409).json({ success: false, message: 'Nie można dezaktywować ostatniego administratora.' });
    }
    target.active = false;
    for (const [token, session] of sessions) if (session.employee.id === target.id) sessions.delete(token);
    await writeJson('employees.json', employees);
    await recordAudit('employee_deactivated', req, { employeeId: target.id });
    res.json({ success: true });
});

// --- SCANNING ---
app.get('/api/scan/:barcode', async (req, res) => {
    const [prods, promos, cards, settings] = await Promise.all([readJson('products.json'), readJson('promotions.json'), readJson('loyaltyCards.json'), readJson('settings.json')]);
    const scannedCard = normalizeLoyaltyCards(cards).find(card => card.code === req.params.barcode);
    if (scannedCard) {
        if (scannedCard.active === false) return res.json({ success: false, blocked: true, message: 'Karta Klienta jest zablokowana.' });
        return res.json({ success: true, isLoyaltyCard: true, message: 'Moja Karta Klienta' });
    }
    const p = prods.find(x => x.barcode === req.params.barcode);
    if (p) {
        p.vatRate = DEFAULT_VAT_RATES.includes(Number(p.vatRate)) ? Number(p.vatRate) : configuredDefaultVat(settings);
        const promo = promos.find(x => x.barcode === p.barcode);
        if (promo) { p.promotionPrice = promo.newPrice; p.cardOnly = promo.cardOnly; }
        return res.json({ success: true, isLoyaltyCard: false, product: p });
    }
    res.json({ success: false });
});

async function calculateTransactionQuote(items, loyaltyCardCode) {
    if (!Array.isArray(items) || items.length === 0) throw new Error('Koszyk jest pusty.');
    const [products, promotions, cards, settings] = await Promise.all([readJson('products.json'), readJson('promotions.json'), readJson('loyaltyCards.json'), readJson('settings.json')]);
    // Karty mogą być zapisane jako kody (format legacy) albo obiekty {code,label} (HUB-336).
    const hasLoyaltyCard = typeof loyaltyCardCode === 'string'
        && normalizeLoyaltyCards(cards).some(card => card.code === loyaltyCardCode && card.active !== false);
    const defaultVat = configuredDefaultVat(settings);
    let totalCents = 0;
    let regularTotalCents = 0;
    const quotedItems = [];
    for (const line of items) {
        const product = products.find(item => item.barcode === line.barcode);
        const quantity = Number(line.quantity);
        if (!product || !Number.isFinite(quantity) || quantity <= 0) throw new Error('Koszyk zawiera nieprawidłowy produkt lub ilość.');
        const promotion = promotions.find(item => item.barcode === product.barcode);
        const promotionActive = promotion && (!promotion.cardOnly || hasLoyaltyCard);
        const unitPrice = promotionActive ? Number(promotion.newPrice) : Number(product.price);
        if (!Number.isFinite(unitPrice) || unitPrice < 0) throw new Error('Produkt ma nieprawidłową cenę.');
        const lineTotal = Number((quantity * unitPrice).toFixed(2));
        totalCents += Math.round(lineTotal * 100);
        regularTotalCents += Math.round(Number((quantity * Number(product.price)).toFixed(2)) * 100);
        const vatRate = DEFAULT_VAT_RATES.includes(Number(product.vatRate)) ? Number(product.vatRate) : defaultVat;
        quotedItems.push({ barcode: product.barcode, name: product.name, quantity, unit: product.unit, unitPrice, lineTotal, vatRate, minimumAge: Number(product.minimumAge) || null, ageApprovalId: line.ageApprovalId || null });
    }
    const vatByRate = {};
    for (const item of quotedItems) vatByRate[item.vatRate] = (vatByRate[item.vatRate] || 0) + Math.round(item.lineTotal * 100);
    const vatSummary = Object.entries(vatByRate).sort((a, b) => Number(b[0]) - Number(a[0])).map(([rateText, cents]) => {
        const rate = Number(rateText), gross = cents / 100;
        const tax = Number((gross * rate / (100 + rate)).toFixed(2));
        return { rate, net: Number((gross - tax).toFixed(2)), tax, gross };
    });
    return { total: totalCents / 100, savings: Math.max(0, regularTotalCents - totalCents) / 100, loyaltyCardCode: hasLoyaltyCard ? loyaltyCardCode : null, items: quotedItems, vatSummary };
}

app.post('/api/transaction/quote', async (req, res) => {
    try { res.json({ success: true, ...(await calculateTransactionQuote(req.body?.items, req.body?.loyaltyCardCode)) }); }
    catch (error) { res.status(400).json({ success: false, message: error.message || 'Nie udało się podliczyć koszyka.' }); }
});

app.post('/api/transaction', async (req, res) => {
    const posId = getPosId(req);
    const payload = req.body || {};
    if (!posId || !Array.isArray(payload.items) || payload.items.length === 0 || !['GOTÓWKA', 'KARTA', 'BLIK'].includes(payload.method)) {
        return res.status(400).json({ success: false, message: 'Nieprawidłowe dane transakcji.' });
    }
    const terminalStatus = posStatuses.get(posId);
    const terminalUpdate = updateCommand?.targets.find(item => item.posId === posId);
    const updateInProgress = terminalUpdate && !['completed', 'not-needed'].includes(terminalUpdate.state);
    const canFinishOpenSale = ['requested', 'draining'].includes(terminalUpdate?.state)
        && terminalStatus?.saleActive === true
        && typeof terminalStatus.saleId === 'string'
        && payload.saleId === terminalStatus.saleId;
    const canFinishServerSale = serverUpdateStatus.state === 'draining'
        && terminalStatus?.saleActive === true
        && typeof terminalStatus.saleId === 'string'
        && payload.saleId === terminalStatus.saleId;
    if (isMaintenance && !canFinishServerSale) return res.status(503).json({ success: false, message: 'Sklep jest w trybie serwisowym i nie przyjmuje transakcji.' });
    if (['draining', 'checking', 'downloading', 'installing'].includes(serverUpdateStatus.state) && !canFinishServerSale) {
        return res.status(503).json({ success: false, message: 'Serwer przygotowuje się do aktualizacji i nie przyjmuje nowych transakcji.' });
    }
    if (updateInProgress && !canFinishOpenSale) {
        return res.status(409).json({ success: false, message: 'Kasa nie rozpoczyna nowych transakcji podczas aktualizacji.' });
    }
    if (terminalStatus && ['maintenance', 'checking', 'downloading', 'installing', 'restarting', 'health-check', 'failed'].includes(terminalStatus.state) && !canFinishOpenSale) {
        return res.status(409).json({ success: false, message: 'Kasa jest w trybie aktualizacji i nie przyjmuje transakcji.' });
    }
    const buyerNip = String(payload.buyerNip || '').replace(/[\s-]/g, '');
    if (buyerNip && !isValidNip(buyerNip)) return res.status(400).json({ success: false, message: 'Nieprawidłowy NIP nabywcy.' });
    let quote;
    try { quote = await calculateTransactionQuote(payload.items, payload.loyaltyCardCode); }
    catch (error) { return res.status(400).json({ success: false, message: error.message || 'Koszyk zawiera nieprawidłowy produkt lub ilość.' }); }
    if (Number.isFinite(Number(payload.total)) && Math.round(Number(payload.total) * 100) !== Math.round(quote.total * 100)) {
        return res.status(409).json({ success: false, priceChanged: true, message: 'Cena produktów zmieniła się. Sprawdź zaktualizowaną sumę przed płatnością.', ...quote });
    }
    const products = await readJson('products.json');
    const usedApprovals = [];
    const failTransaction = (status, message) => {
        usedApprovals.forEach(approval => { delete approval.reserving; });
        return res.status(status).json({ success: false, message });
    };
    for (let index = 0; index < payload.items.length; index++) {
        const line = payload.items[index];
        const product = products.find(item => item.barcode === line.barcode);
        const quantity = Number(line.quantity);
        if (!product || !Number.isFinite(quantity) || quantity <= 0) return failTransaction(400, 'Koszyk zawiera nieprawidłowy produkt lub ilość.');
        const minimumAge = Number(product.minimumAge) || 0;
        if (minimumAge) {
            const approval = ageApprovals.get(line.ageApprovalId);
            if (!approval || approval.used || approval.reserving || approval.storeId !== STORE_ID || approval.posId !== posId || approval.barcode !== product.barcode || Date.now() - Date.parse(approval.approvedAt) > 15 * 60 * 1000) {
                return failTransaction(403, `Wymagane potwierdzenie wieku ${minimumAge}+ przez pracownika.`);
            }
            approval.reserving = true;
            usedApprovals.push(approval);
        }
        quote.items[index].ageApprovalId = minimumAge ? line.ageApprovalId : null;
    }
    const transactionId = crypto.randomUUID();
    const transactionDate = new Date().toISOString();
    const transaction = {
        id: transactionId, storeId: STORE_ID, posId,
        date: transactionDate, method: payload.method,
        buyerNip: buyerNip || null, total: quote.total, savings: quote.savings, loyaltyCardCode: quote.loyaltyCardCode,
        items: quote.items, vatSummary: quote.vatSummary, ageApprovalIds: usedApprovals.map(approval => approval.id),
        // Kod paragonu zapisujemy w transakcji — centralne repozytorium musi umożliwić
        // odszukanie paragonu (np. dla e-paragonów) po samym kodzie (HUB-338).
        receiptCode: crypto.createHash('sha256').update(`${transactionId}|${quote.total}|${transactionDate}`).digest('hex').slice(0, 12).toUpperCase()
    };
    const saved = await mutateJson('transactions.json', current => [...(Array.isArray(current) ? current : []), transaction]);
    if (!saved) {
        usedApprovals.forEach(approval => { approval.reserving = false; });
        return res.status(500).json({ success: false, message: 'Nie udało się zapisać transakcji.' });
    }
    await recordAudit('transaction_completed', req, { transactionId: transaction.id, total: transaction.total, method: transaction.method, itemCount: transaction.items.length });
    if (canFinishOpenSale) {
        const status = posStatuses.get(posId);
        if (status) posStatuses.set(posId, { ...status, state: 'maintenance', stage: 'Paragon zakończony — kasa przechodzi w tryb serwisowy', saleActive: false, saleId: null, progress: 0, lastSeen: new Date().toISOString() });
    }
    for (const approval of usedApprovals) { approval.used = true; delete approval.reserving; }
    if (usedApprovals.length) {
        await mutateJson('ageApprovals.json', current => {
            const byId = new Map(usedApprovals.map(approval => [approval.id, approval]));
            return (Array.isArray(current) ? current : []).map(item => byId.has(item.id) ? { ...item, used: true, transactionId: transaction.id } : item);
        });
    }
    res.json({ success: true, transactionId: transaction.id, receiptCode: transaction.receiptCode, total: transaction.total, savings: transaction.savings, loyaltyCardCode: transaction.loyaltyCardCode, date: transaction.date, items: transaction.items, vatSummary: transaction.vatSummary });
});

app.get('/api/reports/daily', requireManager, async (req, res) => {
    const date = req.query.date || dateKeyInZone(new Date());
    const report = await buildDailyReport(date);
    if (!report) return res.status(400).json({ success: false, message: 'Podaj datę w formacie RRRR-MM-DD.' });
    if (req.query.format !== 'csv') return res.json(report);
    const rows = [['Sklep', report.storeId], ['Data', report.date], ['Transakcje', report.transactionCount], ['Suma', report.total], ['Kontrole wieku', report.ageApprovalCount], [], ['Metoda płatności', 'Liczba transakcji', 'Suma']];
    for (const [method, totals] of Object.entries(report.byMethod)) rows.push([method, totals.count, Number(totals.total.toFixed(2))]);
    rows.push([], ['Kasa', 'Liczba transakcji', 'Suma']);
    for (const [posId, totals] of Object.entries(report.byPos)) rows.push([posId, totals.count, totals.total]);
    const csv = rows.map(row => row.map(value => `"${String(value ?? '').replace(/"/g, '""')}"`).join(';')).join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="raport-${date}.csv"`);
    res.send(`\uFEFF${csv}`);
});

// --- Centralne repozytorium transakcji (HUB-338) ---
// Serwer jest jedynym magazynem paragonów ze wszystkich kas — lista z filtrami,
// szczegóły po ID oraz wyszukiwanie po kodzie paragonu.
function transactionSummary(transaction) {
    return {
        id: transaction.id,
        receiptCode: transaction.receiptCode || null,
        storeId: transaction.storeId,
        posId: transaction.posId,
        date: transaction.date,
        method: transaction.method,
        total: transaction.total,
        savings: transaction.savings || 0,
        buyerNip: transaction.buyerNip || null,
        loyaltyCardCode: transaction.loyaltyCardCode || null,
        itemCount: Array.isArray(transaction.items) ? transaction.items.length : 0
    };
}

app.get('/api/transactions', requireManager, async (req, res) => {
    const all = await readJson('transactions.json');
    const transactions = Array.isArray(all) ? all : [];
    const { posId, from, to, code, limit } = req.query || {};
    let filtered = transactions;
    if (posId) filtered = filtered.filter(transaction => transaction.posId === posId);
    if (from) filtered = filtered.filter(transaction => new Date(transaction.date) >= new Date(from));
    if (to) filtered = filtered.filter(transaction => new Date(transaction.date) <= new Date(`${to}T23:59:59.999Z`));
    if (code) {
        const needle = String(code).trim().toUpperCase();
        filtered = filtered.filter(transaction => (transaction.receiptCode || '').toUpperCase() === needle
            || String(transaction.id).toUpperCase() === needle
            || String(transaction.id).toUpperCase().startsWith(needle));
    }
    filtered = [...filtered].sort((a, b) => new Date(b.date) - new Date(a.date));
    const total = filtered.length;
    const max = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const rows = filtered.slice(0, max).map(transactionSummary);
    const posIds = [...new Set(transactions.map(transaction => transaction.posId).filter(Boolean))].sort();
    res.json({ data: rows, total, posIds, storeId: STORE_ID });
});

app.get('/api/transactions/:id', requireManager, async (req, res) => {
    const all = await readJson('transactions.json');
    const transactions = Array.isArray(all) ? all : [];
    const needle = String(req.params.id || '').trim().toUpperCase();
    const transaction = transactions.find(item => String(item.id).toUpperCase() === needle
        || (item.receiptCode || '').toUpperCase() === needle
        || String(item.id).toUpperCase().startsWith(needle));
    if (!transaction) return res.status(404).json({ success: false, message: 'Nie znaleziono transakcji.' });
    res.json({ data: transaction });
});

// Rollout aktualizacji kas: stan docelowy musi wrócić do jednego ze stanów
// końcowych. Gdy kasa się zawiesi albo padnie w trakcie aktualizacji, jej
// stan zostaje w toku i blokada „Aktualizacja jest już w toku” trwa w nieskończoność.
const POS_UPDATE_FINAL_STATES = ['completed', 'failed', 'not-needed'];
const POS_UPDATE_TARGET_TIMEOUT_MS = 5 * 60 * 1000;

// Oznacza cele, które nie raportują postępu jako nieudane — pozwala odblokować
// nowy rollout bez ręcznego restartowania serwera.
function expireStaleUpdateTargets() {
    if (!updateCommand) return false;
    const now = Date.now();
    let changed = false;
    for (const target of updateCommand.targets) {
        if (POS_UPDATE_FINAL_STATES.includes(target.state)) continue;
        const lastActivity = Date.parse(target.updatedAt || updateCommand.createdAt || '');
        if (Number.isFinite(lastActivity) && now - lastActivity < POS_UPDATE_TARGET_TIMEOUT_MS) continue;
        target.state = 'failed';
        target.stage = 'Brak odpowiedzi kasy — przekroczono limit czasu aktualizacji';
        target.updatedAt = new Date().toISOString();
        changed = true;
    }
    return changed;
}

app.get('/api/pos/status', requireManager, (req, res) => {
    const now = Date.now();
    expireStaleUpdateTargets();
    const terminals = [...posStatuses.values()].map(status => ({ ...status, online: now - Date.parse(status.lastSeen) < 30_000 })).sort((a, b) => a.posId.localeCompare(b.posId));
    res.json({ terminals, update: updateCommand });
});

app.post('/api/pos/update/start', requireManager, async (req, res) => {
    expireStaleUpdateTargets();
    if (updateCommand && updateCommand.targets.some(target => !POS_UPDATE_FINAL_STATES.includes(target.state))) {
        return res.status(409).json({ success: false, message: 'Aktualizacja jest już w toku.', update: updateCommand });
    }
    const online = [...posStatuses.values()].filter(status => Date.now() - Date.parse(status.lastSeen) < 30_000).map(status => status.posId);
    const requested = Array.isArray(req.body?.posIds) ? req.body.posIds.filter(id => online.includes(id)) : online;
    if (!requested.length) return res.status(409).json({ success: false, message: 'Nie ma kas online do aktualizacji.' });
    updateCommand = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), requestedBy: req.employee.id, targets: [...new Set(requested)].map(posId => ({ posId, state: 'queued', stage: 'Oczekuje', progress: 0, updatedAt: new Date().toISOString() })) };
    await recordAudit('pos_update_started', req, { updateId: updateCommand.id, posIds: requested });
    res.json({ success: true, updateId: updateCommand.id, targets: updateCommand.targets });
});

// Anulowanie aktywnego rolloutu — odblokowuje kolejną aktualizację.
app.post('/api/pos/update/cancel', requireManager, async (req, res) => {
    if (!updateCommand) return res.status(409).json({ success: false, message: 'Nie ma aktywnej aktualizacji.' });
    let cancelled = 0;
    for (const target of updateCommand.targets) {
        if (POS_UPDATE_FINAL_STATES.includes(target.state)) continue;
        target.state = 'failed';
        target.stage = 'Anulowano przez administratora';
        target.updatedAt = new Date().toISOString();
        cancelled += 1;
    }
    if (!cancelled) return res.status(409).json({ success: false, message: 'Aktualizacja jest już zakończona.' });
    await recordAudit('pos_update_cancelled', req, { updateId: updateCommand.id, cancelled });
    res.json({ success: true, cancelled, update: updateCommand });
});

app.post('/api/pos/update/progress', (req, res) => {
    const posId = getPosId(req);
    if (!posId || !updateCommand || req.body?.updateId !== updateCommand.id) return res.status(404).json({ success: false });
    const target = updateCommand.targets.find(item => item.posId === posId);
    if (!target || !['requested', 'draining', 'maintenance', 'checking', 'downloading', 'installing', 'restarting', 'health-check'].includes(target.state)) return res.status(409).json({ success: false });
    const states = ['draining', 'maintenance', 'checking', 'downloading', 'installing', 'restarting', 'health-check', 'failed', 'not-needed', 'completed'];
    if (!states.includes(req.body?.state)) return res.status(400).json({ success: false });
    target.state = req.body.state;
    target.stage = String(req.body.stage || req.body.state).slice(0, 100);
    target.progress = Math.max(0, Math.min(100, Number(req.body.progress) || 0));
    target.version = String(req.body.version || '').slice(0, 40);
    target.updatedAt = new Date().toISOString();
    const status = posStatuses.get(posId);
    if (status) {
        const saleActive = target.state === 'draining' && status.saleActive === true && typeof status.saleId === 'string';
        posStatuses.set(posId, {
            ...status, state: target.state, stage: target.stage, progress: target.progress,
            version: target.version || status.version, saleActive,
            saleId: saleActive ? status.saleId : null, lastSeen: new Date().toISOString()
        });
    }
    if (['failed', 'completed', 'not-needed'].includes(target.state)) {
        const next = updateCommand.targets.find(item => item.state === 'queued');
        if (next && target.state !== 'failed') next.state = 'ready-to-start';
        else if (next && target.state === 'failed') next.state = 'ready-to-start';
    }
    res.json({ success: true });
});

app.post('/api/pos/heartbeat', (req, res) => {
    const posId = getPosId(req);
    if (!posId) return res.status(400).json({ success: false });
    const state = String(req.body?.state || 'ready');
    const allowed = ['ready', 'admin', 'sale-active', 'draining', 'maintenance', 'checking', 'downloading', 'installing', 'restarting', 'health-check', 'failed'];
    if (!allowed.includes(state)) return res.status(400).json({ success: false });
    const previous = posStatuses.get(posId) || {};
    const rolloutTarget = updateCommand?.targets.find(item => item.posId === posId);
    const isDrainingUpdate = rolloutTarget?.state === 'draining';
    const incomingSaleId = typeof req.body?.saleId === 'string' && /^[A-Za-z0-9._-]{8,80}$/.test(req.body.saleId) ? req.body.saleId : null;
    const saleActive = isDrainingUpdate ? previous.saleActive === true && Boolean(previous.saleId) : state === 'sale-active' && Boolean(incomingSaleId);
    const effectiveState = isDrainingUpdate ? (saleActive ? 'draining' : 'maintenance') : state;
    const status = {
        ...previous, posId, storeId: STORE_ID, state: effectiveState,
        version: String(req.body?.version || VERSION).slice(0, 40),
        progress: Math.max(0, Math.min(100, Number(req.body?.progress) || 0)),
        stage: isDrainingUpdate ? (saleActive ? 'Oczekiwanie na zakończenie sprzedaży' : previous.stage || 'Kasa przechodzi w tryb serwisowy') : String(req.body?.stage || state).slice(0, 100),
        saleActive, saleId: saleActive ? (isDrainingUpdate ? previous.saleId : incomingSaleId) : null,
        lastSeen: new Date().toISOString()
    };
    posStatuses.set(posId, status);
    const returningTarget = updateCommand?.targets.find(item => item.posId === posId && ['restarting', 'health-check'].includes(item.state));
    if (returningTarget && state === 'ready') {
        returningTarget.state = 'completed';
        returningTarget.progress = 100;
        returningTarget.stage = 'Kasa gotowa po aktualizacji';
        returningTarget.updatedAt = status.lastSeen;
        status.state = 'completed';
        status.saleActive = false;
        status.saleId = null;
        status.stage = returningTarget.stage;
        status.progress = 100;
    }
    const activeTarget = updateCommand?.targets.find(item => item.posId === posId && ['queued', 'ready-to-start'].includes(item.state));
    const firstWaiting = updateCommand?.targets.find(item => ['queued', 'ready-to-start'].includes(item.state));
    if (activeTarget && firstWaiting?.posId === posId) activeTarget.state = 'requested';
    res.json({ success: true, command: activeTarget && firstWaiting?.posId === posId ? { id: updateCommand.id } : null });
});

const ready = ensureDirs().then(() => new Promise((resolve, reject) => {
    httpServer = app.listen(PORT, HOST, () => {
        console.log(`Store server running on http://${HOST}:${PORT} (${STORE_ID})`);
        resolve(httpServer);
    });
    httpServer.on('error', reject);
}));

let lastAutoReportDate = null;
setInterval(() => {
    try {
        const parts = new Intl.DateTimeFormat('en-GB', { timeZone: REPORT_TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
        const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
        if (`${values.hour}:${values.minute}` !== REPORT_GENERATE_AT) return;
        const today = dateKeyInZone(new Date());
        if (today === lastAutoReportDate) return;
        lastAutoReportDate = today;
        buildDailyReport(today).catch(error => console.error('Daily report generation failed:', error.message));
    } catch (error) { console.error('Daily report scheduler failed:', error.message); }
}, 60_000).unref();

module.exports = { app, ready, setServerUpdateAdapter };
