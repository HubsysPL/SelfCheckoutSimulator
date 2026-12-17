# Self Checkout Simulator

A configurable self-checkout simulator for Windows and Linux. It supports a local demo or several POS clients connected to one store server. It does not connect to a retailer, payment provider, fiscal device or real inventory system.

## Platforms

- Windows 10 and 11 (64-bit)
- Linux POS client (64-bit AppImage)
- Linux store server (64-bit Debian package, `.deb`)

## Run from source

Requirements: Node.js 22 or newer and npm.

```sh
npm ci
npm start
```

W trybie developerskim serwer i kasa działają na tym samym komputerze. VPN nie jest wtedy potrzebny; serwer domyślnie nasłuchuje tylko na `127.0.0.1`.

The local demo admin PIN is `1234`. Change it in **System → Bezpieczeństwo konta** before using a network setup. Cashier PINs use 4–8 digits; manager and admin PINs use 6–8 digits. PINs are stored as salted scrypt hashes. Product age checks and transactions are simulated.

## One store with several POS terminals

Docelowo uruchom serwer sklepu na osobnym komputerze lub VM. Każda kasa oraz komputer administratora łączą się z nim przez własny peer WireGuard. `APP_HOST` wskazuje adres WireGuard serwera, a każda kasa ma własny `POS_ID`.

For a separate Linux store server, install the `self-checkout-server_<version>_amd64.deb` release package. It includes the Node.js 26 LTS runtime, runs as a system service, keeps program files under `/usr/lib/self-checkout-server`, configuration in `/etc/self-checkout-server/server.env`, and persistent store data in `/var/lib/self-checkout-server/data`.

After installing the package, edit the service configuration to select the server interface and set a private initial admin PIN, then restart the service:

```sh
sudoedit /etc/self-checkout-server/server.env
sudo systemctl restart self-checkout-server
```

For a WireGuard server address, set `APP_HOST` to that tunnel address. `APP_HOST=0.0.0.0` is also available when access should be allowed on multiple interfaces; restrict the port with the host firewall and VPN configuration.

### Dostęp do panelu z zaufanej sieci LAN

Domyślnie serwer słucha tylko na `127.0.0.1`, więc panel nie jest osiągalny z innego PC. Aby udostępnić go w zaufanej sieci, ustaw interfejs i ogranicz port do zakresu LAN na zaporze serwera:

```sh
sudoedit /etc/self-checkout-server/server.env
# APP_HOST=0.0.0.0
# APP_PORT=3000
# INITIAL_ADMIN_PIN=123456   # tylko przed pierwszym uruchomieniem w trybie sieciowym

# ufw
sudo ufw allow from 192.168.100.0/24 to any port 3000 proto tcp comment 'Self Checkout Simulator'

# alternatywnie firewalld
sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="192.168.100.0/24" port port="3000" protocol="tcp" accept'
sudo firewall-cmd --reload

sudo systemctl restart self-checkout-server
curl http://192.168.100.50:3000/api/system/status
```

Panel otwierasz pod `http://192.168.100.50:3000/admin`. Podmień przykładowy CIDR i adres serwera na własne. Jeśli dane sklepu już istnieją, zamiast `INITIAL_ADMIN_PIN` zmień demonstracyjny PIN w **System → Bezpieczeństwo konta** przed udostępnieniem panelu. Nie wystawiaj portu `3000` na internet; do produkcji użyj VPN lub HTTPS z reverse proxy.

Run directly from source for development:

```sh
APP_HOST=10.77.0.1 APP_PORT=3000 STORE_ID=STORE-01 INITIAL_ADMIN_PIN=654321 node server.js
```

Linux POS example:

```sh
SERVER_URL=http://10.77.0.1:3000 POS_ID=POS-01 npm start
```

Windows PowerShell POS example:

```powershell
$env:SERVER_URL = "http://10.77.0.1:3000"
$env:POS_ID = "POS-02"
npm start
```

Create a separate WireGuard peer and tunnel address for each POS and the administrator. The store server should accept the app's TCP port only from the VPN interface; expose only the VPN endpoint on the router/firewall. WireGuard peers use public keys and allowed tunnel addresses to define which devices can reach the server. See the [official WireGuard quick start](https://www.wireguard.com/quickstart/). For production, also put the server behind HTTPS and configure `APP_SECURE_COOKIE=true`.

Each product can require an age check. A worker confirms it with their own PIN; the approval is tied to that POS and product and recorded with the transaction. The optional buyer NIP appears on the simulated receipt. Daily reports are generated at `REPORT_GENERATE_AT` (default `23:59`, `REPORT_TIMEZONE` defaults to `Europe/Warsaw`) and can also be viewed/exported from the manager panel.

Products can use VAT rates of 0%, 5%, 8% or 23%. The store's default rate applies to new products; it can be changed per product. The simulated receipt groups net value, VAT and gross value by rate. This is a training/demo calculation and does not make the receipt a fiscal document.

To run another POS, start a separate app instance with the same `SERVER_URL` and a unique `POS_ID` (for example `POS-02`). Each terminal reports its own status to the admin panel. In an installed AppImage, use the desktop entry created by your Linux desktop environment so it can display the bundled app icon.

Admin PIN login is enforced by the API with role checks and a per-IP attempt limit. The bundled demo PIN is intended for local testing only. When the server binds to a network address, the first startup requires `INITIAL_ADMIN_PIN` to replace it.

The network mode is still a portfolio prototype: it currently uses a single Node.js server and JSON files, not a production database or offline POS synchronization. Keep it on a controlled VPN while it is being developed.

## Moduły demonstracyjne

Symulator jest sam w sobie środowiskiem testowym. Opcjonalne moduły włączone są
w panelu administratora (**Ustawienia** / **Nagłośnienia**) i nie wymagają niczego
poza aplikacją:

- **Emulator terminala płatniczego** (`payment-terminal.js`) — dodatkowy ekran
  „Terminal płatniczy (symulator)” w kasie, z scenariuszami: akceptacja, odrzucenie,
  błąd techniczny, brak odpowiedzi i anulowanie. Odrzucenie, anulowanie i błąd **nie
  tworzą** transakcji. Moduł jest w pełni lokalny — nie komunikuje się z żadnym
  operatorem ani urządzeniem i nie używa nazw ani logotypów firm. Plan wdrożenia:
  [docs/PAYMENT_TERMINAL_EMULATOR.md](docs/PAYMENT_TERMINAL_EMULATOR.md).
- **Nagłośnienia** (`announcements.js`) — muzyka w tle generowana proceduralnie
  (wariant do pory dnia i okazji: święta, Nowy Rok, Wielkanoc, Halloween,
  Walentynki, 1 września, Mikołajki) oraz cykliczne komunikaty, np. „kierownik sklepu
  proszony na linię kas”. Muzyka jest generowana w aplikacji, więc nie wymaga plików
  ani licencji; własne nagrania (np. CC) administrator wgrywa jako komunikaty.
- **Klawiatura ekranowa** (`on-screen-keyboard.js`) — wspólny numpad modalny dla pól
  dotykowych: NIP nabywcy, PIN pracownika przy weryfikacji wieku i PIN systemowy.
- **Centralne repozytorium transakcji** — serwer przechowuje wszystkie paragony ze
  wszystkich kas (z kodem paragonu), a panel administratora pokazuje listę z filtrami
  (kasa, zakres dat, kod paragonu), sumą, eksportem CSV i szczegółami transakcji.
  To źródło danych dla przyszłych e-paragonów.
- **Dźwięki interfejsu** — krótkie sygnały (klikanie klawisza, wybór opcji)
  generowane w Web Audio, z przełącznikiem w Ustawieniach.

## Build locally

```sh
npm run dist
```

Build output is written to `dist/`. Windows builds need to be produced on Windows and Linux builds on Linux. GitHub Releases also attach a separate `.deb` for the store server.

## Releases and in-app updates

Update the version in `package.json` and `package-lock.json`, then create and push a matching version tag such as `v1.0.1`. GitHub Actions builds the Windows installer, Linux POS AppImage, and standalone Linux server `.deb`, then attaches them and their update metadata to a GitHub Release. Updates are not downloaded in the background. An administrator can start a rollout for online POS terminals; each terminal finishes its active sale, shows the service/update stages and download percentage, then restarts and reports its status to the admin panel.

The application data and uploaded images are stored separately from installed program files. Bootstrap is bundled locally, so the admin panel works offline. Optional third-party modules and a plugin catalog are a future extension; the current version does not install plugins.

### Aktualizacja serwera z panelu

Serwer zainstalowany pakietem `.deb` działa niezależnie od AppImage kasy jako usługa `self-checkout-server`. W **System → Aktualizacja serwera sklepu** panel wstrzymuje nowe transakcje, czeka na zakończenie aktywnych paragonów, a następnie zleca instalację oficjalnego pakietu przez osobną usługę systemową. Serwer API działa jako użytkownik bez uprawnień administratora; usługa aktualizująca pobiera tylko pakiet o oczekiwanej nazwie z wydania GitHub i weryfikuje jego SHA-256 przed instalacją. Pliki konfiguracyjne i dane sklepu pozostają poza katalogiem programu.

Pierwsze wdrożenie serwera wymaga jednorazowej instalacji `.deb` z uprawnieniami administratora. Po niej kolejne aktualizacje są uruchamiane z panelu. Aktualizacja AppImage POS pozostaje osobnym procesem.

## License

MIT. See [LICENSE](LICENSE).

The admin panel includes Bootstrap under its MIT license; see [third-party notices](assets/vendor/THIRD_PARTY_NOTICES.md).
