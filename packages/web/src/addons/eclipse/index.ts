import type { UiExtension } from '../../lib/ui-extensions';
import Appearance from './Appearance.svelte';
import Home from './Home.svelte';

export default {
  id: 'addon.eclipse',
  appearance: Appearance,
  newConversation: Home
} satisfies UiExtension;
