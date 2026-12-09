// Browser bundle entry for webauthn-polyfills@0.1.7.
// Rebuild with:
// npx esbuild src/client/webauthn-polyfill-entry.js --bundle --format=esm --platform=browser --minify --outfile=public/js/webauthn-polyfills.js --banner:js="/* webauthn-polyfills@0.1.7 Apache-2.0 */"
import '../../node_modules/webauthn-polyfills/esm/json_serialization.js';
import { applyPolyfill } from '../../node_modules/webauthn-polyfills/esm/client_capabilities.js';

const userAgent = globalThis.navigator?.userAgent;
if (userAgent && globalThis.PublicKeyCredential) {
  applyPolyfill(userAgent);
}
