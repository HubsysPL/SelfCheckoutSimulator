# Self Checkout Simulator

[![Wydanie GitHub](https://img.shields.io/github/v/release/HubsysPL/SelfCheckoutSimulator?label=wydanie&color=2563eb)](https://github.com/HubsysPL/SelfCheckoutSimulator/releases)
[![Release CI](https://img.shields.io/github/actions/workflow/status/HubsysPL/SelfCheckoutSimulator/release.yml?label=build)](https://github.com/HubsysPL/SelfCheckoutSimulator/actions/workflows/release.yml)
[![Licencja MIT](https://img.shields.io/badge/licencja-MIT-16a34a.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-339933.svg)](https://nodejs.org/)
[![Platformy](https://img.shields.io/badge/platformy-Linux%20%7C%20Windows-475569.svg)](#platformy)
[![Zgłoś błąd](https://img.shields.io/github/issues/HubsysPL/SelfCheckoutSimulator?label=zg%C5%82o%C5%9B%20b%C5%82%C4%85d)](https://github.com/HubsysPL/SelfCheckoutSimulator/issues)

Konfigurowalny symulator kasy samoobsługowej dla systemów **Windows** i **Linux**. Obsługuje lokalne środowisko testowe oraz tryb wielostanowiskowy (kilka kas POS i terminali płatniczych podłączonych do jednego serwera sklepu).

> [!NOTE]
> Projekt jest środowiskiem demonstracyjnym i edukacyjnym — nie łączy się z prawdziwym operatorem płatniczym, drukarką fiskalną ani zewnętrznym systemem magazynowym.

---

## Dokumentacja projektu

Wszystkie dokumenty projektu w jednym miejscu:

| Dokument | Zakres |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Budowa aplikacji, podział serwer/POS, przepływ danych i bezpieczeństwo |
| [docs/PLUGINS.md](docs/PLUGINS.md) | Dokumentacja dla twórców wtyczek (`manifest.json`, paczki `.zip`, API, publikacja) |
| [docs/PAYMENT_TERMINAL_EMULATOR.md](docs/PAYMENT_TERMINAL_EMULATOR.md) | Założenia i scenariusze emulatora terminala płatniczego |
| [docs/NETWORKING.md](docs/NETWORKING.md) | Konfiguracja sieciowa, LAN oraz tunele WireGuard VPN |
| [docs/VERSIONING.md](docs/VERSIONING.md) | Zasady wersjonowania SemVer oraz kanały **LTS** i **Beta** |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Plan rozwoju i kolejne etapy projektu |

---

## Platformy

- **Windows 10 / 11** (64-bit, instalator NSIS)
- **Linux — klient POS** (64-bit AppImage)
- **Linux — serwer sklepu** (64-bit pakiet Debian `.deb`)

---

## Uruchomienie ze źródeł

Wymagania: **Node.js 22 lub nowszy** oraz `npm`.

```sh
npm ci
npm start
```

W trybie deweloperskim serwer i kasa działają na tym samym komputerze (serwer domyślnie nasłuchuje wyłącznie na `127.0.0.1`):

- **Kasa POS:** `http://127.0.0.1:3000/pos`
- **Panel administratora:** `http://127.0.0.1:3000/admin`
- **Osobny terminal płatniczy:** `http://127.0.0.1:3000/terminal?posId=POS-01`
- **Panel Klienta (po włączeniu wtyczki `customer-portal`):** `http://127.0.0.1:3000/klient`

Domyślny demonstracyjny PIN administratora to `1234`. Przed udostępnieniem panelu w sieci zmień go w nagłówku panelu (**🔑 Zmień PIN**) lub ustaw `INITIAL_ADMIN_PIN` przy pierwszym starcie. PIN kasjera ma 4–8 cyfr, a kierownika/administratora 6–8 cyfr (PIN-y są przechowywane jako solone hashe `scrypt`).

---

## Główne funkcje i moduły

- **Kasa samoobsługowa POS (`/pos`)** — skanowanie kodów kreskowych (lub ręczne wpisanie EAN-13), produkty na wagę, promocje (w tym tylko z Kartą Klienta), weryfikacja wieku (PIN pracownika), blokada kasy podczas interwencji/pomocy, opcjonalny NIP nabywcy, stawki VAT `0% / 5% / 8% / 23%` i niefiskalny e-paragon z kodem kreskowym Code 39.
- **Panel administratora (`/admin`)** — zarządzanie produktami (w tym import/eksport CSV/JSON) i **kategoriami** (ikony, kolejność, zmiana nazwy), promocjami, kartami lojalnościowymi, jednostkami reklamowymi, pracownikami, stanowiskami POS, terminalami płatniczymi, repozytorium transakcji (KPI dnia, podgląd/druk paragonu) i raportami dobowymi.
- **Osobny emulator terminala płatniczego `hubpay Desk/700` (`/terminal`)** — uruchamiany w osobnym oknie/na osobnym ekranie i komunikujący się na żywo z kasą POS:
  - obsługa płatności **kartą** (zbliżeniowo NFC i chip + PIN powyżej progu kwotowego) oraz **BLIK** (wpisywanie 6-cyfrowego kodu na klawiaturze 4×4 terminala),
  - podgląd skanowanego koszyka na żywo oraz wyświetlanie reklam w trybie wolnym,
  - zdalna aktualizacja oprogramowania z Panelu Admina, ikony statusu sieci/zasilania i ekran startowy z easter eggiem.
- **Katalog Wtyczek + Panel Klienta (`/klient`)** — obsługa wtyczek lokalnych, wgrywanych z paczek `.zip` oraz pobieranych ze zdalnego rejestru (`registry.json` z weryfikacją `sha256`). Opcjonalna wtyczka `customer-portal` udostępnia klientom logowanie numerem Karty Klienta, historię e-paragonów, podsumowanie oszczędności i cyfrową kartę z kodem kreskowym.
- **Nagłośnienia i komunikaty głosowe** (`announcements.js`) — cykliczne komunikaty sklepowe i komunikaty zdarzeń kasy (skanowanie, płatność, wezwanie pomocy, bramka wyjściowa) oraz natychmiastowe nadawanie z panelu. Własne nagrania `.wav` / `.mp3` można wgrać w panelu lub wygenerować np. na [ttsmaker.com/pl](https://ttsmaker.com/pl).
- **Klawiatura ekranowa i dźwięki UI** (`on-screen-keyboard.js`) — wspólna klawiatura dotykowa dla pól PIN/EAN/NIP oraz krótkie sygnały dźwiękowe w Web Audio.

---

## Wdrożenie sieciowe (wiele kas + serwer sklepu)

Docelowo serwer sklepu uruchamia się na osobnym komputerze lub maszynie wirtualnej, a kasy POS oraz stanowisko administratora łączą się z nim po sieci LAN lub przez tunele **WireGuard VPN** (szczegóły w [docs/NETWORKING.md](docs/NETWORKING.md)).

### Instalacja serwera z pakietu `.deb` (Linux)

Pakiet `self-checkout-server_<wersja>_amd64.deb` z [GitHub Releases](https://github.com/HubsysPL/SelfCheckoutSimulator/releases) zawiera środowisko Node.js 26 LTS, działa jako usługa systemowa `self-checkout-server`, trzyma pliki programu w `/usr/lib/self-checkout-server`, konfigurację w `/etc/self-checkout-server/server.env`, a dane sklepu w `/var/lib/self-checkout-server/data`.

```sh
sudoedit /etc/self-checkout-server/server.env
sudo systemctl restart self-checkout-server
```

### Przykładowa konfiguracja LAN / WireGuard

```sh
# /etc/self-checkout-server/server.env
APP_HOST=0.0.0.0           # lub adres tunelu WireGuard, np. 10.77.0.1
APP_PORT=3000
STORE_ID=STORE-01
INITIAL_ADMIN_PIN=123456   # używane tylko przy pierwszym starcie czystej bazy
```

Ogranicz dostęp do portu `3000` na zaporze do zaufanej podsieci LAN lub interfejsu WireGuard:

```sh
# ufw
sudo ufw allow from 192.168.100.0/24 to any port 3000 proto tcp comment 'Self Checkout Simulator'

# firewalld
sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="192.168.100.0/24" port port="3000" protocol="tcp" accept'
sudo firewall-cmd --reload
```

### Uruchomienie kolejnej kasy POS ze źródeł

Linux:

```sh
SERVER_URL=http://10.77.0.1:3000 POS_ID=POS-02 npm start
```

Windows (PowerShell):

```powershell
$env:SERVER_URL = "http://10.77.0.1:3000"
$env:POS_ID = "POS-02"
npm start
```

> [!IMPORTANT]
> Tryb sieciowy opiera się na jednym serwerze Node.js i plikach JSON — w środowisku produkcyjnym/testowym w sieci chroń go zaporą lub VPN-em WireGuard oraz reverse proxy HTTPS (`APP_SECURE_COOKIE=true`).

---

## Budowanie paczek, wydania i aktualizacje

Lokalna budowa instalatora dla bieżącego systemu:

```sh
npm run dist
```

Gotowe paczki trafiają do katalogu `dist/`. Zasady wersjonowania (SemVer, kanały **LTS** i **Beta**) są opisane w [docs/VERSIONING.md](docs/VERSIONING.md), a gotowe wydania publikowane są w [GitHub Releases](https://github.com/HubsysPL/SelfCheckoutSimulator/releases).

---

## Zgłaszanie błędów i propozycji

Znalazłeś błąd, problem z działaniem lub masz pomysł na nową funkcję/wtyczkę?

👉 **Zgłoś problem na GitHubie:** [HubsysPL/SelfCheckoutSimulator/issues](https://github.com/HubsysPL/SelfCheckoutSimulator/issues)

W zgłoszeniu warto podać:
1. Wersję aplikacji lub serwera (np. `v1.2.0`) i system operacyjny (Windows / Linux `.deb` / AppImage / źródła).
2. Krótkie kroki do odtworzenia problemu (np. na `/pos`, `/terminal` lub `/admin`).
3. Zrzut ekranu lub komunikat błędu z konsoli / logów usługi (`journalctl -u self-checkout-server`).

---

## Autor i licencja

- **Autor i rozwój:** **Łukasz Skowroński** — [lukaszskowronski.pl](https://lukaszskowronski.pl)
- **Kod źródłowy:** [github.com/HubsysPL/SelfCheckoutSimulator](https://github.com/HubsysPL/SelfCheckoutSimulator)
- **Licencja:** [MIT](LICENSE)

Panel administratora korzysta lokalnie z biblioteki Bootstrap na licencji MIT — szczegóły w [assets/vendor/THIRD_PARTY_NOTICES.md](assets/vendor/THIRD_PARTY_NOTICES.md).
