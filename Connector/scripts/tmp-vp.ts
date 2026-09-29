import { runTypedVerification } from '../src/lib/deplai-build/verification-runners';
runTypedVerification(process.argv[2], ['postgres-api', 'apps/api', 'database/schema.sql'], new AbortController().signal).then(r => console.log(r?.summary?.slice(0, 700)));
