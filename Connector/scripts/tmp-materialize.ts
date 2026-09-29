import { loadEnvConfig } from '@next/env';
import { closeDatabase, storedCandidate } from './lib/stored-candidate';

loadEnvConfig(process.cwd(), true);
storedCandidate(process.argv).then(c => console.log(JSON.stringify(c))).finally(closeDatabase);
