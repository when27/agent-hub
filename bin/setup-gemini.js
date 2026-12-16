import { main } from './updater.js';
await main(['install', '--component', 'gemini', ...process.argv.slice(2)]);
