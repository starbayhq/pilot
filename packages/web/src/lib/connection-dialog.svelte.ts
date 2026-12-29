import { onMount } from 'svelte';
import { getUnauthorizedHandler } from './api';
import './connection-dialog.css';

export function connectionDialog(dialog: () => HTMLDialogElement, refresh: () => void) {
  const request = $state({ busy: false, error: '' });
  let timer: ReturnType<typeof setTimeout>, generation = 0;
  function reset() { clearTimeout(timer); return ++generation; }
  onMount(() => { dialog().showModal(); refresh(); return reset; });
  function begin(action: string) {
    const version = reset();
    request.busy = action !== 'refresh';
    request.error = '';
    return () => version === generation;
  }
  function poll(delay = 1000) { clearTimeout(timer); timer = setTimeout(refresh, delay); }
  return { request, begin, poll, handleUnauthorized: getUnauthorizedHandler() };
}
