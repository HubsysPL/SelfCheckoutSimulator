const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const projectRoot = path.resolve(__dirname, '..');
const scripts = ['main.js', 'preload.js', 'server.js', 'server-update-helper.js', 'scripts-js.js', 'src/themes.js', 'scripts/verify-server-bundle.js'];
const adminHtml = fs.readFileSync(path.join(projectRoot, 'public/admin/index.html'), 'utf8');
const inlineScript = adminHtml.match(/<script>([\s\S]*?)<\/script>/i)?.[1];
if (!inlineScript) throw new Error('Admin panel inline script was not found.');

const temporaryScript = path.join(os.tmpdir(), `self-checkout-admin-${process.pid}.js`);
try {
    fs.writeFileSync(temporaryScript, inlineScript);
    scripts.push(temporaryScript);
    for (const script of scripts) {
        const result = spawnSync(process.execPath, ['--check', script], { encoding: 'utf8' });
        if (result.status !== 0) {
            process.stderr.write(result.stderr || result.stdout);
            process.exitCode = result.status || 1;
            return;
        }
    }
    console.log(`Syntax OK: ${scripts.length} JavaScript files`);
} finally {
    fs.rmSync(temporaryScript, { force: true });
}
