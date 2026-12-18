const fs = require('node:fs');
const path = require('node:path');

const platform = process.argv[2];
if (!['linux', 'win'].includes(platform)) {
    console.error('Usage: node scripts/verify-update-metadata.js <linux|win>');
    process.exit(2);
}

const outputDir = process.argv[3] || path.join(process.cwd(), 'dist');
const metadataName = platform === 'linux' ? 'latest-linux.yml' : 'latest.yml';
const metadataPath = path.join(outputDir, metadataName);
if (!fs.existsSync(metadataPath)) throw new Error(`Missing update metadata: ${metadataPath}`);

const metadata = fs.readFileSync(metadataPath, 'utf8');
const version = require('../package.json').version;
if (!new RegExp(`^version: ${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(metadata)) {
    throw new Error(`${metadataName} does not describe package version ${version}`);
}

const urls = [...metadata.matchAll(/^\s*-\s+url:\s+([^\s]+)\s*$/gm)].map(match => decodeURIComponent(match[1]));
if (!urls.length) throw new Error(`${metadataName} contains no downloadable file URLs`);
for (const url of urls) {
    const file = path.join(outputDir, path.basename(url));
    if (!fs.existsSync(file)) throw new Error(`${metadataName} points to a missing asset: ${url}`);
}

// Kanały aktualizacji (LTS / Beta) realizowane są przez allowPrerelease.
// Ustawienie autoUpdater.channel na nazwę własnego kanału powoduje, że
// electron-updater szuka pliku <kanał>-linux.yml, którego release nie zawiera
// (ERR_UPDATER_CHANNEL_FILE_NOT_FOUND) — kasa przerywała aktualizację.
const mainSource = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
const customChannel = mainSource.match(/autoUpdater\.channel\s*=\s*['"]([^'"]+)['"]/);
if (customChannel) {
    throw new Error(`main.js sets autoUpdater.channel to "${customChannel[1]}" — electron-updater would look for ${customChannel[1]}-linux.yml. Use allowPrerelease instead.`);
}

// electron-updater v6 nie ma pola autoUpdater.downloadedUpdate — zostało
// usunięte, a getter 'installerPath' służy do sprawdzenia pobranego pakietu.
// Użycie nieistniejącego pola blokowało instalację aktualizacji.
if (/autoUpdater\.downloadedUpdate\b/.test(mainSource)) {
    throw new Error('main.js uses autoUpdater.downloadedUpdate, which does not exist in electron-updater v6. Use autoUpdater.installerPath instead.');
}

console.log(`${metadataName}: v${version}, ${urls.length} asset(s) verified`);
