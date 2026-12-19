// Kontrola typu zmiany wersji względem poprzedniego taga (docs/VERSIONING.md).
// Uwzględnia kanały wydania: LTS (wersje stabilne) i Beta (pre-release -beta.N).
//
// Uruchomienie: node scripts/verify-version-bump.js [poprzedni-tag | bieżący-tag]
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const version = require(path.join(root, 'package.json')).version;

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

// Pliki, w których zmiana dotyczy kontraktu publicznego:
// API serwera, format danych sklepu, kontrakt wtyczek, proces główny aplikacji.
const CONTRACT_FILES = [
    /^server\.js$/,
    /^main\.js$/,
    /^preload\.js$/,
    /^src\/[^/]+\.json$/,
    /^plugins\/[^/]+\/manifest\.json$/
];

const CHANNEL_BETA = 'beta';

/** Rozbija wersję na core i części pre-release (semver). */
function parseVersion(value) {
    const [core, pre] = String(value).trim().split('-');
    const [major, minor, patch] = core.split('.').map(Number);
    const preParts = pre ? pre.split('.').map(part => (/^\d+$/.test(part) ? Number(part) : part)) : [];
    return { major, minor, patch, pre: preParts, channel: preParts.length ? String(preParts[0]) : '' };
}

/** Porównuje części pre-release wg semver (brak pre > jest pre). */
function comparePre(a, b) {
    if (!a.length && !b.length) return 0;
    if (!a.length) return 1;
    if (!b.length) return -1;
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const x = a[i];
        const y = b[i];
        if (x === undefined) return -1;
        if (y === undefined) return 1;
        const xIsNumber = typeof x === 'number';
        const yIsNumber = typeof y === 'number';
        if (xIsNumber && yIsNumber) { if (x !== y) return x < y ? -1 : 1; continue; }
        if (xIsNumber) return -1;
        if (yIsNumber) return 1;
        if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
}

/** Porównuje dwie wersje semver (z pre-release) — -1, 0, 1. */
function compareVersions(left, right) {
    const a = parseVersion(left);
    const b = parseVersion(right);
    for (const key of ['major', 'minor', 'patch']) {
        if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
    }
    return comparePre(a.pre, b.pre);
}

const argTag = (process.argv[2] || '').trim();
const currentTag = `v${version}`;
// W CI (GITHUB_REF_NAME) przekazywany jest bieżący tag wydania — wtedy szukamy poprzedniego taga.
const previousTag = (argTag && argTag !== currentTag && argTag !== version)
    ? argTag
    : (() => {
        try { return git('describe', '--tags', '--abbrev=0', `--exclude=${currentTag}`); } catch { return null; }
    })();

if (!previousTag) {
    console.log('Brak poprzedniego taga — pomijam kontrolę typu zmiany.');
    process.exit(0);
}

const previousVersion = JSON.parse(git('show', `${previousTag}:package.json`)).version;
const changed = git('diff', '--name-only', `${previousTag}..HEAD`).split('\n').filter(Boolean);
const messages = git('log', '--format=%B', `${previousTag}..HEAD`).split('\n\n').filter(Boolean);
const contractChanged = changed.filter(file => CONTRACT_FILES.some(pattern => pattern.test(file)));
const breaking = messages.some(message => /BREAKING[ -]CHANGE/i.test(message));

const current = parseVersion(version);
const previous = parseVersion(previousVersion);

// Kanał wydania: brak sufiksu = LTS (stabilne), '-beta.N' = Beta (pre-release).
const channel = current.channel || 'lts';
const previousChannel = previous.channel || 'lts';
const isBeta = current.channel === CHANNEL_BETA;

console.log(`Poprzedni tag: ${previousTag} (${previousVersion}, kanał ${previousChannel})`);
console.log(`Nowa wersja:   ${version} (kanał ${channel})`);

if (compareVersions(version, previousVersion) <= 0) {
    console.error(`BŁĄD: wersja ${version} nie jest wyższa od poprzedniej ${previousVersion} — numeracja musi rosnąć.`);
    process.exit(1);
}

if (isBeta && previousChannel !== CHANNEL_BETA
    && `${current.major}.${current.minor}.${current.patch}` === `${previous.major}.${previous.minor}.${previous.patch}`) {
    console.error(`BŁĄD: beta ${version} nie może być wydana po stabilnej ${previousVersion} tej samej wersji.`);
    process.exit(1);
}

// Kolejne bety tej samej wersji docelowej — dozwolone (numer beta rośnie).
const sameCore = current.major === previous.major && current.minor === previous.minor && current.patch === previous.patch;
let required = 'patch';
let reason = '';
if (breaking) {
    required = 'major';
    reason = 'commit zawiera BREAKING CHANGE';
} else if (contractChanged.length) {
    required = 'minor';
    reason = `zmiana kontraktu publicznego: ${contractChanged.join(', ')}`;
} else if (current.major > previous.major || current.minor > previous.minor) {
    required = 'minor';
    reason = 'nowa funkcja';
} else if (sameCore && isBeta && previousChannel === CHANNEL_BETA) {
    required = 'prerelease';
    reason = 'kolejna beta tej samej wersji docelowej';
} else {
    required = 'patch';
    reason = 'poprawka';
}

let actual = 'patch';
if (current.major > previous.major) actual = 'major';
else if (current.major === previous.major && current.minor > previous.minor) actual = 'minor';
else if (sameCore) actual = isBeta ? 'prerelease' : 'stable';

console.log(`Zmienione pliki kontraktu: ${contractChanged.length ? contractChanged.join(', ') : 'brak'}`);
console.log(`Typ zmiany wykryty: ${actual} (${reason || 'brak zmian kontraktu'})`);
console.log(`Wymagany minimalny typ: ${required}`);

const fails = [];
if (required === 'major' && actual !== 'major') fails.push(`${reason} wymaga wersji MAJOR (x.0.0)`);
if (required === 'minor' && actual === 'patch') fails.push(`${reason} wymaga co najmniej wersji MINOR (1.x.0)`);
if (actual === 'major' && !breaking) fails.push('wersja MAJOR wymaga opisu "BREAKING CHANGE:" w commicie');
if (required === 'prerelease' && actual !== 'prerelease' && actual !== 'stable') fails.push('kolejna beta wymaga wzrostu numeru beta');
if (actual === 'stable' && previousChannel === CHANNEL_BETA && !sameCore) {
    fails.push('wersja stabilna po pre-release innej wersji docelowej');
}

if (fails.length) {
    for (const message of fails) console.error(`BŁĄD: ${message}.`);
    process.exit(1);
}

console.log(`OK: typ zmiany ${actual} (kanał ${channel}) jest zgodny z konwencją (docs/VERSIONING.md).`);
