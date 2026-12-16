const API_URL = 'http://127.0.0.1:3000/api';

let cart = [];
cart.hasLoyaltyCard = false;
cart.loyaltyCardMessage = null;
let currentWeightProduct = null;
let storeSettings = {};

let barcodeFocusInterval;
const barcodeInput = document.getElementById('barcodeInput');

// --- Initialization ---

let banners = [];
let currentBannerIdx = 0;

async function init() {
    await loadSettings();
    await loadBanners();
    startBarcodeFocusInterval();
    startBannerCycle();
    startSystemCheck(); 
    
    // Auto-refresh banners every 60 seconds
    setInterval(loadBanners, 60000);
}

function startSystemCheck() {
    const check = async () => {
        try {
            const res = await fetch(`${API_URL}/system/status`);
            const data = await res.json();
            const screen = document.getElementById('maintenanceScreen');
            if (data.maintenance) {
                if (screen.style.display !== 'flex') screen.style.display = 'flex';
            } else {
                if (screen.style.display !== 'none') screen.style.display = 'none';
            }
        } catch (e) {}
    };
    check();
    setInterval(check, 10000); // Rzadziej
}

async function loadBanners() {
    try {
        const res = await fetch(`${API_URL}/banners`);
        banners = await res.json();
    } catch (e) { console.error('Banners failed:', e); }
}

function startBannerCycle() {
    const bannerImg = document.getElementById('activeBanner');
    const container = document.getElementById('bannerContainer');
    
    const cycle = () => {
        if (banners.length === 0) {
            container.style.display = 'none';
            return;
        }
        
        container.style.display = 'block';
        const b = banners[currentBannerIdx];
        
        const tempImg = new Image();
        tempImg.src = `http://127.0.0.1:3000${b.path}`;
        tempImg.onload = () => {
            bannerImg.style.opacity = 0;
            setTimeout(() => {
                bannerImg.src = tempImg.src;
                bannerImg.style.display = 'block';
                bannerImg.style.opacity = 1;
                currentBannerIdx = (currentBannerIdx + 1) % banners.length;
            }, 200); 
        };
    };

    cycle();
    setInterval(cycle, 12000); // Rzadziej zmiana banerów oszczędza CPU
}

async function loadSettings() {
    try {
        const res = await fetch(`${API_URL}/settings`);
        storeSettings = await res.json();
        
        if (storeSettings.logoPath) {
            const logoUrl = `http://127.0.0.1:3000${storeSettings.logoPath}?t=${Date.now()}`;
            document.getElementById('startStoreLogo').src = logoUrl;
            document.getElementById('mainStoreLogo').src = logoUrl;
            document.getElementById('receiptStoreLogo').src = logoUrl;
        }
        if (storeSettings.storeName) {
            document.getElementById('startWelcomeMessage').textContent = `Zapraszamy do ${storeSettings.storeName}`;
            document.getElementById('receiptStoreInfo').innerHTML = `
                <p><strong>SKLEP ${storeSettings.storeName.toUpperCase()}</strong><br>
                ${storeSettings.address || ''}<br>
                NIP: ${storeSettings.nip || ''}</p>
            `;
        }
    } catch (err) {
        console.error('Failed to load settings:', err);
    }
}

// --- Start Screen Logic ---

function hideStartScreen() {
    const screen = document.getElementById('startScreen');
    if (screen) {
        screen.classList.add('hidden');
        setTimeout(() => {
            screen.style.display = 'none';
            barcodeInput.focus();
        }, 500);
    }
}

function showStartScreen() {
    const screen = document.getElementById('startScreen');
    if (screen) {
        screen.style.display = 'flex';
        void screen.offsetWidth;
        screen.classList.remove('hidden');
        cart = [];
        cart.hasLoyaltyCard = false;
        cart.loyaltyCardMessage = null;
        updateDisplay();
        document.getElementById('productsList').innerHTML = '';
        loadSettings(); 
    }
}

function pomocPlay() {
    playAudio('poczekaj-na-pomoc');
    showAlert('WEZWANO POMOC! Proszę czekać na asystenta.', 'error');
}

// --- Audio & UI Helpers ---

function showLoading(elementId, show) {
    const element = document.getElementById(elementId);
    if (element) {
        if (show) element.classList.add('show');
        else element.classList.remove('show');
    }
}

function showAlert(message, type) {
    const alert = document.getElementById('alert');
    if (!alert) return;
    if (type === 'hide') {
        alert.classList.remove('show');
        return;
    }
    alert.textContent = message;
    alert.className = `alert ${type} show`;
    if (type === 'success' || type === 'info') {
        setTimeout(() => alert.classList.remove('show'), 3000);
    }
}

function playAudio(id) {
    const audio = document.getElementById(id);
    if (audio) {
        audio.currentTime = 0;
        audio.play().catch(console.error);
    }
}

// --- Cart Logic ---

function addToCart(product, quantity) {
    if (product.weight && (!quantity || (quantity === 1 && !currentWeightProduct))) {
        currentWeightProduct = product;
        showWeightModal(product);
        return;
    }

    const existingIndex = cart.findIndex(item => item.barcode === product.barcode);

    if (existingIndex > -1) {
        if (product.weight) {
            cart[existingIndex].quantity = quantity;
        } else {
            cart[existingIndex].quantity += quantity;
        }
    } else {
        cart.push({ ...product, quantity });
    }

    updateDisplay();
    showAlert('Dodano: ' + product.name, 'success');
}

function removeFromCart(index) {
    cart.splice(index, 1);
    updateDisplay();
}

function updateDisplay() {
    const cartList = document.getElementById('cartList');
    const totalAmount = document.getElementById('totalAmount');
    const itemsCount = document.getElementById('itemsCount');
    const loyaltyStatus = document.getElementById('loyaltyStatus');
    const loyaltyText = document.getElementById('loyaltyText');

    if (cart.hasLoyaltyCard) {
        loyaltyStatus.classList.add('active');
        loyaltyText.textContent = storeSettings.storeName ? `Karta ${storeSettings.storeName}` : 'Karta Aktywna';
    } else {
        loyaltyStatus.classList.remove('active');
        loyaltyText.textContent = 'Brak karty';
    }

    if (cart.length === 0) {
        cartList.innerHTML = '<div class="empty-cart"><div class="empty-cart-icon" style="font-size: 3rem; color: #ccc; margin-top: 50px;">🛍️</div><div style="color: #999; margin-top: 10px;">Koszyk jest pusty</div></div>';
        totalAmount.textContent = '0.00 zł';
        itemsCount.textContent = '0 produktów';
        return;
    }

    let total = 0;
    let totalSavings = 0;

    cartList.innerHTML = cart.map((item, index) => {
        const promoActive = item.promotionPrice && (!item.cardOnly || (item.cardOnly && cart.hasLoyaltyCard));
        const price = promoActive ? item.promotionPrice : item.price;
        const lineTotal = item.quantity * price;
        total += lineTotal;

        if (promoActive) {
            totalSavings += item.quantity * (item.price - item.promotionPrice);
        }

        const formattedQty = item.weight ? item.quantity.toFixed(3) : item.quantity;

        return `
            <div class="cart-item">
                <div class="item-info">
                    <div class="item-name">${item.name}</div>
                    <div class="item-price">
                        ${promoActive ? 
                            `<span class="promotion-price">${price.toFixed(2)} zł</span> <span class="original-price">${item.price.toFixed(2)}</span>` : 
                            `<span class="regular-price">${price.toFixed(2)} zł</span>`
                        }
                    </div>
                    ${item.cardOnly && !cart.hasLoyaltyCard ? `<div style="color: #e31e24; font-size: 0.75rem; font-weight: bold; margin-top: 2px;">Zeskanuj kartę, aby oszczędzić!</div>` : ''}
                </div>
                <div class="item-quantity" onclick="showQuantityModal(${index})">
                    <span>${formattedQty} ${item.unit || 'szt'}</span>
                </div>
                <div class="item-total" style="font-weight: 800; min-width: 80px; text-align: right;">${lineTotal.toFixed(2)} zł</div>
                <button class="remove-btn" onclick="removeFromCart(${index})" style="margin-left: 10px;">✕</button>
            </div>
        `;
    }).join('');

    totalAmount.textContent = `${total.toFixed(2)} zł`;
    
    const savingsEl = document.getElementById('savingsAmount');
    if (totalSavings > 0) {
        savingsEl.style.display = 'block';
        savingsEl.textContent = `Twoje oszczędności: ${totalSavings.toFixed(2)} zł`;
    } else {
        savingsEl.style.display = 'none';
    }

    itemsCount.textContent = `${cart.length} ${cart.length === 1 ? 'produkt' : 'produkty'}`;
}

// --- Scanning ---

async function scanBarcode() {
    const barcode = barcodeInput.value.trim();
    if (!barcode) return;
    barcodeInput.value = '';

    try {
        showLoading('scanLoading', true);
        const res = await fetch(`${API_URL}/scan/${barcode}`);
        const data = await res.json();

        if (data.success) {
            if (data.isLoyaltyCard) {
                cart.hasLoyaltyCard = true;
                cart.loyaltyCardMessage = data.message;
                
                try {
                    const promoRes = await fetch(`${API_URL}/promotions`);
                    const allPromos = await promoRes.json();
                    
                    cart.forEach(item => {
                        const promo = allPromos.find(p => p.barcode === item.barcode);
                        if (promo) {
                            item.promotionPrice = promo.newPrice;
                            item.cardOnly = promo.cardOnly;
                        }
                    });
                } catch (e) { console.error('Failed to sync promos:', e); }

                showAlert('Karta lojalnościowa zaakceptowana', 'success');
                playAudio('karta-zostala-zeskanowana');
                updateDisplay();
            } else {
                const product = data.product;
                if (product.weight) {
                    currentWeightProduct = product;
                    showWeightModal(product);
                } else {
                    addToCart(product, 1);
                }
            }
        } else {
            showAlert('Nieznany kod!', 'error');
            playAudio('poczekaj-na-pomoc'); 
        }
    } catch (err) {
        showAlert('Błąd serwera', 'error');
    } finally {
        showLoading('scanLoading', false);
    }
}

async function showCategory(category) {
    try {
        const res = await fetch(`${API_URL}/products`);
        const all = await res.json();
        const filtered = all.filter(p => p.category === category);
        
        const categoryEmojis = {
            'pieczywo': '🍞',
            'nabial': '🥛',
            'owoce': '🍎',
            'warzywa': '🥕',
            'mieso': '🥩',
            'inne': '📦'
        };

        const list = document.getElementById('productsList');
        list.innerHTML = `
            <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 15px; width: 100%;">
                ${filtered.map(p => {
                    const imgHtml = p.imagePath ? 
                        `<img src="http://127.0.0.1:3000${p.imagePath}" class="product-image">` : 
                        `<div class="product-image-placeholder">${categoryEmojis[p.category] || '📦'}</div>`;
                    
                    return `
                        <div class="product-card" onclick='addToCart(${JSON.stringify(p).replace(/'/g, "&apos;")}, 1)'>
                            ${imgHtml}
                            <div class="product-name">${p.name}</div>
                            <div class="product-price">${p.price.toFixed(2)} zł</div>
                        </div>
                    `;
                }).join('')}
            </div>
        `;
    } catch (e) {
        showAlert('Błąd kategorii', 'error');
    }
}

// --- Modals ---

function showWeightModal(product) {
    document.getElementById('weightProductName').textContent = product.name;
    document.getElementById('weightInput').value = '';
    document.getElementById('weightModal').classList.add('show');
}
function appendToWeight(v) { 
    const input = document.getElementById('weightInput');
    if ((v === ',' || v === '.') && (input.value.includes(',') || input.value.includes('.'))) return;
    input.value += v; 
}
function clearWeight() { document.getElementById('weightInput').value = ''; }
function cancelWeight() { 
    document.getElementById('weightModal').classList.remove('show'); 
    currentWeightProduct = null;
}
function confirmWeight() {
    const val = document.getElementById('weightInput').value.replace(',', '.');
    const w = parseFloat(val);
    if (w > 0) {
        const prod = { ...currentWeightProduct };
        currentWeightProduct = null; 
        addToCart(prod, w);
        cancelWeight();
    }
}

let currentQtyIdx = null;
function showQuantityModal(idx) {
    currentQtyIdx = idx;
    document.getElementById('quantityProductName').textContent = cart[idx].name;
    document.getElementById('quantityInput').value = cart[idx].quantity;
    document.getElementById('quantityModal').classList.add('show');
}
function appendToQuantity(v) { document.getElementById('quantityInput').value += v; }
function clearQuantity() { document.getElementById('quantityInput').value = ''; }
function cancelQuantity() { document.getElementById('quantityModal').classList.remove('show'); }
function confirmQuantity() {
    const val = document.getElementById('quantityInput').value.replace(',', '.');
    const q = parseFloat(val);
    if (q > 0) {
        cart[currentQtyIdx].quantity = q;
        updateDisplay();
        cancelQuantity();
    }
}

// --- Payment & Receipt ---

function showPaymentModal() {
    if (cart.length === 0) return showAlert('Koszyk jest pusty', 'error');
    playAudio('wybierz-metode-platnosci');
    
    let total = 0;
    cart.forEach(item => {
        const promoActive = item.promotionPrice && (!item.cardOnly || (item.cardOnly && cart.hasLoyaltyCard));
        total += item.quantity * (promoActive ? item.promotionPrice : item.price);
    });

    const modal = document.getElementById('paymentModal');
    modal.innerHTML = `
        <div class="payment-modal-content" style="max-width: 600px;">
            <h2 style="margin-bottom: 10px;">Wybierz metodę płatności</h2>
            <div class="total-amount" style="margin: 10px 0 30px 0; font-size: 3rem; color: #28a745; font-weight: 800;">${total.toFixed(2)} zł</div>
            
            <div class="payment-methods">
                <button class="payment-btn cash" onclick="processPayment('GOTÓWKA')">
                    <span>💵</span> Gotówka
                </button>
                <button class="payment-btn card" onclick="processPayment('KARTA')">
                    <span>💳</span> Karta
                </button>
                <button class="payment-btn blik" onclick="showBlikInput()">
                    <span>📱</span> BLIK
                </button>
            </div>
            
            <button class="modal-btn cancel" onclick="closePaymentModal()" style="width: 100%; margin-top: 10px;">ANULUJ</button>
        </div>
    `;
    modal.classList.add('show');
}

function closePaymentModal() { document.getElementById('paymentModal').classList.remove('show'); }

async function processPayment(method) {
    showLoading('paymentLoading', true);
    
    let total = 0;
    const items = cart.map(item => {
        const promoActive = item.promotionPrice && (!item.cardOnly || (item.cardOnly && cart.hasLoyaltyCard));
        const price = promoActive ? item.promotionPrice : item.price;
        total += item.quantity * price;
        return { ...item, finalPrice: price };
    });

    try {
        await fetch(`${API_URL}/transaction`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ items, total, method, date: new Date().toISOString() })
        });
        
        await new Promise(r => setTimeout(r, 1000));
        closePaymentModal();
        showReceipt(total, method);
    } catch (e) {
        showAlert('Błąd płatności', 'error');
    } finally {
        showLoading('paymentLoading', false);
    }
}

function showBlikInput() {
    const modal = document.getElementById('paymentModal');
    modal.innerHTML = `
        <div class="payment-modal-content">
            <h3>Płatność BLIK</h3>
            <input type="text" id="blikInput" class="blik-input" maxlength="6" placeholder="000 000" readonly>
            <div class="numpad">
                ${[1,2,3,4,5,6,7,8,9].map(n => `<button class="numpad-btn" onclick="appendToBlik('${n}')">${n}</button>`).join('')}
                <button class="numpad-btn" onclick="clearBlik()">C</button>
                <button class="numpad-btn" onclick="appendToBlik('0')">0</button>
                <button class="numpad-btn" onclick="confirmBlik()" style="background:green;color:white">OK</button>
            </div>
            <button class="modal-btn cancel" onclick="showPaymentModal()">Powrót</button>
        </div>
    `;
}
function appendToBlik(v) { 
    const i = document.getElementById('blikInput');
    if (i.value.length < 6) i.value += v;
}
function clearBlik() { document.getElementById('blikInput').value = ''; }
function confirmBlik() {
    if (document.getElementById('blikInput').value.length === 6) processPayment('BLIK');
    else showAlert('Wpisz 6 cyfr', 'error');
}

function showReceipt(total, method) {
    const dateEl = document.getElementById('receiptDate');
    dateEl.textContent = new Date().toLocaleString();
    
    const content = document.getElementById('receiptContent');
    content.innerHTML = cart.map(item => {
        const promoActive = item.promotionPrice && (!item.cardOnly || (item.cardOnly && cart.hasLoyaltyCard));
        const price = promoActive ? item.promotionPrice : item.price;
        return `
            <div class="receipt-item" style="display:flex; justify-content:space-between; font-family:monospace; font-size:0.9em;">
                <span>${item.name.substring(0,20)}</span>
                <span>${item.quantity.toFixed(item.weight ? 3 : 0)} x ${price.toFixed(2)}</span>
            </div>
        `;
    }).join('') + `
        <div style="border-top:1px dashed #000; margin-top:10px; padding-top:5px; display:flex; justify-content:space-between; font-weight:bold; font-size:1.2em;">
            <span>SUMA:</span>
            <span>${total.toFixed(2)} zł</span>
        </div>
        <div style="margin-top:5px; font-size:0.8em; text-align:right;">Metoda: ${method}</div>
    `;
    
    document.getElementById('receiptModal').classList.add('show');
    playAudio('dziekuje-zapraszam-ponownie');
}

function closeReceiptModal() {
    document.getElementById('receiptModal').classList.remove('show');
    showStartScreen();
}

// --- Events ---

document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { 
        cancelWeight(); 
        cancelQuantity(); 
        closePaymentModal(); 
    }
    if (e.key === 'Enter') {
        if (document.activeElement === barcodeInput) {
            scanBarcode();
        } else if (document.getElementById('weightModal').classList.contains('show')) {
            confirmWeight();
        }
    }
    if (/[0-9]/.test(e.key) && e.target.tagName !== 'INPUT') { 
        barcodeInput.focus(); 
    }
});

function startBarcodeFocusInterval() {
    setInterval(() => {
        const anyModal = document.querySelector('.show') || 
                         document.getElementById('maintenanceScreen').style.display === 'flex';
        if (!anyModal && document.activeElement !== barcodeInput) barcodeInput.focus();
    }, 1000);
}

let logoClickCount = 0;
function handleLogoClick() {
    logoClickCount++;
    if (logoClickCount >= 5) {
        logoClickCount = 0;
        const pin = prompt("🔐 System Kontrolny\nPodaj PIN autoryzacyjny:");
        if (pin) verifyExitPin(pin);
    }
    setTimeout(() => { logoClickCount = 0; }, 3000);
}

async function verifyExitPin(pin) {
    try {
        const res = await fetch(`${API_URL}/login`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ pin })
        });
        if (res.ok) {
            window.desktopAPI.quit();
        } else {
            showAlert('Błędny PIN!', 'error');
        }
    } catch(e) { console.error(e); }
}

init();
