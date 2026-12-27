import {
  available as platformAvailable,
  capabilities as platformCapabilities,
  connectNative,
  createPlatformAdapter,
} from './platform-adapter.js';

export { connectNative };

export function capabilities(overrides = {}) {
  return platformCapabilities(overrides);
}

export function available(overrides = {}) {
  return platformAvailable(overrides);
}

// Only inherited pipes. No capture service on localhost, no shell, and no
// model credentials or untrusted strings in process arguments/environment.
export async function launchNative({ dataDir, signal, onMessage, onClose, redactor, exclusions, privateText }, overrides = {}) {
  const adapter = createPlatformAdapter(overrides);
  return adapter.launch({ dataDir, signal, onMessage, onClose, redactor, exclusions, privateText });
}
