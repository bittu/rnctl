// Nothing else may be imported statically: older Node fails to load the rest before it can explain why.
import { unsupportedNodeMessage } from './node-version.js';

const message = unsupportedNodeMessage(process.versions.node);
if (message) {
  console.error(message);
  process.exitCode = 1;
} else {
  await import('./index.js');
}
