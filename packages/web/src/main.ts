import { mount } from 'svelte';
import App from './App.svelte';
import { reportClosedDialogs } from './lib/lazy-dialog';

// Safari 17.4–17.6 and Firefox 125 support the workspace but lack URL.parse.
URL.parse ??= (input, base) => {
  try { return new URL(input, base); } catch { return null; }
};

const target = document.getElementById('app')!;
// Without the workspace stylesheet, an off-screen reply can be marked as read.
if (getComputedStyle(target).getPropertyValue('--workspace-ready')) {
  target.replaceChildren();
  reportClosedDialogs();
  mount(App, { target });
}

if (window.isSecureContext && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register(import.meta.env.BASE_URL + 'sw.js').catch(error => {
    console.warn('Could not register the Pilot service worker.', error);
  });
}
