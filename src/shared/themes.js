// 通知框（HUD）的配色主題。通知框與設定頁的預覽共用。
// 會員等級決定能用哪些：Free 只有經典；Plus 多三款；Pro、Max 全部，另外可以自訂底色與強調色。
// 等級不夠時（例如會員資料還沒同步、或改用別的帳號）一律顯示經典配色。

export const TIER_RANK = { free: 0, plus: 1, pro: 2, max: 3 };

export const THEMES = [
  { id: 'default', tier: 'free', surface: '#18181b', tray: '#26262a', brand: '#10b981', brandInk: '#6ee7b7' },
  { id: 'mocha', tier: 'plus', surface: '#2b1d16', tray: '#3a2a20', brand: '#d6a46a', brandInk: '#f1cf9f' },
  { id: 'ocean', tier: 'plus', surface: '#0e2233', tray: '#173246', brand: '#38bdf8', brandInk: '#93dcfb' },
  { id: 'light', tier: 'plus', surface: '#fafafa', tray: '#ececf0', brand: '#10b981', brandInk: '#047857', light: true },
  { id: 'forest', tier: 'pro', surface: '#10261c', tray: '#1a3628', brand: '#34d399', brandInk: '#a7f3d0' },
  { id: 'sakura', tier: 'pro', surface: '#331a26', tray: '#462434', brand: '#f472b6', brandInk: '#fbcfe8' },
  { id: 'sunset', tier: 'pro', surface: '#33190f', tray: '#472416', brand: '#fb923c', brandInk: '#fed7aa' },
  { id: 'violet', tier: 'pro', surface: '#1e1836', tray: '#2b2349', brand: '#a78bfa', brandInk: '#ddd6fe' },
  { id: 'midnight', tier: 'pro', surface: '#000000', tray: '#141416', brand: '#60a5fa', brandInk: '#bfdbfe' },
];

/** 自訂配色要 Pro 以上。 */
export const CUSTOM_TIER = 'pro';

const HEX = /^#[0-9a-f]{6}$/i;

export const allowed = (tier, need) => (TIER_RANK[tier] ?? 0) >= (TIER_RANK[need] ?? 0);

function rgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function hex([r, g, b]) {
  return `#${[r, g, b].map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`;
}

/** 兩個顏色混合：t＝0 是 a、1 是 b。 */
function mix(a, b, t) {
  const x = rgb(a);
  const y = rgb(b);
  return hex(x.map((v, i) => v + (y[i] - v) * t));
}

/** 相對亮度（0～1），用來決定文字要用深色還是淺色。 */
function luminance(color) {
  const [r, g, b] = rgb(color).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * 實際要用的配色：等級不夠或資料不對時回到經典。
 * @param {{ theme?: string, surface?: string, accent?: string }} choice 設定裡的選擇
 * @param {string} tier 會員等級
 */
export function resolveTheme(choice, tier) {
  const id = choice?.theme ?? 'default';
  if (id === 'custom') {
    if (allowed(tier, CUSTOM_TIER) && HEX.test(choice.surface ?? '') && HEX.test(choice.accent ?? '')) {
      const light = luminance(choice.surface) > 0.45;
      return {
        id: 'custom',
        surface: choice.surface.toLowerCase(),
        tray: mix(choice.surface, light ? '#000000' : '#ffffff', 0.07),
        brand: choice.accent.toLowerCase(),
        brandInk: mix(choice.accent, light ? '#000000' : '#ffffff', light ? 0.35 : 0.5),
        light,
      };
    }
    return THEMES[0];
  }
  const theme = THEMES.find((t) => t.id === id);
  return theme && allowed(tier, theme.tier) ? theme : THEMES[0];
}

/** 配色對應的 CSS 變數（hud.css 用這些變數畫通知框）。 */
export function themeVars(theme) {
  const light = Boolean(theme.light);
  return {
    '--surface-rgb': rgb(theme.surface).join(', '),
    '--tray-rgb': rgb(theme.tray).join(', '),
    '--brand': theme.brand,
    '--brand-rgb': rgb(theme.brand).join(', '),
    '--brand-ink': theme.brandInk,
    '--text': light ? '#1c1c1e' : '#fafafa',
    '--text-2': light ? '#55555d' : '#a1a1aa',
    '--text-3': light ? '#6b6b73' : '#8e8e93',
    '--strong': light ? '#000000' : '#ffffff',
    '--quote': light ? '#18181b' : '#f4f4f5',
    '--tile': light ? '#e4e4e7' : mix(theme.surface, '#ffffff', 0.1),
    '--tray-text': light ? '#27272a' : '#e4e4e7',
    '--peer-bg': light ? 'rgba(0, 0, 0, 0.05)' : 'rgba(255, 255, 255, 0.06)',
    '--line': light ? 'rgba(0, 0, 0, 0.09)' : 'rgba(255, 255, 255, 0.08)',
    '--highlight': light ? 'rgba(255, 255, 255, 0.7)' : 'rgba(255, 255, 255, 0.06)',
  };
}

/** 把配色套到元素上（通知框、設定頁的預覽）。 */
export function applyTheme(el, theme) {
  for (const [k, v] of Object.entries(themeVars(theme))) el.style.setProperty(k, v);
  el.dataset.tone = theme.light ? 'light' : 'dark';
}
