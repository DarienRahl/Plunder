import { launchLogin } from './login.js';

const result = await launchLogin({
  onStatus: (msg, level) => console.log(`[${level}] ${msg}`),
});
process.exit(result.ok ? 0 : 1);
