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
    res.set('Content-Type', 'application/zip');
    res.set('Content-Disposition', `attachment; filename=backup-${Date.now()}.zip`);
    res.send(zip.toBuffer());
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
