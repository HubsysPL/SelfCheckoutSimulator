const express = require('express');
const cors = require('cors');
const fs = require('fs/promises');
const path = require('path');
const multer = require('multer');
const AdmZip = require('adm-zip');

const app = express();
const PORT = Number(process.env.APP_PORT || 3000);
const VERSION = require('./package.json').version;
const DATA_DIR = process.env.APP_DATA_DIR || path.join(__dirname, 'src');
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

app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public/admin')));
app.use(express.static(__dirname));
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

async function ensureDirs() {
    try {
        await fs.mkdir(path.join(DATA_DIR, 'images'), { recursive: true });
        await fs.mkdir(path.join(DATA_DIR, 'banners'), { recursive: true });
        await fs.mkdir(MEDIA_DIR, { recursive: true });
        await fs.mkdir(VOICE_DIR, { recursive: true });
        for (const filename of ['products.json', 'promotions.json', 'loyaltyCards.json', 'settings.json', 'employees.json', 'banners.json']) {
            const target = path.join(DATA_DIR, filename);
            try { await fs.access(target); }
            catch { await fs.copyFile(path.join(__dirname, 'src', filename), target); }
        }
    } catch (e) {}
}
async function readJson(filename) {
    try {
        const data = await fs.readFile(path.join(DATA_DIR, filename), 'utf-8');
        return JSON.parse(data);
    } catch (error) { return []; }
}

async function writeJson(filename, data) {
    try {
        await fs.writeFile(path.join(DATA_DIR, filename), JSON.stringify(data, null, 2), 'utf-8');
        return true;
    } catch (error) { return false; }
}

async function readVoiceConfig() {
    try { return JSON.parse(await fs.readFile(path.join(DATA_DIR, 'voiceMessages.json'), 'utf-8')); }
    catch (error) { return {}; }
}

// --- SYSTEM API ---
app.get('/api/system/status', (req, res) => {
    res.json({ version: VERSION, maintenance: isMaintenance, uptime: process.uptime() });
});

app.post('/api/system/maintenance', (req, res) => {
    isMaintenance = req.body.active;
    res.json({ success: true, maintenance: isMaintenance });
});

app.get('/api/system/backup', async (req, res) => {
    const zip = new AdmZip();
    const files = ['products.json', 'promotions.json', 'loyaltyCards.json', 'settings.json', 'employees.json', 'banners.json'];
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
app.post('/api/voice-messages/:id', (req, res, next) => {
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
app.delete('/api/voice-messages/:id', async (req, res) => {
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
    const { pin } = req.body;
    const employees = await readJson('employees.json');
    const employee = employees.find(e => e.pin === pin);
    if (employee) res.json({ success: true, name: employee.name });
    else res.status(401).json({ success: false });
});

// --- PRODUCTS ---
app.get('/api/products', async (req, res) => res.json(await readJson('products.json')));
app.post('/api/products', async (req, res) => {
    let products = await readJson('products.json');
    const existing = products.findIndex(p => p.barcode === req.body.barcode);
    if (existing > -1) products[existing] = req.body; else products.push(req.body);
    await writeJson('products.json', products);
    res.json({ success: true });
});
app.delete('/api/products/:barcode', async (req, res) => {
    let products = await readJson('products.json');
    await writeJson('products.json', products.filter(p => p.barcode !== req.params.barcode));
    res.json({ success: true });
});

// --- BANNER & LOGO UPLOAD ---
app.post('/api/upload-product-image', upload.single('image'), (req, res) => res.json({ success: true, imagePath: '/src/images/' + req.file.filename }));
app.post('/api/upload-logo', upload.single('logo'), (req, res) => res.json({ success: true, logoPath: '/media/' + req.file.filename }));
app.get('/api/banners', async (req, res) => res.json(await readJson('banners.json')));
app.post('/api/upload-banner', upload.single('banner'), async (req, res) => {
    let banners = await readJson('banners.json');
    if (!Array.isArray(banners)) banners = [];
    const b = { id: Date.now(), path: '/src/banners/' + req.file.filename };
    banners.push(b);
    await writeJson('banners.json', banners);
    res.json({ success: true, banner: b });
});
app.delete('/api/banners/:id', async (req, res) => {
    let banners = await readJson('banners.json');
    await writeJson('banners.json', banners.filter(b => b.id != req.params.id));
    res.json({ success: true });
});

// --- PROMOS & CARDS ---
app.get('/api/promotions', async (req, res) => res.json(await readJson('promotions.json')));
app.post('/api/promotions', async (req, res) => {
    let promos = await readJson('promotions.json');
    const idx = promos.findIndex(p => p.barcode === req.body.barcode);
    if (idx > -1) promos[idx] = req.body; else promos.push(req.body);
    await writeJson('promotions.json', promos);
    res.json({ success: true });
});
app.delete('/api/promotions/:barcode', async (req, res) => {
    let promos = await readJson('promotions.json');
    await writeJson('promotions.json', promos.filter(p => p.barcode !== req.params.barcode));
    res.json({ success: true });
});
app.get('/api/loyalty-cards', async (req, res) => res.json(await readJson('loyaltyCards.json')));
app.post('/api/loyalty-cards', async (req, res) => {
    let cards = await readJson('loyaltyCards.json');
    if (!cards.includes(req.body.barcode)) cards.push(req.body.barcode);
    await writeJson('loyaltyCards.json', cards);
    res.json({ success: true });
});
app.delete('/api/loyalty-cards/:barcode', async (req, res) => {
    let cards = await readJson('loyaltyCards.json');
    await writeJson('loyaltyCards.json', cards.filter(c => c !== req.params.barcode));
    res.json({ success: true });
});

// --- SETTINGS & EMPLOYEES ---
app.get('/api/settings', async (req, res) => res.json(await readJson('settings.json')));
app.post('/api/settings', async (req, res) => res.json({ success: await writeJson('settings.json', req.body) }));
app.get('/api/employees', async (req, res) => res.json(await readJson('employees.json')));
app.post('/api/employees', async (req, res) => {
    let emps = await readJson('employees.json');
    emps.push(req.body); await writeJson('employees.json', emps); res.json({ success: true });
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

app.post('/api/transaction', (req, res) => res.json({ success: true, transactionId: Date.now() }));

ensureDirs().then(() => {
    app.listen(PORT, '127.0.0.1', () => console.log(`Server running on http://127.0.0.1:${PORT}`));
});
