const { loadStore, saveStore } = require('../store');

const email = process.argv[2];
if (!email) {
  console.error('Usage: node scripts/make-admin.js email@example.com');
  process.exit(1);
}

const store = loadStore();
const user = store.users.find((item) => item.email === email);
if (!user) {
  console.error('User not found. Register first.');
  process.exit(1);
}

user.role = 'admin';
saveStore(store);
console.log(`${email} is now an admin.`);
