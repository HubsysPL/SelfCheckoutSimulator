#!/usr/bin/python3
"""Root-owned, fixed-target updater for the Self Checkout Simulator .deb."""
import grp
import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
import urllib.request
from pathlib import Path

REPOSITORY = "HubsysPL/SelfCheckoutSimulator"
STATUS = Path("/var/lib/self-checkout-server/update-status.json")
REQUEST = Path("/var/lib/self-checkout-server/update-control/request")
CACHE = Path("/var/cache/self-checkout-server")
PACKAGE = "self-checkout-server"


def write_status(state, stage, progress=0, **extra):
    payload = {"state": state, "stage": stage, "progress": max(0, min(100, int(progress))), **extra}
    STATUS.parent.mkdir(parents=True, exist_ok=True)
    fd, temp_name = tempfile.mkstemp(prefix=".update-status-", dir=STATUS.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            json.dump(payload, file, ensure_ascii=False)
            file.write("\n")
            file.flush()
            os.fsync(file.fileno())
        os.chown(temp_name, 0, grp.getgrnam("selfcheckout").gr_gid)
        os.chmod(temp_name, 0o640)
        os.replace(temp_name, STATUS)
    finally:
        try:
            os.unlink(temp_name)
        except FileNotFoundError:
            pass


def github_json(url):
    request = urllib.request.Request(url, headers={"Accept": "application/vnd.github+json", "User-Agent": "SelfCheckoutSimulator-Updater"})
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)


def package_version():
    return subprocess.check_output(["dpkg-query", "-W", "-f=${Version}", PACKAGE], text=True).strip()


def download_asset(asset, version):
    digest = str(asset.get("digest") or "")
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise RuntimeError("Wydanie nie zawiera prawidłowej sumy SHA-256 pakietu.")
    expected_name = f"self-checkout-server_{version}_amd64.deb"
    expected_url = f"https://github.com/{REPOSITORY}/releases/download/v{version}/{expected_name}"
    if asset.get("name") != expected_name or asset.get("browser_download_url") != expected_url:
        raise RuntimeError("Adres pakietu nie odpowiada oficjalnemu wydaniu.")
    CACHE.mkdir(parents=True, exist_ok=True)
    destination = CACHE / expected_name
    request = urllib.request.Request(expected_url, headers={"Accept": "application/octet-stream", "User-Agent": "SelfCheckoutSimulator-Updater"})
    sha = hashlib.sha256()
    with urllib.request.urlopen(request, timeout=120) as response, destination.open("wb") as output:
        total = int(response.headers.get("Content-Length", "0") or 0)
        received = 0
        while True:
            chunk = response.read(1024 * 1024)
            if not chunk:
                break
            output.write(chunk)
            sha.update(chunk)
            received += len(chunk)
            progress = min(85, round(received * 85 / total)) if total else 35
            write_status("downloading", "Pobieranie pakietu serwera", progress, latestVersion=version)
        output.flush()
        os.fsync(output.fileno())
    if f"sha256:{sha.hexdigest()}" != digest:
        destination.unlink(missing_ok=True)
        raise RuntimeError("Suma kontrolna pakietu .deb jest nieprawidłowa.")
    return destination


def main():
    try:
        request_stat = REQUEST.lstat()
    except FileNotFoundError:
        write_status("idle", "Brak aktywnej aktualizacji serwera", 0)
        return
    REQUEST.unlink()
    service_uid = int(subprocess.check_output(["id", "-u", "selfcheckout"], text=True).strip())
    if not stat.S_ISREG(request_stat.st_mode) or request_stat.st_uid != service_uid:
        raise RuntimeError("Żądanie aktualizacji ma nieprawidłowy format.")
    write_status("checking", "Sprawdzanie wydania serwera", 5)
    release = github_json(f"https://api.github.com/repos/{REPOSITORY}/releases/latest")
    tag = str(release.get("tag_name", ""))
    version = tag[1:] if tag.startswith("v") else tag
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise RuntimeError("Nie udało się odczytać wersji najnowszego wydania.")
    current = package_version()
    if subprocess.run(["dpkg", "--compare-versions", version, "gt", current]).returncode != 0:
        write_status("current", "Serwer ma już najnowszą wersję", 100, currentVersion=current)
        return
    name = f"self-checkout-server_{version}_amd64.deb"
    asset = next((item for item in release.get("assets", []) if item.get("name") == name), None)
    if not asset:
        raise RuntimeError(f"Wydanie {version} nie zawiera pakietu serwera .deb.")
    package = download_asset(asset, version)
    metadata = {
        field: subprocess.check_output(["dpkg-deb", "-f", str(package), field], text=True).strip()
        for field in ("Package", "Version", "Architecture")
    }
    if metadata != {"Package": PACKAGE, "Version": version, "Architecture": "amd64"}:
        raise RuntimeError("Pobrany pakiet ma nieoczekiwaną nazwę, wersję lub architekturę.")
    write_status("installing", "Instalowanie pakietu i restart usługi", 92, latestVersion=version)
    subprocess.run(["dpkg", "--install", str(package)], check=True)
    write_status("completed", f"Serwer uruchomił się w wersji {version}", 100, latestVersion=version)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        try:
            write_status("failed", f"Aktualizacja nie powiodła się: {error}", 0)
        except Exception:
            pass
        raise
