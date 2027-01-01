export const SIWE_COOKIE = "favour_siwe_nonce";
export const SIWE_PREFIX = "auth:siwe:";
export const SIWE_TTL_S = 300;

// The first line of a World App sign-in names the site that asked for it. MiniKit
// writes the whole origin ("https://our-host") and World App signs it that way on
// iPhone and Android; the sign-in standard also allows the bare host. Those two exact
// spellings of our own origin pass. Every other text is another site.
export function isSignInForOrigin(domain: string, origin: string): boolean {
  return domain === origin || domain === new URL(origin).host;
}
