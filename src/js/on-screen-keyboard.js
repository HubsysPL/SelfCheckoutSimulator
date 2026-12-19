// --- Klawiatura ekranowa (HUB-343) ---
(function() {
    'use strict';

    let keyboardContainer = null;
    let displayInput = null;
    let targetInput = null;
    let currentValue = '';
    let currentConfig = null;
    // Klik, który otwiera klawiaturę, dociera również do handlera 'klik poza
    // zamyka' (faza bubble) — bez tej flagi klawiatura otwierała się i
    // natychmiast zamykała, przez co wyglądała jak niedziałająca (HUB-364).
    let ignoreOutsideClose = false;

    function createKeyboard() {
        const container = document.createElement('div');
        container.id = 'keyboard-container';
        container.className = 'osk-modal';
        container.style.display = 'none';

        const header = document.createElement('div');
        header.className = 'osk-header';

        const title = document.createElement('div');
        title.className = 'osk-title';
        title.textContent = 'Wpisz kod';

        const closeBtn = document.createElement('button');
        closeBtn.className = 'osk-close';
        closeBtn.type = 'button';
        closeBtn.textContent = '✕';
        closeBtn.onclick = closeKeyboard;

        header.appendChild(title);
        header.appendChild(closeBtn);

        const input = document.createElement('input');
        input.type = 'password';
        input.id = 'keyboard-input';
        input.readOnly = true;
        input.value = '';
        input.className = 'osk-input';
        input.setAttribute('autocomplete', 'off');
        input.setAttribute('aria-label', 'Wprowadzany kod');

        const keysContainer = document.createElement('div');
        keysContainer.className = 'osk-row oskNumpad';

        const keys = [
            '1','2','3','4','5','6','7','8','9','0',
            'q','w','e','r','t','y','u','i','o','p',
            'a','s','d','f','g','h','j','k','l',
            'z','x','c','v','b','n','m',',','.','?',
            '⌫',' ','✓'
        ];

        // Dla pól cyfrowych (PIN pracownika, kod EAN-13) wystarczą cyfry —
        // pełna klawiatura literowa była zbyt wysoka i wychodziła poza ekran
        // kasy samoobsługowej (HUB-364).
        const visibleKeys = currentConfig.digitsOnly === true
            ? ['1','2','3','4','5','6','7','8','9','0','C','⌫','✓']
            : keys;

        visibleKeys.forEach(key => {
            const btn = document.createElement('button');
            btn.className = 'osk-key';
            btn.type = 'button';
            btn.textContent = key;
            btn.addEventListener('click', () => pressKey(key));
            keysContainer.appendChild(btn);
        });

        const confirmBtn = document.createElement('button');
        confirmBtn.className = 'osk-btn oskOk';
        confirmBtn.type = 'button';
        confirmBtn.textContent = '✓ Potwierdź';
        confirmBtn.onclick = submitKeyboard;

        const cancelBtn = document.createElement('button');
        cancelBtn.className = 'osk-btn oskCancel';
        cancelBtn.type = 'button';
        cancelBtn.textContent = '✕ Anuluj';
        cancelBtn.onclick = () => closeKeyboard(true);

        container.appendChild(header);
        container.appendChild(input);
        container.appendChild(keysContainer);
        container.appendChild(confirmBtn);
        container.appendChild(cancelBtn);
        document.body.appendChild(container);
        keyboardContainer = container;
        displayInput = input;
    }

    function openKeyboard(config) {
        currentConfig = config || {};
        if (!keyboardContainer) createKeyboard();
        currentValue = '';

        const titleEl = keyboardContainer.querySelector('.osk-title');
        if (titleEl && currentConfig.title) titleEl.textContent = currentConfig.title;

        // Element docelowy (np. ukryty input z PIN-em) — wartość trafia do
        // niego, a widoczne pole klawiatury pokazuje ją maską (gwiazdki).
        const target = currentConfig.target;
        targetInput = typeof target === 'string'
            ? document.getElementById(target)
            : (target && target instanceof Element ? target : null);

        renderValue();
        keyboardContainer.style.display = 'flex';
        ignoreOutsideClose = true;
        setTimeout(() => { ignoreOutsideClose = false; }, 0);
        if (displayInput) displayInput.focus();
    }

    function renderValue() {
        if (displayInput) displayInput.value = currentValue;
        if (targetInput) targetInput.value = currentValue;
        if (currentConfig.onChange) currentConfig.onChange(currentValue);
    }

    function closeKeyboard(cancelled = true) {
        const onCancel = cancelled && currentConfig ? currentConfig.onCancel : null;
        if (keyboardContainer) {
            keyboardContainer.style.display = 'none';
        }
        targetInput = null;
        currentValue = '';
        currentConfig = null;
        if (typeof onCancel === 'function') onCancel();
    }

    function pressKey(key) {
        if (key === '\u232B') {
            currentValue = currentValue.slice(0, -1);
            renderValue();
        } else if (key === 'C') {
            currentValue = '';
            renderValue();
        } else if (key === ' ') {
            currentValue += ' ';
            renderValue();
        } else if (key === '\u2713') {
            submitKeyboard();
        } else {
            if (currentConfig.digitsOnly && !/[0-9]/.test(key)) return;
            if (currentConfig.maxLength && currentValue.length >= currentConfig.maxLength) return;
            currentValue += key;
            renderValue();
        }
        if (displayInput) displayInput.focus();
    }

    function submitKeyboard() {
        const value = currentValue;
        const onSubmit = currentConfig ? currentConfig.onSubmit : null;
        closeKeyboard(false);
        if (typeof onSubmit === 'function') onSubmit(value);
    }

    window.addEventListener('click', (e) => {
        if (ignoreOutsideClose) return;
        if (keyboardContainer && keyboardContainer.style.display !== 'none' &&
            !keyboardContainer.contains(e.target) && targetInput && !targetInput.contains(e.target)) {
            closeKeyboard(true);
        }
    });

    window.onScreenKeyboard = {
        open: openKeyboard
    };
})();
