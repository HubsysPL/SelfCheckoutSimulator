# Dokumentacja dla twórców wtyczek — Self Checkout Simulator

Ten dokument opisuje, jak tworzyć, testować i publikować wtyczki do **Self Checkout Simulator**.

---

## 1. Struktura paczki wtyczki (`.zip`)

Każda wtyczka jest paczką `.zip` (albo katalogiem w `plugins/<id>/`) zawierającą plik `manifest.json` w katalogu głównym archiwum (lub w jednym podkatalogu o nazwie `<id>`):

```text
moj-modul/
├── manifest.json       # wymagane metadane i konfiguracja
├── index.js            # opcjonalny skrypt ładowany na kasie POS (pole "entry")
└── public/
    └── index.html      # opcjonalny osobny ekran HTML (pole "launchUrl")
```

---

## 2. Schemat `manifest.json`

```json
{
  "id": "moja-wtyczka",
  "name": "Moja Wtyczka",
  "version": "1.0.0",
  "description": "Krótki opis funkcji wtyczki widoczny w Katalogu Wtyczek.",
  "author": "TwojaNazwa",
  "license": "MIT",
  "entry": "index.js",
  "launchUrl": "/moj-ekran",
  "minAppVersion": "1.1.0",
  "bundled": false,
  "defaultEnabled": false,
  "permissions": ["settings:read", "transaction:read"],
  "config": {
    "tryb": {
      "type": "enum",
      "label": "Tryb pracy",
      "options": ["auto", "manual"],
      "optionLabels": { "auto": "Automatyczny", "manual": "Ręczny" },
      "default": "auto"
    },
    "aktywny": {
      "type": "boolean",
      "label": "Włącz dodatkową funkcję",
      "default": true
    },
    "limit": {
      "type": "number",
      "label": "Limit (zł)",
      "default": 50
    }
  },
  "files": {
    "index.js": "sha256:<opcjonalny-hash-sha256>"
  }
}
```

### Wymagane pola
- `id` — małe litery, cyfry i myślniki (`/^[a-z0-9-]+$/`).
- `name`, `version` (SemVer `X.Y.Z`), `minAppVersion`.
- `permissions` — lista uprawnień (każde nieznane uprawnienie odrzuca instalację).
- `config` — opcjonalny schemat ustawień edytowalnych w Panelu Admina (`enum`, `boolean`, `number`, `string`).

---

## 3. Dostępne uprawnienia (`permissions`)

| Uprawnienie | Zakres |
|---|---|
| `settings:read` | Odczyt ustawień sklepu (`/api/settings`) |
| `settings:write` | Zapis ustawień sklepu |
| `transaction:read` | Odczyt koszyka / transakcji / podsumowań |
| `transaction:write` | Modyfikacja lub zapis transakcji |
| `employees:read` | Odczyt listy pracowników |
| `media:write` | Zapis plików multimedialnych |
| `loyalty:read` | Odczyt kart lojalnościowych (`/api/loyalty-cards`) |
| `receipts:read` | Odczyt e-paragonów klienta |
| `customer:auth` | Logowanie i sesja klienta (`scs_customer_session`) |
| `routes:register` | Udostępnianie własnego ekranu pod `launchUrl` |

---

## 4. Punkty zaczepienia (API i hooki)

### 4.1. Po stronie kasy POS (`scripts-js.js`)
Po uruchomieniu kasy POS funkcja `loadEnabledPlugins()` pobiera listę z `GET /api/plugins/enabled`:
- Jeśli wtyczka deklaruje `entry` (i nie jest `bundled: true`), kasa automatycznie ładuje skrypt z `/api/plugins/<id>/download?file=<entry>`.
- Skrypt ma dostęp do kontekstu okna POS (`POS_ID`, `API_URL`, funkcji pomocniczych UI takich jak `playUiSound`, `showAlert`).
- Dla wtyczek terminala płatniczego punktem zaczepienia jest `window.terminalEmulator`:
  - `authorize({ method, total, items, posId, saleId })` → zwraca `Promise<{ status: 'APPROVED' | 'DECLINED' | 'CANCELLED' | 'ERROR', message?: string }>`.

### 4.2. Po stronie serwera i API
- **Publiczne API sklepu:**
  - `GET /api/products`, `GET /api/banners`, `GET /api/settings`, `GET /api/plugins/enabled`
- **API terminala płatniczego:**
  - `POST /api/terminal/heartbeat`, `GET /api/terminal/status?posId=...`
  - `POST /api/terminal/request`, `GET /api/terminal/request/:id`, `POST /api/terminal/request/:id/complete`
- **API Portalu Klienta (aktywne przy włączonej wtyczce `customer-portal`):**
  - `POST /api/customer/register` (`{ cardCode, pin, name }`)
  - `POST /api/customer/login` (`{ cardCode, pin }`)
  - `POST /api/customer/logout`
  - `GET /api/customer/me`
  - `GET /api/customer/receipts` / `GET /api/customer/receipts/:id`

---

## 5. Testowanie lokalne

1. Spakuj katalog wtyczki do archiwum `.zip` (np. `zip -r moja-wtyczka.zip manifest.json index.js public/`).
2. Otwórz **Panel Admina → Wtyczki**.
3. Kliknij **„📥 Zainstaluj z ZIP”** i wybierz swoje archiwum.
4. Włącz wtyczkę i skonfiguruj jej opcje w karcie katalogu.

---

## 6. Publikacja w zdalnym Katalogu Wtyczek

Zdalny rejestr korzysta z indeksu `registry.json` (domyślnie `PLUGIN_REGISTRY_URL`):

```json
{
  "registryVersion": 1,
  "plugins": [
    {
      "id": "moja-wtyczka",
      "name": "Moja Wtyczka",
      "version": "1.0.0",
      "description": "Opis wtyczki",
      "author": "TwojaNazwa",
      "license": "MIT",
      "minAppVersion": "1.1.0",
      "permissions": ["settings:read"],
      "verified": false,
      "downloadUrl": "https://github.com/<autor>/<repo>/releases/download/v1.0.0/moja-wtyczka-1.0.0.zip",
      "sha256": "<sha256-pliku-zip>"
    }
  ]
}
```

Aby zgłosić własną wtyczkę do oficjalnego katalogu, opublikuj paczkę `.zip` w GitHub Releases i wyślij Pull Request z wpisem do repozytorium rejestru (wraz z sumą kontrolną `sha256`).
