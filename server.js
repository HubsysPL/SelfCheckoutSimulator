const express = require('express');
const fs = require('fs/promises');
const path = require('path');
const multer = require('multer');
const AdmZip = require('adm-zip');
const crypto = require('crypto');

const app = express();
const PORT = Number(process.env.APP_PORT || 3000);
const HOST = process.env.APP_HOST || '127.0.0.1';
const VERSION = require('./package.json').version;
const DATA_DIR = process.env.APP_DATA_DIR || path.join(__dirname, 'data');
const STORE_ID = process.env.STORE_ID || 'STORE-01';
const REPORT_TIMEZONE = process.env.REPORT_TIMEZONE || 'Europe/Warsaw';
const REPORT_GENERATE_AT = process.env.REPORT_GENERATE_AT || '23:59';
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const VOICE_DIR = path.join(MEDIA_DIR, 'audio');
const VOICE_MESSAGES = {
    'dziekuje-zapraszam-ponownie': { label: 'Podziękowanie za zakupy', file: 'dziekuje-zapraszam-ponownie.wav' },
    'karta-zostala-zeskanowana': { label: 'Karta została zeskanowana', file: 'karta-zostala-zeskanowana.mp3' },
    'nalezy-podac-ilosc': { label: 'Podaj ilość produktu', file: 'nalezy-podac-ilosc.mp3' },
    'poczekaj-na-pomoc': { label: 'Oczekiwanie na pomoc', file: 'poczekaj-na-pomoc.wav' },
    'prosze-zeskanowac': { label: 'Prośba o zeskanowanie produktu', file: 'prosze-zeskanowac.mp3' },
    'wybierz-metode-platnosci': { label: 'Wybór metody płatności', file: 'wybierz-metode-platnosci.mp3' }
};
let isMaintenance = false;
const sessions = new Map();
const loginAttempts = new Map();
const ageApprovals = new Map();
const posStatuses = new Map();
let updateCommand = null;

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
app.get('/', (req, res) => res.redirect('/admin'));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin', 'index.html')));
app.get('/pos', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/scripts-js.js', (req, res) => res.sendFile(path.join(__dirname, 'scripts-js.js')));
app.get('/src/app.css', (req, res) => res.sendFile(path.join(__dirname, 'src', 'app.css')));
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
        for (const filename of ['transactions.json', 'ageApprovals.json', 'dailyReports.json', 'auditEvents.json']) {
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
const voiceFilePath = async (id) => {
    const custom = await readVoiceConfig();
    const name = custom[id];
    return name && path.basename(name) === name ? path.join(VOICE_DIR, name) : null;
};
app.get('/api/voice-messages', async (req, res) => {
    const custom = await readVoiceConfig();
    res.json(Object.entries(VOICE_MESSAGES).map(([id, message]) => ({ id, label: message.label, custom: Boolean(custom[id]), audioUrl: `/api/voice-messages/${id}/audio` })));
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
app.get('/api/products', async (req, res) => res.json(await readJson('products.json')));
app.post('/api/products', requireAdmin, async (req, res) => {
    let products = await readJson('products.json');
    const product = { ...req.body, minimumAge: req.body.minimumAge ? Number(req.body.minimumAge) : null };
    if (typeof product.barcode !== 'string' || !/^[A-Za-z0-9._-]{1,32}$/.test(product.barcode) || typeof product.name !== 'string' || !product.name.trim() || product.name.length > 120 || !Number.isFinite(Number(product.price)) || Number(product.price) < 0 || typeof product.category !== 'string' || product.category.length > 60) {
        return res.status(400).json({ success: false, message: 'Sprawdź kod, nazwę, cenę i kategorię produktu.' });
    }
    product.name = product.name.trim();
    product.price = Number(product.price);
    if (product.minimumAge && (!Number.isInteger(product.minimumAge) || product.minimumAge < 18 || product.minimumAge > 99)) return res.status(400).json({ success: false, message: 'Nieprawidłowe ograniczenie wieku.' });
    const existing = products.findIndex(p => p.barcode === product.barcode);
    if (existing > -1) products[existing] = product; else products.push(product);
    await writeJson('products.json', products);
    await recordAudit('product_saved', req, { barcode: product.barcode });
    res.json({ success: true });
});
app.delete('/api/products/:barcode', requireAdmin, async (req, res) => {
    let products = await readJson('products.json');
    await writeJson('products.json', products.filter(p => p.barcode !== req.params.barcode));
    res.json({ success: true });
});

// --- BANNER & LOGO UPLOAD ---
app.post('/api/upload-product-image', requireAdmin, upload.single('image'), (req, res) => res.json({ success: true, imagePath: '/src/images/' + req.file.filename }));
app.post('/api/upload-logo', requireAdmin, upload.single('logo'), (req, res) => res.json({ success: true, logoPath: '/media/' + req.file.filename }));
app.get('/api/banners', async (req, res) => res.json(await readJson('banners.json')));
app.post('/api/upload-banner', requireAdmin, parseBannerUpload, async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, message: 'Wybierz baner PNG, JPG lub WebP.' });
    let banners = await readJson('banners.json');
    if (!Array.isArray(banners)) banners = [];
    const b = { id: Date.now(), path: '/src/banners/' + req.file.filename };
    banners.push(b);
    await writeJson('banners.json', banners);
    res.json({ success: true, banner: b });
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
app.delete('/api/promotions/:barcode', requireAdmin, async (req, res) => {
    let promos = await readJson('promotions.json');
    await writeJson('promotions.json', promos.filter(p => p.barcode !== req.params.barcode));
    res.json({ success: true });
});
app.get('/api/loyalty-cards', async (req, res) => res.json(await readJson('loyaltyCards.json')));
app.post('/api/loyalty-cards', requireAdmin, async (req, res) => {
    let cards = await readJson('loyaltyCards.json');
    const barcode = req.body?.barcode;
    if (typeof barcode !== 'string' || !/^[A-Za-z0-9._-]{1,32}$/.test(barcode)) return res.status(400).json({ success: false, message: 'Nieprawidłowy kod karty.' });
    if (!cards.includes(barcode)) cards.push(barcode);
    await writeJson('loyaltyCards.json', cards);
    res.json({ success: true });
});
app.delete('/api/loyalty-cards/:barcode', requireAdmin, async (req, res) => {
    let cards = await readJson('loyaltyCards.json');
    await writeJson('loyaltyCards.json', cards.filter(c => c !== req.params.barcode));
    res.json({ success: true });
});

// --- SETTINGS & EMPLOYEES ---
app.get('/api/settings', async (req, res) => res.json(await readJson('settings.json')));
app.post('/api/settings', requireAdmin, async (req, res) => res.json({ success: await writeJson('settings.json', req.body) }));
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
    const [prods, promos, cards] = await Promise.all([readJson('products.json'), readJson('promotions.json'), readJson('loyaltyCards.json')]);
    if (cards.includes(req.params.barcode)) return res.json({ success: true, isLoyaltyCard: true, message: 'Moja Karta Klienta' });
    const p = prods.find(x => x.barcode === req.params.barcode);
    if (p) {
        const promo = promos.find(x => x.barcode === p.barcode);
        if (promo) { p.promotionPrice = promo.newPrice; p.cardOnly = promo.cardOnly; }
        return res.json({ success: true, isLoyaltyCard: false, product: p });
    }
    res.json({ success: false });
});

app.post('/api/transaction', async (req, res) => {
    const posId = getPosId(req);
    const payload = req.body || {};
    if (!posId || !Array.isArray(payload.items) || payload.items.length === 0 || !['GOTÓWKA', 'KARTA', 'BLIK'].includes(payload.method)) {
        return res.status(400).json({ success: false, message: 'Nieprawidłowe dane transakcji.' });
    }
    if (isMaintenance) return res.status(503).json({ success: false, message: 'Sklep jest w trybie serwisowym i nie przyjmuje transakcji.' });
    const terminalStatus = posStatuses.get(posId);
    const terminalUpdate = updateCommand?.targets.find(item => item.posId === posId);
    const updateInProgress = terminalUpdate && !['completed', 'not-needed'].includes(terminalUpdate.state);
    const canFinishOpenSale = ['requested', 'draining'].includes(terminalUpdate?.state)
        && terminalStatus?.saleActive === true
        && typeof terminalStatus.saleId === 'string'
        && payload.saleId === terminalStatus.saleId;
    if (updateInProgress && !canFinishOpenSale) {
        return res.status(409).json({ success: false, message: 'Kasa nie rozpoczyna nowych transakcji podczas aktualizacji.' });
    }
    if (terminalStatus && ['maintenance', 'checking', 'downloading', 'installing', 'restarting', 'health-check', 'failed'].includes(terminalStatus.state) && !canFinishOpenSale) {
        return res.status(409).json({ success: false, message: 'Kasa jest w trybie aktualizacji i nie przyjmuje transakcji.' });
    }
    const buyerNip = String(payload.buyerNip || '').replace(/[\s-]/g, '');
    if (buyerNip && !isValidNip(buyerNip)) return res.status(400).json({ success: false, message: 'Nieprawidłowy NIP nabywcy.' });
    const [products, promotions, cards] = await Promise.all([readJson('products.json'), readJson('promotions.json'), readJson('loyaltyCards.json')]);
    const hasLoyaltyCard = typeof payload.loyaltyCardCode === 'string' && cards.includes(payload.loyaltyCardCode);
    const usedApprovals = [];
    const transactionItems = [];
    let total = 0;
    const failTransaction = (status, message) => {
        usedApprovals.forEach(approval => { delete approval.reserving; });
        return res.status(status).json({ success: false, message });
    };
    for (const line of payload.items) {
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
        const promotion = promotions.find(item => item.barcode === product.barcode);
        const promotionActive = promotion && (!promotion.cardOnly || hasLoyaltyCard);
        const unitPrice = promotionActive ? Number(promotion.newPrice) : Number(product.price);
        total += quantity * unitPrice;
        transactionItems.push({ barcode: product.barcode, name: product.name, quantity, unit: product.unit, unitPrice, minimumAge: minimumAge || null, ageApprovalId: minimumAge ? line.ageApprovalId : null });
    }
    const transaction = {
        id: crypto.randomUUID(), storeId: STORE_ID, posId,
        date: new Date().toISOString(), method: payload.method,
        buyerNip: buyerNip || null, total: Number(total.toFixed(2)),
        items: transactionItems, ageApprovalIds: usedApprovals.map(approval => approval.id)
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
    res.json({ success: true, transactionId: transaction.id, total: transaction.total, date: transaction.date, items: transaction.items });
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

app.get('/api/pos/status', requireManager, (req, res) => {
    const now = Date.now();
    const terminals = [...posStatuses.values()].map(status => ({ ...status, online: now - Date.parse(status.lastSeen) < 30_000 })).sort((a, b) => a.posId.localeCompare(b.posId));
    res.json({ terminals, update: updateCommand });
});

app.post('/api/pos/update/start', requireManager, async (req, res) => {
    if (updateCommand && updateCommand.targets.some(target => !['completed', 'failed', 'not-needed'].includes(target.state))) {
        return res.status(409).json({ success: false, message: 'Aktualizacja jest już w toku.' });
    }
    const online = [...posStatuses.values()].filter(status => Date.now() - Date.parse(status.lastSeen) < 30_000).map(status => status.posId);
    const requested = Array.isArray(req.body?.posIds) ? req.body.posIds.filter(id => online.includes(id)) : online;
    if (!requested.length) return res.status(409).json({ success: false, message: 'Nie ma kas online do aktualizacji.' });
    updateCommand = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), requestedBy: req.employee.id, targets: [...new Set(requested)].map(posId => ({ posId, state: 'queued', stage: 'Oczekuje', progress: 0 })) };
    await recordAudit('pos_update_started', req, { updateId: updateCommand.id, posIds: requested });
    res.json({ success: true, updateId: updateCommand.id, targets: updateCommand.targets });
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
    const allowed = ['ready', 'sale-active', 'draining', 'maintenance', 'checking', 'downloading', 'installing', 'restarting', 'health-check', 'failed'];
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
    const server = app.listen(PORT, HOST, () => {
        console.log(`Store server running on http://${HOST}:${PORT} (${STORE_ID})`);
        resolve(server);
    });
    server.on('error', reject);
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

module.exports = { app, ready };
