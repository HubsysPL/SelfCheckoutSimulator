// --- Klawiatura ekranowa (HUB-343) ---
(function() {
    'use strict';

    let keyboardContainer = null;
    let keyboardInput = null;
    let currentConfig = null;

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
        input.type = 'text';
        input.id = 'keyboard-input';
        input.readOnly = true;
        input.value = '';
        input.className = 'osk-input';

        const keysContainer = document.createElement('div');
        keysContainer.className = 'osk-row oskNumpad';

        const keys = [
            '1','2','3','4','5','6','7','8','9','0',
            'q','w','e','r','t','y','u','i','o','p',
            'a','s','d','f','g','h','j','k','l',
            'z','x','c','v','b','n','m',',','.','?',
            '⌫',' ','✓'
        ];

        keys.forEach(key => {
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
        cancelBtn.onclick = closeKeyboard;

        container.appendChild(header);
        container.appendChild(input);
        container.appendChild(keysContainer);
        container.appendChild(confirmBtn);
        container.appendChild(cancelBtn);
        document.body.appendChild(container);
        keyboardContainer = container;
        keyboardInput = input;
    }

    function openKeyboard(config) {
        if (!keyboardContainer) createKeyboard();
        keyboardInput = keyboardContainer.querySelector('#keyboard-input') || keyboardInput;
        keyboardInput.value = '';
        currentConfig = config || {};

        const titleEl = keyboardContainer.querySelector('.osk-title');
        if (titleEl && currentConfig.title) titleEl.textContent = currentConfig.title;

        const target = currentConfig.target;
        if (typeof target === 'string') {
            keyboardInput = document.getElementById(target) || keyboardInput;
        } else if (target && target instanceof Element) {
            keyboardInput = target;
        }

        keyboardContainer.style.display = 'flex';
        if (keyboardInput) keyboardInput.focus();
    }

    function closeKeyboard() {
        if (keyboardContainer) {
            keyboardContainer.style.display = 'none';
        }
        keyboardInput = null;
        currentConfig = null;
    }

    function pressKey(key) {
        if (!keyboardInput) return;
        if (key === '⌫') {
            keyboardInput.value = keyboardInput.value.slice(0, -1);
            if (currentConfig.onChange) currentConfig.onChange(keyboardInput.value);
        } else if (key === ' ') {
            keyboardInput.value += ' ';
            if (currentConfig.onChange) currentConfig.onChange(keyboardInput.value);
        } else if (key === '✓') {
            submitKeyboard();
        } else {
            if (currentConfig.digitsOnly && !/[0-9]/.test(key)) return;
            if (currentConfig.maxLength && keyboardInput.value.length >= currentConfig.maxLength) return;
            keyboardInput.value += key;
            if (currentConfig.onChange) currentConfig.onChange(keyboardInput.value);
        }
        keyboardInput.focus();
    }

    function submitKeyboard() {
        if (!keyboardInput) return;
        const value = keyboardInput.value;
        if (currentConfig.onSubmit) currentConfig.onSubmit(value);
        closeKeyboard();
    }

    window.addEventListener('click', (e) => {
        if (keyboardContainer && keyboardContainer.style.display !== 'none' &&
            !keyboardContainer.contains(e.target) && keyboardInput && !keyboardInput.contains(e.target)) {
            closeKeyboard();
        }
    });

    window.onScreenKeyboard = {
        open: openKeyboard
    };
})();
