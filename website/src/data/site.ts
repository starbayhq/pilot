import { pilot } from './handbook.ts';

/** Names, descriptions and addresses that more than one page uses. */
export const site = {
  name: 'Starbay Pilot',
  title: 'Starbay Pilot · Your AI agent. Always on board.',
  description:
    'Pilot is an open-source AI agent you host yourself. It keeps working when you close the tab and picks up unfinished replies after a restart.',
  preview: {
    path: '/social-preview.png',
    alt: 'Starbay Pilot. Your AI agent. Always on board. Beside the words, a rocket lifts off in front of the rising sun, over water.'
  },
  maker: { name: 'Arpit Jalan', website: 'https://www.arpitjalan.com/', github: 'https://github.com/arpitjalan', x: '@arpitjalan' }
} as const;

/** Starbay and its projects, for the footer. */
export const starbay = {
  name: 'Starbay',
  url: 'https://www.starbayhq.com',
  what: 'The home of all four',
  tagline: 'Build your starship. Call it home.',
  /** In the order of Starbay’s homepage. */
  projects: [
    { name: 'Pilot', url: 'https://pilot.starbayhq.com', what: 'Your AI agent' },
    { name: 'Outpost', url: 'https://outpost.starbayhq.com', what: 'Your always-on server' },
    { name: 'Logbook', url: 'https://logbook.starbayhq.com', what: 'Your notebook' },
    { name: 'Deck', url: 'https://deck.starbayhq.com', what: 'Your Linux workstation' }
  ]
} as const;

/** A file in Pilot's repository, at the version this site was checked against. */
export const inPilot = (path = '') => `${pilot.repo}/${path && !path.endsWith('/') ? 'blob' : 'tree'}/${pilot.commit}/${path}`;
