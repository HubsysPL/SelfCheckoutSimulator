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

console.log(`${metadataName}: v${version}, ${urls.length} asset(s) verified`);
