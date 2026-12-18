const fs = require('node:fs');
const path = require('node:path');
const AdmZip = require('adm-zip');

const archivePath = path.resolve(process.argv[2] || '');
if (!process.argv[2] || !fs.existsSync(archivePath)) throw new Error('Podaj istniejącą paczkę serwera ZIP.');
const zip = new AdmZip(archivePath);
const entries = zip.getEntries().filter(entry => !entry.isDirectory);
const names = new Set(entries.map(entry => entry.entryName.replace(/\\/g, '/')));
const required = [
    'package.json', 'package-lock.json', 'server.js', 'server-update-helper.js',
    'index.html', 'scripts-js.js', 'announcements.js', 'public/admin/index.html',
    'assets/vendor/bootstrap.bundle.min.js', 'src/products.json',
    'src/js/on-screen-keyboard.js', 'plugins/payment-terminal-simulator/manifest.json',
    'plugins/payment-terminal-simulator/payment-terminal.js',
    'node_modules/express/package.json', 'node_modules/multer/package.json', 'node_modules/adm-zip/package.json'
];
const missing = required.filter(name => !names.has(name));
if (missing.length) throw new Error(`Paczka serwera nie zawiera: ${missing.join(', ')}`);
if (entries.some(entry => /(^|\/)data(\/|$)/.test(entry.entryName.replace(/\\/g, '/')))) throw new Error('Paczka nie może zawierać danych sklepu.');
const packageInfo = JSON.parse(zip.getEntry('package.json').getData().toString('utf8'));
if (!/^\d+\.\d+\.\d+$/.test(packageInfo.version)) throw new Error('Paczka serwera ma nieprawidłową wersję.');
console.log(`Server bundle OK: ${packageInfo.version}`);
