// Wspólny menedżer motywów (offline, bez zależności zewnętrznych)
(function (global) {
    'use strict';

    const THEMES = {
        classic: { id: 'classic', label: 'Klasyczny (Jasny)', dark: false },
        dark: { id: 'dark', label: 'Ciemny (Dark POS)', dark: true },
        emerald: { id: 'emerald', label: 'Szmaragdowy (Retail)', dark: false },
        amber: { id: 'amber', label: 'Bursztynowy (Dyskont)', dark: false },
        contrast: { id: 'contrast', label: 'Wysoki kontrast (Dostępność)', dark: true }
    };

    const STORAGE_KEY_PREFIX = 'scs_theme_';
    const STORAGE_CUSTOM_KEY = 'scs_theme_custom';

    function safeThemeId(id) {
        return THEMES[id] ? id : 'classic';
    }

    function hexToSoftRgba(hex, alpha) {
        const clean = String(hex || '').replace('#', '').trim();
        if (!/^[0-9a-fA-F]{6}$/.test(clean)) return '';
        const r = parseInt(clean.slice(0, 2), 16);
        const g = parseInt(clean.slice(2, 4), 16);
        const b = parseInt(clean.slice(4, 6), 16);
        return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }

    function applyCustomColors(custom) {
        const root = document.documentElement;
        const keys = ['--scs-primary', '--scs-primary-hover', '--scs-primary-soft', '--scs-bg', '--scs-surface', '--scs-text', '--scs-terminal-accent'];
        keys.forEach(k => root.style.removeProperty(k));
        if (!custom || typeof custom !== 'object') return;

        if (custom.primary && /^#[0-9a-fA-F]{6}$/.test(custom.primary)) {
            root.style.setProperty('--scs-primary', custom.primary);
            root.style.setProperty('--scs-primary-hover', custom.primary);
            root.style.setProperty('--scs-terminal-accent', custom.primary);
            const soft = hexToSoftRgba(custom.primary, 0.14);
            if (soft) root.style.setProperty('--scs-primary-soft', soft);
        }
        if (custom.bg && /^#[0-9a-fA-F]{6}$/.test(custom.bg)) {
            root.style.setProperty('--scs-bg', custom.bg);
        }
        if (custom.surface && /^#[0-9a-fA-F]{6}$/.test(custom.surface)) {
            root.style.setProperty('--scs-surface', custom.surface);
        }
        if (custom.text && /^#[0-9a-fA-F]{6}$/.test(custom.text)) {
            root.style.setProperty('--scs-text', custom.text);
        }
    }

    function applyTheme(target, themeId, customColors) {
        const resolved = safeThemeId(themeId);
        const meta = THEMES[resolved];
        const root = document.documentElement;
        root.setAttribute('data-theme', resolved);
        root.setAttribute('data-bs-theme', meta.dark ? 'dark' : 'light');
        applyCustomColors(customColors);

        try {
            if (target) localStorage.setItem(STORAGE_KEY_PREFIX + target, resolved);
            if (customColors !== undefined) {
                localStorage.setItem(STORAGE_CUSTOM_KEY, JSON.stringify(customColors || {}));
            }
        } catch {}
        return resolved;
    }

    async function initTheme(target) {
        // Natychmiastowe użycie cache z localStorage, aby uniknąć migotania przed odpowiedzią /api/settings
        try {
            const cachedTheme = localStorage.getItem(STORAGE_KEY_PREFIX + target);
            const cachedCustom = JSON.parse(localStorage.getItem(STORAGE_CUSTOM_KEY) || '{}');
            if (cachedTheme) applyTheme(target, cachedTheme, cachedCustom);
        } catch {}

        try {
            const res = await fetch('/api/settings', { cache: 'no-store' });
            if (!res.ok) return;
            const settings = await res.json();
            const themesCfg = settings && settings.themes && typeof settings.themes === 'object' ? settings.themes : {};
            const targetTheme = themesCfg[target] || 'classic';
            const customColors = themesCfg.custom && typeof themesCfg.custom === 'object' ? themesCfg.custom : {};
            applyTheme(target, targetTheme, customColors);
        } catch {}
    }

    global.SCSTheme = {
        THEMES,
        applyTheme,
        initTheme,
        applyCustomColors
    };
})(window);
