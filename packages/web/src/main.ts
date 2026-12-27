import { mount } from 'svelte';
import App from './App.svelte';

const target = document.getElementById('app')!;
// Without the workspace stylesheet, an off-screen reply can be marked as read.
if (getComputedStyle(target).getPropertyValue('--workspace-ready')) {
  target.replaceChildren();
  mount(App, { target });
}

if (window.isSecureContext && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register(import.meta.env.BASE_URL + 'sw.js').catch(error => {
    console.warn('Could not register the Pilot service worker.', error);
  });
}
