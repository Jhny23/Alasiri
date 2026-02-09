const fs = require('fs');
const path = require('path');

const dataDir = path.join(__dirname, 'data');
const storePath = path.join(dataDir, 'store.json');

const defaultStore = {
  users: [],
  cars: [],
  car_photos: [],
  inquiries: [],
  scouting_requests: [],
  insurance_leads: [],
  blog_posts: [],
  favorites: [],
  comparisons: [],
  saved_searches: [],
  payments: []
};

const ensureStore = () => {
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  if (!fs.existsSync(storePath)) {
    fs.writeFileSync(storePath, JSON.stringify(defaultStore, null, 2));
  }
};

const loadStore = () => {
  ensureStore();
  const raw = fs.readFileSync(storePath, 'utf-8');
  return JSON.parse(raw);
};

const saveStore = (data) => {
  fs.writeFileSync(storePath, JSON.stringify(data, null, 2));
};

const now = () => new Date().toISOString();

module.exports = {
  loadStore,
  saveStore,
  now
};
