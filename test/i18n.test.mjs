// Interface languages: every language has every text, and the browser's language maps to the right one. Run: node test/i18n.test.mjs
import { LANGS, TEXTS, match } from '../extension/i18n.js';
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(ok ? 'PASS' : 'FAIL', name, extra); };
const shape = (l) => Object.entries(TEXTS[l]).map(([k, v]) => k + (v.includes('{0}') ? '{0}' : '') + (v ? '' : ' empty')).sort().join();
for (const l of Object.keys(LANGS)) check(`${l} is complete`, !!TEXTS[l] && shape(l) === shape('en'));
const expected = { 'en-GB': 'en', zh: 'zh-CN', 'zh-SG': 'zh-CN', 'zh-HK': 'zh-TW', 'zh-Hant-TW': 'zh-TW', 'pt-PT': 'pt-BR', 'es-419': 'es', 'fr-CA': 'fr', kok: 'en', ru: 'en' };
for (const [ui, lang] of Object.entries(expected)) check(`${ui} -> ${lang}`, match(ui) === lang, match(ui));
console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
