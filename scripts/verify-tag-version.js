// Sprawdza, czy wersja w package.json zgadza się z nazwą taga.
// Używane lokalnie przed wypchnięciem taga i w CI (krok "Check release tag").
// Uruchomienie: node scripts/verify-tag-version.js [tag]
const path = require('node:path');

const tag = (process.argv[2] || process.env.GITHUB_REF_NAME || '').trim();
const version = require(path.join(__dirname, '..', 'package.json')).version;

if (!tag) {
    console.error('Brak nazwy taga. Użyj: node scripts/verify-tag-version.js v1.2.3');
    process.exit(1);
}

const tagVersion = tag.replace(/^v/, '');
if (tagVersion !== version) {
    console.error(`Niezgodność wersji: tag ${tag} (${tagVersion}) vs package.json (${version}).`);
    console.error('Zaktualizuj "version" w package.json przed wypchnięciem taga.');
    process.exit(1);
}

console.log(`Wersja taga zgodna: ${tag} → ${version}`);
