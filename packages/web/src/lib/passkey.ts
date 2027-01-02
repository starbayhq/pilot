import {
  startAuthentication, WebAuthnError, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON
} from '@simplewebauthn/browser';
import { api, ApiError, Unreachable } from './api';

export type AccessMode = { mode: 'token'; command: string } | { mode: 'passkey'; setup: boolean; recovery: boolean };

export async function confirmPasskey(change: { name: string } | { remove: string } | { telegram: true } | { mcp: true } | { workspace: true } | { providers: true } | { addons: true }, current: () => boolean) {
  const optionsJSON = await api<PublicKeyCredentialRequestOptionsJSON>('passkeys/change/options', 'POST', change);
  if (!current()) return;
  const response = await startAuthentication({ optionsJSON });
  if (!current()) return;
  return api<{ options?: PublicKeyCredentialCreationOptionsJSON; signedOut?: boolean }>('passkeys/change/verify', 'POST', response);
}

export function passkeyError(error: unknown) {
  if (error instanceof ApiError || error instanceof Unreachable) return error.message;
  if (error instanceof WebAuthnError) {
    if (error.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') return 'This passkey is already registered.';
    if (error.code === 'ERROR_INVALID_RP_ID' || error.code === 'ERROR_INVALID_DOMAIN') return 'Open Pilot at its configured sign-in address.';
    if (error.code === 'ERROR_CEREMONY_ABORTED' || (error.cause instanceof Error && error.cause.name === 'NotAllowedError')) {
      return 'The passkey prompt was canceled or timed out.';
    }
  }
  return 'Could not use a passkey. Try again or choose another passkey.';
}
