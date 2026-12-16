import { main } from './updater.js';
await main(['install', '--component', 'skills', ...process.argv.slice(2)]);
