/**
 * The 11 palettes that come with Pilot. The values are the ones in addons/palettes/themes and
 * packages/web/src/extensions/eclipse/themes in Pilot's repository.
 */
const list = [
  { name: 'Catppuccin', scheme: 'dark', background: '#1e1e2e', text: '#cdd6f4', colors: ['#89b4fa', '#f38ba8', '#f9e2af', '#a6e3a1', '#94e2d5', '#89b4fa', '#f5c2e7'] },
  { name: 'Everforest', scheme: 'dark', background: '#2d353b', text: '#d3c6aa', colors: ['#7fbbb3', '#e67e80', '#dbbc7f', '#a7c080', '#83c092', '#7fbbb3', '#d699b6'] },
  { name: 'Gruvbox', scheme: 'dark', background: '#282828', text: '#d4be98', colors: ['#7daea3', '#ea6962', '#d8a657', '#a9b665', '#89b482', '#7daea3', '#d3869b'] },
  { name: 'Kanagawa', scheme: 'dark', background: '#1f1f28', text: '#dcd7ba', colors: ['#dcd7ba', '#c34043', '#c0a36e', '#76946a', '#6a9589', '#7e9cd8', '#957fb8'] },
  { name: 'Nord', scheme: 'dark', background: '#2e3440', text: '#d8dee9', colors: ['#81a1c1', '#bf616a', '#ebcb8b', '#a3be8c', '#88c0d0', '#81a1c1', '#b48ead'] },
  { name: 'Solitude', scheme: 'dark', background: '#101315', text: '#cacccc', colors: ['#798186', '#565d60', '#d9dbdc', '#9fa5a9', '#707070', '#798186', '#aeaeae'] },
  { name: 'Starship Dawn', scheme: 'dark', background: '#1e282b', text: '#e2dac1', colors: ['#ffab73', '#fb948e', '#e6bf7c', '#a7c489', '#80c1b2', '#8fb4df', '#d6a1c7'] },
  { name: 'Tokyo Night', scheme: 'dark', background: '#1a1b26', text: '#a9b1d6', colors: ['#7aa2f7', '#f7768e', '#e0af68', '#9ece6a', '#449dab', '#7aa2f7', '#ad8ee6'] },
  { name: 'Flexoki Light', scheme: 'light', background: '#fffcf0', text: '#100f0f', colors: ['#205ea6', '#d14d41', '#d0a215', '#879a39', '#3aa99f', '#205ea6', '#ce5d97'] },
  { name: 'Rose Pine', scheme: 'light', background: '#faf4ed', text: '#575279', colors: ['#56949f', '#b4637a', '#ea9d34', '#286983', '#d7827e', '#56949f', '#907aa9'] },
  { name: 'Starship Day', scheme: 'light', background: '#fff8e9', text: '#1e282b', colors: ['#a4420a', '#af3433', '#805b08', '#4d6a27', '#166c60', '#316397', '#984277'] }
] as const;

/** `id` is also the name of the picture in src/assets/screenshots/chat. */
export const palettes = list.map(palette => ({ ...palette, id: palette.name.toLowerCase().replaceAll(' ', '-') }));
