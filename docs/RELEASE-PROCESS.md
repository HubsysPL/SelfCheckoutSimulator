# Proces wydań — Self Checkout Simulator

Standard, którego trzymamy się przy każdej zmianie. Opisuje **przebieg
od zgłoszenia do wydania** i **kolejność aktualizacji u klienta**.

Powiązane dokumenty: [`VERSIONING.md`](VERSIONING.md) (numeracja i kanały),
[`ARCHITECTURE.md`](ARCHITECTURE.md) (budowa aplikacji).

---

## 1. Zgłoszenie

1. Każda zmiana ma **task** w systemie tasks (`tasks add "…"`, ID w formacie `HUB-XXX`).
2. Task opisuje **problem i kryterium akceptacji**, nie rozwiązanie.
3. Zadania zamykane są dopiero po weryfikacji działającej wersji.

## 2. Gałąź i commity

- Praca na gałęzi `feature/<opis>` utworzonej z `main`.
- Merge do `main` z `--no-ff` (historia pokazuje, co i dlaczego się zmieniło).
- Format commita: `typ(zakres): opis` — typy: `feat`, `fix`, `chore`, `docs`, `refactor`, `test`.
- **ID zadania w commicie**: `feat(pos): klawiatura ekranowa (HUB-343)`.
- Zmiany łamiące kontrakt: dopisek `BREAKING CHANGE:` w treści commita — wymusza wersję MAJOR.
- **Jeden commit = jedna logiczna zmiana.** Fix i nowa funkcja to dwa commity i dwie wersje.

## 3. Wersja

- Wersja żyje w `package.json` (i lustrzana w `package-lock.json`).
- Typ zmiany wersji musi zgadzać się z charakterem zmian — kontroluje to
  `scripts/verify-version-bump.js` (opis w [`VERSIONING.md`](VERSIONING.md)).
- Podniesienie wersji **w tym samym commicie** co zmiana i tworzenie taga.

## 4. Weryfikacja przed wydaniem

Kolejność, w jakiej sprawdzamy zmianę:

```sh
npm run check                       # składnia wszystkich plików JS
npm test                            # testy serwera i wydania
node scripts/verify-tag-version.js vX.Y.Z     # zgodność taga i package.json
node scripts/verify-version-bump.js vX.Y.Z     # typ zmiany wersji
```

Dodatkowo dla zmian w interfejsie — **zrzut ekranu w headless Chrome**
(Chrome jest w `/usr/bin/google-chrome`). Sam kod nie wystarczy: błędy w układzie
i widoczności elementów widać dopiero na renderze.

```sh
APP_HOST=127.0.0.1 APP_PORT=3300 APP_DATA_DIR=/tmp/scs node server.js &
google-chrome --headless=new --disable-gpu --no-sandbox --hide-scrollbars \
  --window-size=1400,1000 --screenshot=/tmp/shot.png "http://127.0.0.1:3300/pos"
```

## 5. Wydanie

```sh
git add -A
git commit -m "feat(pos): <opis> (HUB-XXX)"
git tag vX.Y.Z            # lub vX.Y.Z-beta.N dla kanału Beta
git push origin main --tags
```

CI (`.github/workflows/release.yml`) po wypchnięciu taga:

1. `verify-tag-version.js` — zgodność taga i `package.json`
2. `verify-version-bump.js` — zgodność typu zmiany wersji
3. `npm ci` + `npm test` — testy
4. `verify-update-metadata.js` — poprawność `latest.yml` / `latest-linux.yml`
5. `verify-server-bundle.js` — zawartość archiwum serwera
6. build: Windows (NSIS), Linux (AppImage), serwer (`.deb`, ZIP)
7. `publish` — GitHub Release z listą zmian

**Wydanie jest gotowe, gdy workflow zakończy się `success` i Release ma
wszystkie artefakty.** Dopiero wtedy aktualizujemy klientów.

## 6. Kolejność aktualizacji u klienta

To najważniejsza zasada tego produktu — **kasa ładuje interfejs z serwera**:

```
index.html, scripts-js.js, src/app.css, src/js/*, plugins/*  ←  serwer HTTP
```

| Krok | Co | Dlaczego |
|---|---|---|
| 1 | **Serwer** (`.deb`) | Dostarcza interfejs, który kasa pobiera |
| 2 | **POS** (AppImage / NSIS) | Tylko gdy zmienił się proces główny (`main.js`, `preload.js`) |

Po aktualizacji serwera **POS nie wymaga restartu** — wystarczy odświeżenie
strony. Zmiana `main.js` wymaga nowego AppImage/NSIS.

**Wersje serwera i POS-a muszą być równe** — inaczej POS łączy się z serwerem
innej wersji i widzi niespójne pliki.

### Aktualizacja serwera

Przez panel administracyjny (przycisk **„Aktualizuj serwer"**) albo ręcznie:

```sh
curl -sL -o /tmp/scs.deb \
  https://github.com/HubsysPL/SelfCheckoutSimulator/releases/download/vX.Y.Z/self-checkout-server_X.Y.Z_amd64.deb
sudo apt install -y /tmp/scs.deb
```

`postinst` restartuje usługę `self-checkout-server`.

## 7. Kanały wydania

| Kanał | Tagi | Release na GitHubie | Do kogo |
|---|---|---|---|
| **LTS** | `vX.Y.Z` | stabilny | produkcja, instalacje sklepów |
| **Beta** | `vX.Y.Z-beta.N` | oznaczony jako *prerelease* | testy, wdrożenia pilotażowe |

Zasady numeracji bet:

- Beta **zawsze wywodzi się z następnej wersji docelowej**: `1.2.0-beta.1` → `1.2.0-beta.2` → `1.2.0`.
- Beta **po** wydanej stabilnej wersji o tej samej wersji docelowej jest niedopuszczalna (`1.2.0` → `1.2.0-beta.1` → błąd).
- Kolejne bety **nie zmieniają typu zmiany** — to wciąż ta sama wersja docelowa.
- Kanał wybierany jest w panelu admina → **Ustawienia → Kanał aktualizacji**
  (zapis w `settings.json` jako `updateChannel`).

Implementacja techniczna: kanały **nie** używają `autoUpdater.channel` —
electron-updater szukałby wtedy `lts-linux.yml`, którego release nie zawiera.
Kanał jest realizowany przez `allowPrerelease` (`main.js`).

## 8. Rollback

Gdy wydanie jest wadliwe:

1. Panel admina → **Anuluj trwającą aktualizację** (rollout kas).
2. Na serwerze: `sudo apt install --allow-downgrades ./self-checkout-server_<poprzednia>_amd64.deb`
3. Na POS-ie: ręcznie podmiana AppImage/NSIS na poprzednią wersję.
4. Task z opisem regresji i źródłem błędu.

**Wycofanie taga nie usuwa artefaktów** — poprzednia wersja pozostaje dostępna
w Releases, więc rollback to instalacja poprzedniego pakietu.

## 9. Checklista przed wypuszczeniem

- [ ] Task w tasks, zaktualizowany o wynik
- [ ] `npm run check` i `npm test` przechodzą
- [ ] Typ zmiany zgodny z konwencją (`verify-version-bump.js`)
- [ ] Wersja w `package.json` i `package-lock.json` zgodna
- [ ] Zrzuty ekranu dla zmian w interfejsie
- [ ] Tag `vX.Y.Z` wypchnięty razem z commitem
- [ ] Workflow zakończony `success`, Release zawiera `.exe`, `.AppImage`, `.deb`, ZIP
- [ ] `latest.yml` i `latest-linux.yml` wskazują na nową wersję
- [ ] Aktualizacja serwera przetestowana, aktualizacja POS-a (jeśli zmiana `main.js`)
