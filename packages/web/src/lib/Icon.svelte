<script module lang="ts">
  export const paths = {
    palette: 'M21 12a9 9 0 1 0-9 9h1a2.3 2.3 0 0 0 1.7-3.9 1.5 1.5 0 0 1 1.1-2.6H18a3 3 0 0 0 3-2.5z M7 10h.1m3-3h.1m4 0h.1m3 3h.1',
    system: 'M3 4h18v13H3zM12 17v4m-4 0h8',
    light: 'M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0z M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
    dark: 'M20.5 14.6a8.8 8.8 0 0 1-11-11.1A8.9 8.9 0 1 0 20.5 14.6z',
    chats: 'M4 4h16v12H9l-5 4V4z',
    folder: 'M3 6a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
    settings: 'M9 4l1-2h4l1 2 2 1 2.5-.2 2 3.5-1.5 2.2v3l1.5 2.2-2 3.5L17 19l-2 1-1 2h-4l-1-2-2-1-2.5.2-2-3.5L4 13.5v-3L2.5 8.3l2-3.5L7 5Z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0Z',
    search: 'M16 10a6 6 0 1 1-12 0 6 6 0 0 1 12 0zm-1.8 4.2L21 21',
    copy: 'M8 8h12v13H8z M15 5V3H3v13h2',
    wrap: 'M3 5h18M3 11h14a3 3 0 0 1 0 6h-4m3-3-3 3 3 3M3 17h5',
    notebook: 'M6 3h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M9 3v18m3-12h5m-5 4h4',
    page: 'M5 3h9l5 5v13H5z M14 3v6h5',
    changes: 'M14 2H5a1 1 0 0 0-1 1v18a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V8l-6-6ZM14 2v6h6M8 10h4m-2-2v4m-2 4h8',
    chevron: 'm9 6 6 6-6 6',
    check: 'm5 12 4 4L19 6',
    action: 'M13 2 4 14h7l-1 8 10-13h-8z',
    pin: 'm14 3 7 7-2 2-1-1-5 5v4l-9-9h4l5-5-1-1zM8.5 15.5 3 21',
    archive: 'M3 4h18v4H3zM5 8v12h14V8M10 12h4',
    calendar: 'M3 5h18v16H3zM7 3v4m10-4v4M3 10h18M7 14h3m4 0h3',
    panel: 'M3 4h18v16H3z M3 4v16h11V4z',
    panelLeft: 'M3 4h18v16H3z M10 4v16h11V4z',
    refresh: 'M20 11a8 8 0 1 0-2 6M20 4v7h-7',
    undo: 'M8 4 3 9l5 5M3 9h11a6 6 0 0 1 0 12h-3',
    terminal: 'M4 5l7 7-7 7m9-1h7',
    steps: 'M3 6l1.8 1.8L8 4.5M12 6h9M3 13l1.8 1.8L8 11.5M12 13h9M4 20h2M12 20h9',
    plus: 'M12 5v14M5 12h14',
    paperclip: 'm20 11-8.5 8.5a5.3 5.3 0 0 1-7.5-7.5l9-9a3.6 3.6 0 1 1 5.1 5.1l-9 9a1.9 1.9 0 0 1-2.7-2.7l8-8',
    bulb: 'M9 17c0-3-3.5-3.5-3.5-8a6.5 6.5 0 1 1 13 0c0 4.5-3.5 5-3.5 8z M9.5 20h5m-4 2h3',
    flag: 'M5 21V4h13l-3 4 3 4H5',
    close: 'm6 6 12 12M18 6 6 18',
    exit: 'M10 4H5v16h5m5-12 4 4-4 4m-6-4h10',
    send: 'M12 19V5m-6 6 6-6 6 6',
    followUp: 'M9 20V4m-6 6 6-6 6 6M22 16a5 5 0 1 1-10 0 5 5 0 1 1 10 0M17 13.5V16l1.5 1',
    down: 'M12 4v16m-6-6 6 6 6-6',
    stop: 'M6 6h12v12H6z',
    more: 'M12 5v.6m0 6.1v.6m0 6.1v.6',
    pencil: 'm4 16-1 5 5-1L20 8l-4-4L4 16z M13 7l4 4',
    branch: 'M6 8v8c0-6 12-2 12-8 M9 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M21 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M9 19a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    menu: 'M4 6h16M4 12h16M4 18h16',
    alert: 'M12 4v10m0 5v.1',
    dots: 'M5 12h.1m6.8 0h.1m6.8 0h.1',
    minus: 'M6 12h12',
    external: 'M14 4h6v6m0-6-9 9m7 1v6H4V6h6'
  };
</script>
<script lang="ts">
  let { name }: { name: keyof typeof paths } = $props();
</script>
<svg width="16" height="16" viewBox="0 0 24 24" fill={name === 'stop' || name === 'panel' || name === 'panelLeft' ? 'currentColor' : 'none'}
  stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d={paths[name]} />
</svg>
