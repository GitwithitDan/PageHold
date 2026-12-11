/**
 * PageHold — Popup Controller v1.4
 * Writes settings to extension storage; content scripts pick them up via storage.onChanged.
 */

const api = (typeof browser !== 'undefined' && browser.storage) ? browser : chrome;

const SWITCHES = [
  { el: document.getElementById('toggle'), key: 'pagehold_enabled' },
  { el: document.getElementById('guard-toggle'), key: 'pagehold_guard' }
];

function paint(el, on) {
  el.classList.toggle('active', on);
  el.setAttribute('aria-checked', on ? 'true' : 'false');
}

function getSettings(cb) {
  const keys = SWITCHES.map((s) => s.key);
  let done = false;
  const finish = (res) => { if (!done) { done = true; cb(res || {}); } };
  const maybe = api.storage.local.get(keys, finish);
  if (maybe && typeof maybe.then === 'function') maybe.then(finish, () => finish({}));
}

getSettings((res) => {
  SWITCHES.forEach(({ el, key }) => paint(el, res[key] !== false)); // default on
});

SWITCHES.forEach(({ el, key }) => {
  const flip = () => {
    const next = !el.classList.contains('active');
    paint(el, next);
    api.storage.local.set({ [key]: next });
  };
  el.addEventListener('click', flip);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); }
  });
});
