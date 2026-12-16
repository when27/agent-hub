import { main } from './updater.js';
await main(['install', '--component', 'embeddings', ...process.argv.slice(2)]);
