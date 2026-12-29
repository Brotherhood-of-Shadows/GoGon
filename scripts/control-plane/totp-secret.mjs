// scripts/control-plane/totp-secret.mjs - specs/tasks/2026-12-public-dashboard.md
// Prints a fresh GG_ADMIN_TOTP_SECRET line for .env. Type the same key into Google Authenticator.
//   node scripts/control-plane/totp-secret.mjs
import crypto from 'node:crypto';

const key = Array.from(crypto.randomBytes(32), byte => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[byte & 31]).join('');
console.log(`GG_ADMIN_TOTP_SECRET=${key}`);
console.error(`# Google Authenticator: + > Enter a setup key > account "GoGon", key ${key.match(/.{4}/g).join(' ')}, time based.`);
console.error('# Anyone with this key can make your codes: do not share it.');
