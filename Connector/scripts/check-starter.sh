#!/bin/sh
# Validates the Deplai starter inside the pinned Node image against a real PostgreSQL.
set -e
apt-get update -qq >/dev/null && apt-get install -y -qq openssl >/dev/null
cp -r /src /app && cd /app
npm ci --no-audit --no-fund 2>&1 | tail -2
npx prisma validate
npx prisma generate 2>&1 | tail -2
npx prisma db push --skip-generate 2>&1 | tail -2
npx prisma db seed 2>&1 | tail -2
npx tsc --noEmit && echo TSC_OK
npm run build 2>&1 | tail -15
(npm run start -- -p 3000 >/tmp/s.log 2>&1 &)
sleep 6
node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>r.text()).then(t=>console.log('HEALTH',t))"
