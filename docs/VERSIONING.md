# Wersjonowanie — Self Checkout Simulator

Obowiązuje **Semantic Versioning** (`MAJOR.MINOR.PATCH`) z dopasowanymi do tego
produktu kryteriami. Wersja jest w `package.json` — to jedyne źródło prawdy.
Tag `vX.Y.Z` musi się zgadzać z `package.json` (weryfikuje to
`scripts/verify-tag-version.js` w CI).

## Krótko

| Zmiana | Wersja | Przykład |
|---|---|---|
| Poprawka błędu, bez zmian w funkcjonalności | **PATCH** `1.1.1` | naprawa wyświetlania alertu, poprawka CSS, tekst w interfejsie |
| Nowa funkcja, wstecznie kompatybilna | **MINOR** `1.2.0` | nowa zakładka w panelu admina, nowa opcja w ustawieniach, nowy moduł wtyczki |
| Zmiana łamiąca kompatybilność | **MAJOR** `2.0.0` | zmiana kontraktu API, zmiana formatu danych, usunięcie funkcji operatora |
| Wydanie przedpremierowe | `1.2.0-beta.1` | kanał „Beta” w panelu admina |

## PATCH — `1.1.z`

Zmiana naprawia błąd lub poprawia wygląd, **bez zmian w funkcjonalności**:

- poprawki błędów w interfejsie POS i panelu admina
- zmiany w CSS, tekstach, grafikach
- poprawki wydajności i logowania
- poprawki pakowania i procesu budowania (`electron-builder`, `.deb`, AppImage)
- zmiany wewnętrzne, których nie widać z zewnątrz

## MINOR — `1.x.0`

Nowa funkcja, **wstecznie kompatybilna** — dane i konfiguracja istniejących
instalacji działają bez migracji:

- nowa zakładka, karta lub widok w panelu admina
- nowy element w interfejsie POS (modal, klawiatura ekranowa, tryb pracy)
- nowa opcja w ustawieniach sklepu
- nowy endpoint API (tylko dodanie — dotychczasowe pozostają bez zmian)
- nowe pole w plikach danych, **z wartością domyślną** dla istniejących plików
- nowa wtyczka w katalogu `plugins/`
- nowy kanał aktualizacji

## MAJOR — `x.0.0`

Zmiana **łamie kompatybilność** — wymaga działania administratora lub
operatora, albo zmienia kontrakt publiczny. To zawsze decyzja świadoma,
opisana w commit message przez `BREAKING CHANGE:`.

Kryteria — wystarczy **jedno**:

1. **Kontrakt API serwera** — usunięcie lub zmiana pola, zmiana typu odpowiedzi,
   zmiana znaczenia istniejącego parametru w `/api/*`
2. **Format plików danych** — zmiana struktury `src/*.json` (produkty, ustawienia,
   transakcje, głosy) wymagająca migracji istniejących plików
3. **Kontrakt wtyczek** — zmiana struktury `plugins/*/manifest.json`, semantyki
   uprawnień albo pola `entry`
4. **Funkcja operatora** — usunięcie lub zmiana znaczenia funkcji widocznej dla
   kasjera lub administratora (przycisk, zakładka, raport)
5. **Wymagania systemowe** — zmiana minimalnej wersji Node/Electron, formatu
   pakowania (`.deb`) lub systemu docelowego
6. **Model ról i autoryzacji** — zmiana ról, długości PIN-ów albo sposobu
   zatwierdzania operacji

## Kanały wydania

| Kanał | Znaczenie | Źródło |
|---|---|---|
| **LTS** | stabilne wydania — domyślny kanał | release bez dopisku `-beta` |
| **Beta** | wydania przedpremierowe | release z tagiem `vX.Y.Z-beta.N` |

Kanał wybiera się w panelu admina → **Ustawienia → Kanał aktualizacji**.
Wybrany kanał zapisuje się w `settings.json` (`updateChannel`).

Uwaga techniczna: kanały nie używają `autoUpdater.channel`, bo electron-updater
zbudowałby wtedy nazwę pliku `lts-linux.yml`, którego release nie zawiera.
Kanał jest realizowany przez `allowPrerelease` (patrz `main.js`).

## Zasady praktyczne

1. **Serwer i POS mają tę samą wersję.** Kasa ładuje `index.html`,
   `scripts-js.js`, `src/app.css` i moduły **z serwera**, więc aktualizacja
   serwera zmienia też POS-a. Wersja serwera `.deb` i aplikacji POS muszą się
   zgadzać — inaczej POS-a i serwer potrafią się rozjechać.
2. **Jeden commit = jedna wersja.** Commit z fixem nie może zawierać nowej
   funkcji — rozdzielamy na dwa commity i dwie wersje.
3. **Wersja w commicie.** Zmiana `package.json` z numerem wersji idzie w tym
   samym commicie co zmiana, i w tym samym commicie powstaje tag.
4. **Lista zmian.** Każda wersja dostaje release na GitHubie z opisem zmian
   (`generate_release_notes` w workflow).
5. **Poprawki bez nowej wersji?** Nigdy — każda zmiana w repo to nowa wersja
   i nowy tag. Wersja bez zmian w kodzie jest błędem.

## Automatyczna kontrola

`scripts/verify-version-bump.js` porównuje bieżący commit z poprzednim tagiem
i sprawdza, czy typ zmiany wersji odpowiada charakterowi zmian:

```sh
node scripts/verify-version-bump.js v1.1.0     # sprawdza zmiany od v1.1.0
```

Skrypt zgłasza:

- zmiany kontraktu publicznego → wymagane `MINOR` lub `MAJOR`
- `BREAKING CHANGE:` w commicie → wymagane `MAJOR`
- same poprawki → dopuszczalne `PATCH`

Uruchamiany jest w CI przy każdym buildzie (`.github/workflows/release.yml`).
