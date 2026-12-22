// Loader for the optional native C++ N-API addon (headless/native/owb_native.node).
// Falls back cleanly to null if the addon is not compiled for this platform or
// disabled via OWB_DISABLE_NATIVE=1.
import {createRequire} from 'node:module';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

let cached;
let loaded = false;

export function getNativeAddon() {
  if (loaded) return cached;
  loaded = true;
  if (process.env.OWB_DISABLE_NATIVE === '1') {
    cached = null;
    return cached;
  }
  try {
    const addonPath = fileURLToPath(new URL('./native/owb_native.node', import.meta.url));
    if (!existsSync(addonPath)) {
      cached = null;
      return cached;
    }
    const require = createRequire(import.meta.url);
    cached = require(addonPath);
  } catch {
    cached = null;
  }
  return cached;
}
