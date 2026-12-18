#!/bin/bash
set -euo pipefail

VERSION=${1:?usage: build-deb.sh VERSION NODE_VERSION NODE_TARBALL}
NODE_VERSION=${2:?usage: build-deb.sh VERSION NODE_VERSION NODE_TARBALL}
NODE_TARBALL=${3:?path to node-vXX-linux-x64.tar.xz required}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
STAGE="$ROOT/dist/deb-stage"
OUT="$ROOT/dist/self-checkout-server_${VERSION}_amd64.deb"
NODE_DIR="$ROOT/dist/node-v${NODE_VERSION}-linux-x64"

rm -rf "$STAGE" "$OUT" "$NODE_DIR"
mkdir -p "$ROOT/dist"
tar -xJf "$NODE_TARBALL" -C "$ROOT/dist"
trap 'rm -rf "$NODE_DIR"' EXIT
mkdir -p "$STAGE/DEBIAN" "$STAGE/usr/lib/self-checkout-server/app" "$STAGE/usr/lib/self-checkout-server/runtime/bin" "$STAGE/usr/lib/self-checkout-server/bin" "$STAGE/usr/lib/systemd/system" "$STAGE/etc/self-checkout-server" "$STAGE/usr/share/doc/self-checkout-server"

cp "$ROOT/server.js" "$ROOT/index.html" "$ROOT/scripts-js.js" "$ROOT/announcements.js" "$STAGE/usr/lib/self-checkout-server/app/"
node - "$VERSION" "$STAGE/usr/lib/self-checkout-server/app/package.json" "$ROOT" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const rootPackage = require(path.join(process.argv[4], 'package.json'));
const runtimeDependencies = ['adm-zip', 'cors', 'express', 'multer', 'xml2js'];
const dependencies = Object.fromEntries(runtimeDependencies.map(name => [name, rootPackage.dependencies[name]]));
fs.writeFileSync(process.argv[3], JSON.stringify({
  name: 'self-checkout-server',
  version: process.argv[2],
  private: true,
  license: 'MIT',
  main: 'server.js',
  dependencies
}, null, 2) + '\n');
NODE
cp -a "$ROOT/assets" "$ROOT/public" "$ROOT/src" "$ROOT/plugins" "$ROOT/node_modules" "$STAGE/usr/lib/self-checkout-server/app/"
rm -rf "$STAGE/usr/lib/self-checkout-server/app/node_modules/electron-updater"
cp "$NODE_DIR/bin/node" "$STAGE/usr/lib/self-checkout-server/runtime/bin/node"
chmod 0755 "$STAGE/usr/lib/self-checkout-server/runtime/bin/node"
cp "$NODE_DIR/LICENSE" "$STAGE/usr/share/doc/self-checkout-server/node-LICENSE"
cp "$ROOT/LICENSE" "$STAGE/usr/share/doc/self-checkout-server/project-LICENSE"
cp "$ROOT/assets/vendor/THIRD_PARTY_NOTICES.md" "$STAGE/usr/share/doc/self-checkout-server/THIRD_PARTY_NOTICES.md"
cp "$ROOT/packaging/deb/self-checkout-server.service" "$STAGE/usr/lib/systemd/system/"
cp "$ROOT/packaging/deb/self-checkout-server-update.service" "$STAGE/usr/lib/systemd/system/"
cp "$ROOT/packaging/deb/self-checkout-server-update.path" "$STAGE/usr/lib/systemd/system/"
cp "$ROOT/packaging/deb/update-package.py" "$STAGE/usr/lib/self-checkout-server/bin/"
chmod 0755 "$STAGE/usr/lib/self-checkout-server/bin/update-package.py"
cp "$ROOT/packaging/deb/server.env" "$STAGE/etc/self-checkout-server/"

cat > "$STAGE/DEBIAN/control" <<CONTROL
Package: self-checkout-server
Version: ${VERSION}
Section: web
Priority: optional
Architecture: amd64
Depends: systemd, python3, adduser, libc6 (>= 2.28), libstdc++6, libgcc-s1
Maintainer: HubsysPL
Description: Self Checkout Simulator store server
 Standalone Linux service for the configurable self-checkout simulator.
CONTROL
cp "$ROOT/packaging/deb/postinst" "$STAGE/DEBIAN/postinst"
cp "$ROOT/packaging/deb/prerm" "$STAGE/DEBIAN/prerm"
cp "$ROOT/packaging/deb/postrm" "$STAGE/DEBIAN/postrm"
chmod 0755 "$STAGE/DEBIAN/postinst" "$STAGE/DEBIAN/prerm" "$STAGE/DEBIAN/postrm"
cat > "$STAGE/DEBIAN/conffiles" <<'CONFFILES'
/etc/self-checkout-server/server.env
CONFFILES

dpkg-deb --root-owner-group --build "$STAGE" "$OUT"
printf 'Built %s\n' "$OUT"
