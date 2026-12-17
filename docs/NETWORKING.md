# Sieć dla wielu kas

## Tryb developerski

Podczas pracy nad aplikacją serwer i POS działają na tym samym komputerze przez `npm start`. Nie konfigurujemy wtedy VPN ani dostępu z innych urządzeń. Domyślne `APP_HOST=127.0.0.1` ogranicza serwer do lokalnej maszyny.

## Dostęp do panelu w zaufanym LAN

Jeśli administrator ma otwierać panel z innego PC w tej samej sieci, ustaw w `/etc/self-checkout-server/server.env`:

```sh
APP_HOST=0.0.0.0
APP_PORT=3000
```

Przed pierwszym uruchomieniem w trybie sieciowym ustaw też prywatny `INITIAL_ADMIN_PIN` (6–8 cyfr) — bez niego serwer nie zastąpi demonstracyjnego PIN-u i nie wystartuje na adresie sieciowym. Jeśli dane sklepu już istnieją, zmień PIN w panelu (**System → Bezpieczeństwo konta**).

Sam `APP_HOST=0.0.0.0` nie wystarcza: port musi zostać dopuszczony na zaporze hosta i ograniczony do zakresu LAN, np.:

```sh
sudo ufw allow from 192.168.100.0/24 to any port 3000 proto tcp
# lub
sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="192.168.100.0/24" port port="3000" protocol="tcp" accept'
sudo firewall-cmd --reload

sudo systemctl restart self-checkout-server
```

Sprawdzenie z innego PC: `curl http://<adres-serwera>:3000/api/system/status`, panel: `http://<adres-serwera>:3000/admin`. To wariant demonstracyjny dla zaufanej sieci — nie wystawiaj portu na internet i nie traktuj go jako zastępstwa VPN w wdrożeniu produkcyjnym.

## Docelowe wdrożenie jednego sklepu

Serwer sklepu działa na osobnym komputerze lub VM. Kasy i administrator łączą się z nim przez WireGuard; nie ma osobnego dostępu POS przez LAN. WireGuard może działać na tej samej VM co serwer aplikacji albo na routerze/bramie sklepu.

Na początek każda kasa łączy się jako osobny peer WireGuard. Serwer sklepu ma interfejs `wg0` pod adresem `10.77.0.1/24`, a POS-y dostają na przykład `10.77.0.11/32`, `10.77.0.12/32` i kolejne adresy. Panel kierownika może dostać osobny adres, np. `10.77.0.100/32`.

```text
POS-01 10.77.0.11 ─┐
POS-02 10.77.0.12 ─┼─ WireGuard ── serwer sklepu 10.77.0.1:3000
Admin 10.77.0.100 ┘
```

Każda kasa i administrator mają własną parę kluczy oraz adres tunelu; nie współdzielimy konfiguracji peerów. Reguła zapory na serwerze wpuszcza TCP `3000` wyłącznie z interfejsu VPN. Na brzegu sieci dostępny jest tylko port UDP WireGuard. Aplikacja słucha na adresie tunelu, np. `APP_HOST=10.77.0.1`; POS łączy się pod `SERVER_URL=http://10.77.0.1:3000` z własnym `POS_ID`, a administrator otwiera panel pod `http://10.77.0.1:3000/admin` po zestawieniu tunelu.

WireGuard jest warstwą sieciową; nadal wymagamy PIN-u pracownika i ról w aplikacji. Uwierzytelniony tunel mówi serwerowi, które urządzenie może wysłać ruch, a PIN mówi, który pracownik wykonuje zatwierdzenie.

## Gdzie uruchomić bramę VPN

Najprostszy wariant dla jednego sklepu to osobna VM/komputer Linux z serwerem aplikacji i WireGuard albo komputer/VM aplikacji za routerem obsługującym WireGuard. Jeżeli serwer VPN jest za routerem, router przekazuje jeden port UDP WireGuard. Każda kasa i administrator używają własnego peera; konfiguracja administratora dostaje trasę tylko do serwera sklepu.

Nie należy wystawiać portu aplikacji `3000` na internet ani dawać peerom dostępu do całej sieci sklepu. Przypisz każdemu peerowi minimalne `AllowedIPs` i ogranicz zaporą dostęp do serwera aplikacji.

## Późniejsze rozszerzenie na sieć sklepów

Każdy sklep dostaje własny zakres tunelowy i własny serwer sklepu. Centrala może łączyć się z serwerami tunelami site-to-site, ale kasy danego sklepu nie dostają tras do kas innych sklepów. Dopiero kolejny etap produktu doda centralny katalog sklepów, synchronizację konfiguracji i raporty zbiorcze.

Adresy i nazwy w tym dokumencie są przykładowe. Przygotowanie kluczy, instalacja WireGuard i reguły zapory są operacjami infrastruktury, a nie funkcją samego POS-a.
