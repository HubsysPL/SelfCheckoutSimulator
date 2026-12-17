# Architektura Self Checkout Simulator

## Cel

Symulator ma obsługiwać jeden sklep z wieloma stanowiskami POS, a później dać się rozszerzyć o wiele sklepów. Pozostaje neutralnym, konfigurowalnym środowiskiem demonstracyjnym. Nie łączy się z rzeczywistymi operatorami płatności ani systemami fiskalnymi.

## Docelowy układ

```text
                    ┌────────────────────────┐
POS 01 ─┐           │ Serwer sklepu          │           ┌── Raporty dobowe
POS 02 ─┼─ VPN ─────┤ API + baza transakcji  ├───────────┤   sklep / kasa
POS NN ─┘           │ konfiguracja + audyt   │           └── Panel kierownika
Admin ───── VPN ────┘
                    └────────────────────────┘
```

- Serwer sklepu jest jedynym źródłem prawdy dla katalogu, konfiguracji, pracowników i transakcji.
- Każda kasa ma własny `posId`; każda transakcja przechowuje `storeId`, `posId`, czas i metodę płatności.
- W docelowym wdrożeniu wszystkie kasy i komputer administratora łączą się z serwerem przez VPN; nie zakładamy bezpośredniego dostępu POS z LAN.
- Serwer sklepu działa na osobnym komputerze lub VM. VPN (np. WireGuard) może działać na tej samej maszynie, routerze albo bramie. Aplikacja nie wystawia API do publicznego internetu, a reguły zapory dopuszczają je wyłącznie z adresacji VPN.
- W trybie developerskim serwer i POS działają lokalnie na jednym komputerze, bez VPN i bez dostępu z innych urządzeń.
- `SERVER_URL` wskazuje serwer, a `POS_ID` identyfikuje stanowisko. W docelowym wdrożeniu serwer jest osobnym pakietem/usługą; aplikacja POS łączy się z jego API.
- Pierwszy etap obejmuje jeden serwer i wiele POS-ów w jednym sklepie. `storeId` w modelu danych przygotowuje późniejsze oddzielenie sklepów.

## Dane i współbieżność

Pliki JSON nie wystarczą jako wspólny magazyn dla kilku kas zapisujących równocześnie. Serwer powinien używać relacyjnej bazy z transakcjami i migracjami. Docelowo dla serwera sklepu rekomendowany jest PostgreSQL; lokalny tryb demonstracyjny może używać SQLite. POS nie zapisuje niezależnej kopii katalogu ani sprzedaży.

Podstawowe encje:

- `stores`, `terminals` (POS), `employees` z rolą i statusem aktywności
- `products` z opcjonalnym `minimumAge` (np. 18)
- `transactions` i `transaction_items`, niezmienne po zatwierdzeniu
- `age_approvals` z pracownikiem, kasą, produktem, transakcją i czasem
- `audit_events` dla logowania, zmian administracyjnych, zatwierdzeń i aktualizacji
- `update_jobs` i `daily_reports`

Opcjonalny NIP nabywcy jest częścią transakcji i symulowanego paragonu. Nie jest potrzebny w raporcie dobowym, więc raport nie ujawnia go.

## Dostęp i role

- PIN pracownika jest haszowany (scrypt/Argon2), nigdy przechowywany jawnie; logowanie ma limit prób i czasowe blokady.
- API wydaje sesję w ciasteczku `HttpOnly`, `SameSite=Strict`; sesja ma krótki czas bezczynności i jest unieważniana przy wylogowaniu.
- Serwer sprawdza uprawnienia przy każdym żądaniu. Ukrycie przycisku w interfejsie nie jest kontrolą dostępu.
- Role startowe: `cashier` (operacje POS i kontrola wieku), `manager` (raporty i nadzór), `admin` (konfiguracja, katalog, użytkownicy i aktualizacje). Uprawnienia są mapowane na operacje, nie tylko na ekran.
- Zmiana pracownika przy kasie kończy poprzednią sesję pracownika. Identyfikator POS jest częścią każdego zdarzenia.
- W ruchu zdalnym VPN szyfruje tunel; ruch w LAN powinien być ograniczony do zaufanej sieci. Wdrożenie produkcyjne może dodać HTTPS po stronie serwera/reverse proxy.

## Kontrola produktów 18+

Produkt może mieć `minimumAge: 18`. Kasa pokazuje blokadę, ale to serwer sprawdza, czy przed zatwierdzeniem transakcji istnieje ważna akceptacja pracownika. Pracownik loguje się własnym PIN-em na stanowisku; serwer zapisuje jego ID, `posId`, produkt i czas. Zatwierdzenie jest jednorazowe i powiązane z pozycją koszyka/transakcji. Nie zapisujemy dokumentu ani daty urodzenia klienta. Jest to symulacja procesu obsługi, nie weryfikacja dokumentu.

## Moduły dodatkowe — późniejszy etap

Wtyczki i ich katalog nie są częścią pierwszego wdrożenia. Najpierw dopracowujemy symulator sklepu i obsługę wielu kas w jednym sklepie. Dopiero później można dodać instalowanie i konfigurację rozszerzeń z panelu. Docelowy katalog pokaże wersję, zgodność, wydawcę, wymagane uprawnienia, konfigurację i stan. Zainstalowane pakiety oraz konfiguracja będą przechowywane poza katalogiem aplikacji, aby aktualizacja rdzenia ich nie usuwała.

Instalator przyjmuje wyłącznie zatwierdzone/podpisane wydania, sprawdza podpis i zgodność wersji, pokazuje uprawnienia przed instalacją oraz zapisuje historię instalacji/aktualizacji/wycofań. Wtyczka nie dostaje domyślnie dostępu do plików, danych pracowników ani sieci. Kod wtyczek nie może działać bezpośrednio w uprzywilejowanym procesie serwera; integracje używają ograniczonego kontraktu i jawnych uprawnień. Dla niezaufanego kodu `node:vm` nie jest izolacją bezpieczeństwa, więc potrzebny byłby osobny proces/środowisko z ograniczeniami systemowymi.

Rdzeń udostępnia jawne punkty integracji; nie uruchamia dowolnego kodu pobranego z sieci.

Późniejszym rozszerzeniem demonstracyjnym może być **Payment Terminal Simulator**. Ma ogólną, neutralną nazwę i własny ekran jako osobne okno/panel. Odtwarza etapy: oczekiwanie na kwotę, zbliżenie lub wsunięcie karty, PIN, przetwarzanie, akceptacja/odmowa, anulowanie i timeout. Profil wyglądu jest konfigurowalny: klasyczny pinpad albo nowoczesny ekran dotykowy. Moduł nie jest obecnie implementowany; nie komunikuje się z prawdziwym terminalem ani operatorem płatności.

Kontrakt płatności: POS tworzy `paymentAttempt`; moduł emituje wyłącznie wynik symulacji (`approved`, `declined`, `cancelled`, `timeout`), a serwer sklepu zatwierdza transakcję i raportuje metodę płatności.

## Aktualizacje POS

Serwer koordynuje wdrożenie wersji na kasach i widzi ich stan: `ready`, `sale-active`, `draining`, `maintenance`, `checking`, `downloading`, `installing`, `restarting`, `health-check`, `failed`. Kasa pokazuje pracownikowi bieżący etap i procent pobierania/instalacji. Panel administracyjny pokazuje ostatni kontakt, wersję, stan i procent każdej kasy osobno.

1. Kierownik/admin rozpoczyna wdrożenie; serwer rozsyła polecenie do kas.
2. Kasa blokuje rozpoczęcie nowego paragonu. Jeśli paragon jest aktywny, pokazuje komunikat i kończy tę sprzedaż przed przejściem dalej.
3. Po zamknięciu paragonu kasa przechodzi w tryb serwisowy i pobiera aktualizację.
4. Pasek postępu nie znika w trakcie procesu; po restarcie kasa wykonuje kontrolę gotowości i zgłasza wynik serwerowi.
5. Wdrożenie odbywa się partiami, domyślnie po jednej kasie, aby pozostałe stanowiska mogły obsługiwać klientów.

Tryb serwisowy jest stanem serwera, a nie tylko lokalną flagą w oknie POS. Zwykła aktualizacja pojedynczej kasy nie może przerwać trwającej sprzedaży ani uruchomić nowej w trakcie drenażu.

## Pakowanie i aktualizacja serwera

Serwer Linux jest osobną paczką `.deb` i usługą `systemd`, niezależną od AppImage POS. Kod jest instalowany w `/usr/lib/self-checkout-server`, konfiguracja w `/etc/self-checkout-server/server.env`, a dane sklepu w `/var/lib/self-checkout-server/data`. Pakiet zawiera runtime Node.js 26 LTS, więc instalacja nie wymaga osobnego instalowania Node.

Proces API działa jako użytkownik systemowy `selfcheckout` z `NoNewPrivileges` i zapisem ograniczonym do katalogu danych. Panel może zgłosić żądanie aktualizacji przez pojedynczy plik kontrolny; osobna jednostka `systemd` wykonuje pobranie pakietu i instalację `dpkg` jako root. Jednostka sprawdza nazwę, wersję, architekturę i SHA-256 pakietu z oficjalnego wydania. Postęp jest zapisywany poza kodem, więc pozostaje widoczny po restarcie usługi. Pierwszą instalację `.deb` wykonuje administrator systemu.

AppImage i instalator Windows pozostają klientami POS. Ich aktualizacje są niezależne od aktualizacji pakietu serwera. Lokalny tryb demonstracyjny nadal może uruchomić wbudowany serwer.

## Raporty dobowe

Serwer zapisuje zatwierdzone transakcje i generuje raport dla skonfigurowanego dnia sklepu/strefy czasowej. Raport zawiera sumę i liczbę transakcji, rozbicie na metody płatności oraz osobne zestawienia dla każdej kasy. NIP nabywcy nie jest częścią raportu. Raport można wyświetlić w panelu i eksportować do CSV. Jest raportem demonstracyjnym, nie raportem fiskalnym.

## Kolejność wdrożenia

1. Wydzielenie serwera sklepu od klienta POS, identyfikatory sklepu i kas, trwały zapis transakcji.
2. Sesje, haszowanie PIN-ów, role i autoryzacja każdego endpointu.
3. Ograniczenia wieku i audyt zatwierdzeń.
4. Raporty dobowe oparte o zapisane transakcje.
5. Koordynacja aktualizacji, tryb serwisowy i bezpieczne dokończenie aktywnego paragonu.
6. Konfiguracja bramy VPN dla jednego sklepu.
7. (Później) Katalog wtyczek i emulator terminala płatniczego.
8. (Później) Centralne zarządzanie wieloma sklepami i raporty zbiorcze.

## Obecny stan i ryzyka

Obecna wersja jest prototypem: serwer sklepu nadal używa plików JSON, a stan kas i koordynator aktualizacji są trzymane w pamięci procesu serwera. Dostęp POS do heartbeatów i postępu aktualizacji opiera się na odseparowaniu kas przez VPN i reguły zapory; nie ma jeszcze osobnych poświadczeń dla każdej kasy. Wdrożenie produkcyjne wymaga trwałej bazy danych, uwierzytelnienia kas oraz procesu odzyskiwania po restarcie serwera.
