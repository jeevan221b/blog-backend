// One-off helper: generates a bcrypt hash for your admin password.
// Usage: node scripts/hash-password.mjs "your-chosen-password"
// Paste the output into .env as ADMIN_PASSWORD_HASH

import bcrypt from "bcryptjs";

const password = process.argv[2];

if (!password) {
  console.error('Usage: node scripts/hash-password.mjs "your-chosen-password"');
  process.exit(1);
}

const hash = bcrypt.hashSync(password, 10);
console.log(hash);
