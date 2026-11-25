/**
 * Whether an address may be handed to the operating system's default handler.
 *
 * The UI whitelists most links before rendering them, but a new component or a
 * link that slipped through elsewhere must not be able to launch a local file
 * or wake an unrelated application, so every address is re-checked at the
 * window boundary. Only the schemes with a browser or mail handler are allowed;
 * a malformed address is refused rather than guessed at.
 */
export function isSafeExternalUrl(target: string): boolean {
  try {
    const { protocol } = new URL(target)
    return protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:'
  } catch {
    return false
  }
}
