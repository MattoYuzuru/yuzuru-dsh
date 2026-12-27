import React from 'react';
import { createRoot } from 'react-dom/client';

const params = new URLSearchParams(location.search);
const lang = params.get('lang') === 'en' ? 'en' : 'ru';
document.documentElement.lang = lang;
for (const name of ['dark', 'compact', 'settings']) {
  document.documentElement.classList.toggle(name, params.has(name));
}
const app = document.querySelector('#app');
const width = Number(params.get('compact'));
if (Number.isInteger(width) && width >= 280 && width <= 740) app.style.maxWidth = width + 'px';

// Optional measurement for the in-app browser. Exclude intentional internal
// scroll areas (wide tables, seat rows, code). Never copy any chat content.
if (params.has('measure')) {
  const report = document.createElement('output');
  report.className = 'qa-measure';
  document.body.append(report);
  const selectors = [
    '.dots-main', '.dots-chat-topbar', '.dots-chat-stream', '.dots-composer-dock',
    '.dots-today', '.dots-surface-card', '.dots-settings', '[data-dots-pane]',
    '.dots-modal-body', '.dots-preset-detail', '.dots-popover',
  ];
  let frame;
  const check = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const failures = [];
      const bounds = app.getBoundingClientRect();
      for (const selector of selectors) for (const el of app.querySelectorAll(selector)) {
        if (!el.clientWidth) continue;
        const r = el.getBoundingClientRect();
        const excess = Math.round(Math.max(el.scrollWidth - el.clientWidth, r.right - bounds.right, bounds.left - r.left));
        if (excess > 2) failures.push(selector + ' +' + excess);
      }
      report.textContent = Math.round(bounds.width) + 'px · overflow ' + (failures.join(', ') || '0');
    });
  };
  const observer = new MutationObserver(check);
  observer.observe(app, { subtree: true, childList: true, attributes: true });
  window.addEventListener('resize', check);
  document.fonts?.ready.then(check);
  window.addEventListener('pagehide', () => {
    observer.disconnect();
    window.removeEventListener('resize', check);
    cancelAnimationFrame(frame);
  }, { once: true });
}
window.__ModuleLoader__ = {
  load(spec) {
    const plugin = spec.factory(name => {
      if (name === 'react') return React;
      throw new Error('Missing host module ' + name);
    });
    const h = React.createElement;
    const cleanups = [];
    const slots = [];
    const ctx = {
      get(name) { return this[name]; },
      effect(fn) { cleanups.push(fn()); },
      slots: {
        inject(name, factory) { cleanups.push(factory()); },
        register(meta, component) {
          slots.push({ meta, component });
          return () => {};
        },
      },
      locale: {
        register() { return () => {}; },
        bind() { return key => plugin.LOCALES[lang][key] ?? key; },
      },
    };
    const store = plugin.mountDots(ctx, (_, sinks) => {
      const stream = new EventSource('/events');
      stream.onmessage = event => {
        const frame = JSON.parse(event.data);
        if (frame.type === 'baseline') sinks.baseline(frame);
        else sinks.update(frame);
      };
      stream.onerror = () => sinks.failed();
      return () => stream.close();
    });
    if (params.get('view') === 'today') store.setActiveView('today');
    if (params.get('view') === 'presets') store.setNewBotModalOpen(true);
    if (params.has('section') && /^[a-z]+$/.test(params.get('section'))) store.openDotsSettings(params.get('section'));
    const name = params.has('settings') ? 'settings.section' : 'main';
    const root = createRoot(document.querySelector('#app'));
    root.render(h(React.Fragment, null, ...slots
      .filter(s => [name, 'shell.overlay'].includes(s.meta.name))
      .map(({ meta, component }) => h(component, {
        key: meta.id || meta.name, ...meta.inject(), t: ctx.locale.bind(meta.locale),
      }))));
    window.addEventListener('pagehide', () => {
      root.unmount();
      for (const fn of cleanups.reverse()) fn?.();
    }, { once: true });
  },
};

// No hardware access. Opt in to two silent Web Audio sources for device switching.
if (params.has('devices')) {
  const sources = ['Studio', 'Headset'].map(label => ({
    kind: 'audioinput', label: 'QA ' + label, deviceId: 'demo-' + label,
  }));
  const devices = Object.assign(new EventTarget(), {
    enumerateDevices: async () => sources,
    async getUserMedia({ audio }) {
      const deviceId = audio?.deviceId?.exact ?? audio?.deviceId?.ideal ?? sources[0].deviceId;
      if (!sources.some(s => s.deviceId === deviceId)) throw new Error('Unknown preview input');
      const context = new AudioContext();
      const { stream } = context.createMediaStreamDestination();
      const [track] = stream.getTracks();
      track.getSettings = () => ({ deviceId });
      const stop = track.stop.bind(track);
      track.stop = () => { stop(); void context.close(); };
      return stream;
    },
  });
  Object.defineProperty(navigator, 'mediaDevices', { value: devices });
}

// Supply a QA-only image through the composer's actual file handler. No clipboard.
if (params.has('photo')) {
  const picker = document.createElement('button');
  picker.textContent = 'QA · PNG';
  picker.style.cssText = 'position:fixed;bottom:2px;left:2px;z-index:10000';
  picker.onclick = () => {
    const input = document.querySelector('input[type=file][accept*="image"]');
    if (!input) return;
    const canvas = document.createElement('canvas');
    canvas.width = 480;
    canvas.height = 270;
    const ctx = canvas.getContext('2d');
    for (const [index, color] of ['#0755dd', '#ee382f', '#078c39'].entries()) {
      ctx.fillStyle = color;
      ctx.fillRect(index * 160, 0, 160, 270);
    }
    canvas.toBlob(blob => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([blob], 'colors.png', { type: blob.type }));
      input.files = transfer.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      picker.remove();
    });
  };
  document.body.append(picker);
}
