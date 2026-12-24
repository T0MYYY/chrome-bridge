// Popup: live status (opening it also wakes the service worker for an immediate rescan), pairing code input, revoking agents
import { LANGS, loadLang } from './i18n.js';

const $ = (id) => document.getElementById(id);
const ask = (msg) => chrome.runtime.sendMessage(msg);

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// label is "name · publisher" for signed agents
function item(label, side, details) {
  const [name, publisher] = (label || t('unknownAgent')).split(' · ');
  const e = el('div', 'item');
  const head = el('div', 'head');
  head.append(el('span', 'name', name), side || '');
  const meta = el('div', 'meta list');
  meta.append(...[publisher, ...details].filter(Boolean).map((d) => el('span', '', d)));
  e.append(head, meta);
  return e;
}

let lang, t;
let lastKey = '';

async function applyLang() {
  const { chosen, code, t: translate } = await loadLang();
  [lang, t] = [code, translate];
  document.documentElement.lang = lang;
  for (const e of document.querySelectorAll('[data-t]')) e.textContent = t(e.dataset.t);
  $('lang').ariaLabel = t('language');
  $('lang').replaceChildren(new Option(t('auto'), ''), ...Object.entries(LANGS).map(([k, name]) => new Option(name, k)));
  $('lang').value = chosen;
  $('pairMsg').textContent = '';
  lastKey = '';
}

function ago(at) {
  const s = Math.round((Date.now() - at) / 1000);
  const [n, unit] = s < 60 ? [0, 'second'] : s < 3600 ? [s / 60, 'minute'] : s < 86400 ? [s / 3600, 'hour'] : [s / 86400, 'day'];
  return new Intl.RelativeTimeFormat(lang, { numeric: 'auto' }).format(-Math.round(n), unit);
}

function render(s) {
  // Don't redraw when nothing changed, so typing a code isn't interrupted
  const key = JSON.stringify(s, (k, v) => (k === 'lastSeen' ? undefined : v));
  if (key === lastKey) return;
  lastKey = key;

  const n = s.sessions.length;
  $('state').className = 'meta dot' + (n ? ' on' : '');
  $('state').textContent = n ? t('connected', n) : t(s.pending.length ? 'waiting' : 'idle');

  $('pairBox').hidden = !s.pending.length;
  $('pendingList').replaceChildren(
    ...s.pending.map((p) => item(p.agent, null, [p.cwd, t('port', p.port)]))
  );
  if (s.pending.length && document.activeElement !== $('code')) $('code').focus();

  $('sessionBox').hidden = !n;
  $('sessionList').replaceChildren(
    ...s.sessions.map((c) => item(c.agent, el('span', 'side', t('tabs', c.tabs)), [c.cwd, t('port', c.port), `pid ${c.pid}`]))
  );

  $('agentBox').hidden = !s.agents.length;
  $('agentList').replaceChildren(
    ...s.agents
      .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
      .map((a) => {
        const btn = el('button', 'revoke', t('revoke'));
        // Two-step confirmation (confirm() is unreliable in popups): the second click must come within 3 seconds
        btn.onclick = async () => {
          if (btn.dataset.armed !== '1') {
            btn.dataset.armed = '1';
            btn.textContent = t('confirmRevoke');
            setTimeout(() => {
              btn.dataset.armed = '';
              btn.textContent = t('revoke');
            }, 3000);
            return;
          }
          await ask({ type: 'revoke', pub: a.pub });
          lastKey = '';
          refresh();
        };
        return item(a.label, btn, [a.online ? t('online') : t('lastUsed', ago(a.lastSeen)), a.strength && t(a.strength), a.client, t('key', a.fp)]);
      })
  );

  $('hint').textContent = `v${s.version} · ${t('scanning')} 127.0.0.1:${s.basePort}-${s.basePort + s.span - 1}`;
}

async function refresh() {
  try {
    render(await ask({ type: 'status' }));
  } catch {
    $('state').textContent = t('noResponse');
  }
}

async function pair() {
  const code = $('code').value.trim();
  if (!code) return;
  $('pairBtn').disabled = true;
  $('pairMsg').className = 'msg';
  $('pairMsg').textContent = t('checking');
  const r = await ask({ type: 'pair', code }).catch((e) => ({ ok: false, error: String(e) }));
  $('pairBtn').disabled = false;
  $('pairMsg').className = 'msg ' + (r.ok ? 'ok' : 'err');
  $('pairMsg').textContent = r.ok ? t('paired', r.agent || t('unknownAgent')) : t(r.error);
  if (r.ok) $('code').value = '';
  refresh();
}

// Insert the dash while typing: XXXX-XXXX
$('code').addEventListener('input', (e) => {
  const v = e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 8);
  e.target.value = v.length > 4 ? v.slice(0, 4) + '-' + v.slice(4) : v;
  if (v.length === 8) pair();
});
$('code').addEventListener('keydown', (e) => e.key === 'Enter' && pair());
$('pairBtn').onclick = pair;
$('lang').onchange = async (e) => {
  await chrome.storage.local.set({ lang: e.target.value });
  await applyLang();
  refresh();
};

await applyLang();
refresh();
setInterval(refresh, 1000);
