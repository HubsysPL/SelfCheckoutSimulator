# Self Checkout Simulator

A configurable self-checkout simulator for Windows and Linux. It supports a local demo or several POS clients connected to one store server. It does not connect to a retailer, payment provider, fiscal device or real inventory system.

## Platforms

- Windows 10 and 11 (64-bit)
- Linux (64-bit AppImage)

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

Linux store server example:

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

## Build locally

```sh
npm run dist
```

Build output is written to `dist/`. Windows builds need to be produced on Windows and Linux builds on Linux.

## Releases and in-app updates

Update the version in `package.json` and `package-lock.json`, then create and push a matching version tag such as `v1.0.1`. GitHub Actions builds the Windows installer and Linux AppImage, then attaches both installers and the update metadata to a GitHub Release. Updates are not downloaded in the background. An administrator can start a rollout for online POS terminals; each terminal finishes its active sale, shows the service/update stages and download percentage, then restarts and reports its status to the admin panel.

The application data and uploaded images are stored separately from installed program files. Bootstrap is bundled locally, so the admin panel works offline. Optional third-party modules and a plugin catalog are a future extension; the current version does not install plugins.

### Aktualizacja serwera z panelu

Jeśli serwer działa w tle jako część Self Checkout Simulator uruchomionego na hoście sklepu, panel można otworzyć na innym urządzeniu i użyć **System → Aktualizacja serwera sklepu**. Serwer wstrzyma nowe transakcje, poczeka na zakończenie otwartych paragonów, pobierze wydanie, pokaże postęp i uruchomi aplikację ponownie. Dane sklepu pozostają w katalogu danych użytkownika. Pierwsze wydanie zawierające ten mechanizm trzeba zainstalować ręcznie na hoście serwera; kolejne aktualizacje można zlecać z panelu.

## License

MIT. See [LICENSE](LICENSE).

The admin panel includes Bootstrap under its MIT license; see [third-party notices](assets/vendor/THIRD_PARTY_NOTICES.md).
