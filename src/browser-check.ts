// Open one address through the assistant's Chrome extension and print what it saw. No model involved.
//   npm run browser-check -- https://www.opentable.com
import { checkSite } from "./tools/browser";
import { startExtensionBridge, stopExtensionBridge } from "./tools/extension";

const url = process.argv[2];
if (!url) {
  console.error("Usage: npm run browser-check -- https://example.com");
  process.exit(1);
}
console.log("Stop the assistant first if it is running: only one program can talk to the extension at a time.\n");
console.log("Waiting for the Chrome extension (up to 30 seconds; it retries every half minute)...\n");
try {
  startExtensionBridge();
  console.log(await checkSite(url));
} catch (e) {
  console.error(`Could not run the check: ${(e as Error).message}`);
}
stopExtensionBridge();
process.exit(0);
