const http = require('http');
const path = require('path');
const fs = require('fs');
const url = require('url');
const querystring = require('querystring');
const crypto = require('crypto');
const https = require('https');
const { loadStore, saveStore, now } = require('./store');

const PORT = process.env.PORT || 3000;
const sessions = new Map();

const generateId = () => crypto.randomUUID();

const hashPassword = (password) => crypto.scryptSync(password, 'alasiri-salt', 32).toString('hex');
const verifyPassword = (password, hash) => hashPassword(password) === hash;

const getSessionUser = (req, store) => {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/sessionId=([^;]+)/);
  if (!match) return null;
  const sessionId = match[1];
  const userId = sessions.get(sessionId);
  if (!userId) return null;
  return store.users.find((user) => user.id === userId) || null;
};

const setSession = (res, userId) => {
  const sessionId = generateId();
  sessions.set(sessionId, userId);
  res.setHeader('Set-Cookie', `sessionId=${sessionId}; Path=/; HttpOnly; SameSite=Lax`);
};

const clearSession = (req, res) => {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/sessionId=([^;]+)/);
  if (match) {
    sessions.delete(match[1]);
  }
  res.setHeader('Set-Cookie', 'sessionId=; Path=/; Max-Age=0');
};

const parseBody = (req) =>
  new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      const contentType = req.headers['content-type'] || '';
      if (contentType.includes('application/json')) {
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          resolve({});
        }
      } else {
        resolve(querystring.parse(body));
      }
    });
  });

const renderTemplate = (templateName, data = {}) => {
  const templatePath = path.join(__dirname, 'views', `${templateName}.ejs`);
  const template = fs.readFileSync(templatePath, 'utf-8');

  const include = (name, locals = {}) => {
    const merged = { ...data, ...locals };
    return renderTemplate(name, merged);
  };

  const compiled = template
    .replace(/`/g, '\\`')
    .replace(/<%-([\s\S]+?)%>/g, '${$1}')
    .replace(/<%=([\s\S]+?)%>/g, '${$1}')
    .replace(/<%([\s\S]+?)%>/g, '`; $1 out+=`');

  const body = `let out=''; with (locals) { out+=
\`${compiled}\`; }
return out;`;
  const renderFn = new Function('locals', 'include', body);
  return renderFn({ ...data, include }, include);
};

const sendHtml = (res, html, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
};

const sendJson = (res, payload, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
};

const sendRedirect = (res, location) => {
  res.writeHead(302, { Location: location });
  res.end();
};

const serveStatic = (req, res) => {
  const parsed = url.parse(req.url);
  const safePath = parsed.pathname.replace(/^\\//, '');
  const filePath = path.join(__dirname, 'public', safePath);
  if (!filePath.startsWith(path.join(__dirname, 'public'))) {
    return false;
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return false;
  }
  const ext = path.extname(filePath);
  const mimeMap = {
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml'
  };
  res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
  return true;
};

const mpesaRequest = (options, payload) =>
  new Promise((resolve, reject) => {
    const request = https.request(options, (response) => {
      let data = '';
      response.on('data', (chunk) => (data += chunk));
      response.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on('error', reject);
    request.write(JSON.stringify(payload));
    request.end();
  });

const mpesa = {
  async getAccessToken() {
    const key = process.env.MPESA_CONSUMER_KEY;
    const secret = process.env.MPESA_CONSUMER_SECRET;
    const auth = Buffer.from(`${key}:${secret}`).toString('base64');
    const options = {
      hostname: 'sandbox.safaricom.co.ke',
      path: '/oauth/v1/generate?grant_type=client_credentials',
      method: 'GET',
      headers: { Authorization: `Basic ${auth}` }
    };
    return new Promise((resolve, reject) => {
      const request = https.request(options, (response) => {
        let data = '';
        response.on('data', (chunk) => (data += chunk));
        response.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            resolve(parsed.access_token);
          } catch (error) {
            reject(error);
          }
        });
      });
      request.on('error', reject);
      request.end();
    });
  },
  async stkPush({ phone, amount, accountRef, description, callbackUrl }) {
    const timestamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    const passkey = process.env.MPESA_PASSKEY;
    const businessShortCode = process.env.MPESA_BUSINESS_SHORT_CODE;
    const password = Buffer.from(`${businessShortCode}${passkey}${timestamp}`).toString('base64');
    const token = await this.getAccessToken();
    const options = {
      hostname: 'sandbox.safaricom.co.ke',
      path: '/mpesa/stkpush/v1/processrequest',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    };
    return mpesaRequest(options, {
      BusinessShortCode: businessShortCode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: 'CustomerPayBillOnline',
      Amount: amount,
      PartyA: phone,
      PartyB: businessShortCode,
      PhoneNumber: phone,
      CallBackURL: callbackUrl,
      AccountReference: accountRef,
      TransactionDesc: description
    });
  }
};

const server = http.createServer(async (req, res) => {
  if (serveStatic(req, res)) return;
  if (req.url.startsWith('/uploads/')) {
    const filePath = path.join(__dirname, 'public', req.url);
    if (fs.existsSync(filePath)) {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      return fs.createReadStream(filePath).pipe(res);
    }
  }

  const store = loadStore();
  const user = getSessionUser(req, store);
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;

  if (req.method === 'GET' && pathname === '/') {
    const featured = store.cars.slice(-6).reverse();
    const testimonials = [
      { name: 'Wanjiru K.', quote: 'Professional sourcing and a flawless Range Rover delivery.' },
      { name: 'Brian M.', quote: 'Transparent process, premium inventory, quick financing options.' },
      { name: 'Amina N.', quote: 'They handled insurance and registration end-to-end.' }
    ];
    return sendHtml(res, renderTemplate('index', { title: 'Home', user, featured, testimonials }));
  }

  if (req.method === 'GET' && pathname === '/inventory') {
    const filters = {
      make: parsedUrl.query.make || '',
      model: parsedUrl.query.model || '',
      minPrice: parsedUrl.query.minPrice || '',
      maxPrice: parsedUrl.query.maxPrice || '',
      year: parsedUrl.query.year || '',
      transmission: parsedUrl.query.transmission || '',
      fuel: parsedUrl.query.fuel || '',
      body: parsedUrl.query.body || '',
      color: parsedUrl.query.color || '',
      location: parsedUrl.query.location || '',
      condition: parsedUrl.query.condition || '',
      sort: parsedUrl.query.sort || 'newest'
    };

    let cars = store.cars.filter((car) => {
      if (filters.make && car.make !== filters.make) return false;
      if (filters.model && car.model !== filters.model) return false;
      if (filters.year && String(car.year) !== String(filters.year)) return false;
      if (filters.minPrice && car.price_ksh < Number(filters.minPrice)) return false;
      if (filters.maxPrice && car.price_ksh > Number(filters.maxPrice)) return false;
      if (filters.transmission && car.transmission !== filters.transmission) return false;
      if (filters.fuel && car.fuel !== filters.fuel) return false;
      if (filters.body && car.body !== filters.body) return false;
      if (filters.color && car.color !== filters.color) return false;
      if (filters.location && car.location !== filters.location) return false;
      if (filters.condition && car.condition !== filters.condition) return false;
      return true;
    });

    const sorters = {
      newest: (a, b) => new Date(b.created_at) - new Date(a.created_at),
      price_asc: (a, b) => a.price_ksh - b.price_ksh,
      price_desc: (a, b) => b.price_ksh - a.price_ksh,
      mileage: (a, b) => a.mileage_km - b.mileage_km
    };

    cars = cars.sort(sorters[filters.sort]);

    return sendHtml(res, renderTemplate('inventory', { title: 'Inventory', user, cars, filters }));
  }

  if (req.method === 'GET' && pathname.startsWith('/inventory/')) {
    const carId = pathname.split('/')[2];
    const car = store.cars.find((item) => item.id === carId);
    if (!car) {
      return sendHtml(res, renderTemplate('404', { title: 'Not found', user }), 404);
    }
    const photos = store.car_photos.filter((photo) => photo.car_id === car.id);
    return sendHtml(res, renderTemplate('car', { title: car.title, user, car, photos }));
  }

  if (req.method === 'POST' && pathname === '/inquiries') {
    const body = await parseBody(req);
    store.inquiries.push({
      id: generateId(),
      car_id: body.carId || null,
      name: body.name,
      email: body.email,
      phone: body.phone,
      message: body.message,
      type: body.type || 'general',
      created_at: now()
    });
    saveStore(store);
    return sendRedirect(res, '/thank-you');
  }

  if (req.method === 'GET' && pathname === '/services') {
    return sendHtml(res, renderTemplate('services', { title: 'Services', user }));
  }

  if (req.method === 'GET' && pathname === '/services/scouting') {
    return sendHtml(res, renderTemplate('scouting', { title: 'Vehicle Scouting', user }));
  }

  if (req.method === 'POST' && pathname === '/services/scouting') {
    const body = await parseBody(req);
    const id = generateId();
    store.scouting_requests.push({
      id,
      name: body.name,
      email: body.email,
      phone: body.phone,
      budget_ksh: Number(body.budget),
      preferences: body.preferences,
      status: 'Pending Payment',
      mpesa_receipt: null,
      created_at: now()
    });
    saveStore(store);
    return sendRedirect(res, `/services/scouting/${id}`);
  }

  if (req.method === 'GET' && pathname.startsWith('/services/scouting/')) {
    const id = pathname.split('/')[3];
    const request = store.scouting_requests.find((item) => item.id === id);
    if (!request) {
      return sendHtml(res, renderTemplate('404', { title: 'Not found', user }), 404);
    }
    return sendHtml(res, renderTemplate('scouting-payment', { title: 'Scouting Payment', user, request }));
  }

  if (req.method === 'POST' && pathname.startsWith('/services/scouting/') && pathname.endsWith('/pay')) {
    const id = pathname.split('/')[3];
    const requestItem = store.scouting_requests.find((item) => item.id === id);
    if (!requestItem) {
      return sendHtml(res, renderTemplate('404', { title: 'Not found', user }), 404);
    }
    const body = await parseBody(req);
    try {
      const stk = await mpesa.stkPush({
        phone: body.phone,
        amount: 2000,
        accountRef: `SCOUT-${requestItem.id.slice(0, 6)}`,
        description: 'Alasiri Motors Vehicle Scouting Fee',
        callbackUrl: process.env.MPESA_CALLBACK_URL || 'https://example.com/mpesa/callback'
      });
      store.payments.push({
        id: generateId(),
        scouting_id: requestItem.id,
        amount_ksh: 2000,
        status: 'Pending',
        checkout_request_id: stk.CheckoutRequestID,
        mpesa_receipt: null,
        created_at: now()
      });
      saveStore(store);
      return sendHtml(res, renderTemplate('payment-status', { title: 'Payment Status', user, request: requestItem, status: 'pending', checkoutId: stk.CheckoutRequestID }));
    } catch (error) {
      return sendHtml(res, renderTemplate('payment-status', { title: 'Payment Status', user, request: requestItem, status: 'failed', checkoutId: null, error: error.message }));
    }
  }

  if (req.method === 'POST' && pathname === '/mpesa/callback') {
    const body = await parseBody(req);
    const callback = body.Body?.stkCallback;
    if (!callback) {
      return sendJson(res, { ResultCode: 1, ResultDesc: 'Invalid callback' }, 400);
    }
    const receiptItem = callback.CallbackMetadata?.Item?.find((item) => item.Name === 'MpesaReceiptNumber');
    const receipt = receiptItem ? receiptItem.Value : null;
    const payment = store.payments.find((item) => item.checkout_request_id === callback.CheckoutRequestID);
    if (payment) {
      payment.status = 'Completed';
      payment.mpesa_receipt = receipt;
      const scouting = store.scouting_requests.find((item) => item.id === payment.scouting_id);
      if (scouting) {
        scouting.status = 'Paid';
        scouting.mpesa_receipt = receipt;
      }
      saveStore(store);
    }
    return sendJson(res, { ResultCode: 0, ResultDesc: 'Success' });
  }

  if (req.method === 'GET' && pathname === '/services/insurance') {
    return sendHtml(res, renderTemplate('insurance', { title: 'Insurance Consultation', user }));
  }

  if (req.method === 'POST' && pathname === '/services/insurance') {
    const body = await parseBody(req);
    store.insurance_leads.push({
      id: generateId(),
      name: body.name,
      email: body.email,
      phone: body.phone,
      car_details: body.carDetails,
      created_at: now()
    });
    saveStore(store);
    return sendRedirect(res, '/thank-you');
  }

  if (req.method === 'GET' && pathname === '/blog') {
    const posts = store.blog_posts.filter((post) => post.published === 1).sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    return sendHtml(res, renderTemplate('blog', { title: 'Resources', user, posts }));
  }

  if (req.method === 'GET' && pathname.startsWith('/blog/')) {
    const slug = pathname.split('/')[2];
    const post = store.blog_posts.find((item) => item.slug === slug);
    if (!post) {
      return sendHtml(res, renderTemplate('404', { title: 'Not found', user }), 404);
    }
    return sendHtml(res, renderTemplate('post', { title: post.title, user, post }));
  }

  if (req.method === 'GET' && pathname === '/about') {
    return sendHtml(res, renderTemplate('about', { title: 'About', user }));
  }

  if (req.method === 'GET' && pathname === '/contact') {
    return sendHtml(res, renderTemplate('contact', { title: 'Contact', user }));
  }

  if (req.method === 'POST' && pathname === '/contact') {
    const body = await parseBody(req);
    store.inquiries.push({
      id: generateId(),
      car_id: null,
      name: body.name,
      email: body.email,
      phone: body.phone,
      message: body.message,
      type: 'contact',
      created_at: now()
    });
    saveStore(store);
    return sendRedirect(res, '/thank-you');
  }

  if (req.method === 'GET' && pathname === '/sell') {
    return sendHtml(res, renderTemplate('sell', { title: 'Sell Your Car', user }));
  }

  if (req.method === 'POST' && pathname === '/sell') {
    const body = await parseBody(req);
    store.inquiries.push({
      id: generateId(),
      car_id: null,
      name: body.name,
      email: body.email,
      phone: body.phone,
      message: body.carDetails,
      type: 'sell',
      created_at: now()
    });
    saveStore(store);
    return sendRedirect(res, '/thank-you');
  }

  if (req.method === 'GET' && pathname === '/thank-you') {
    return sendHtml(res, renderTemplate('thank-you', { title: 'Thank You', user }));
  }

  if (req.method === 'GET' && pathname === '/login') {
    return sendHtml(res, renderTemplate('login', { title: 'Login', user, error: null }));
  }

  if (req.method === 'POST' && pathname === '/login') {
    const body = await parseBody(req);
    const found = store.users.find((item) => item.email === body.email);
    if (!found || !verifyPassword(body.password, found.password_hash)) {
      return sendHtml(res, renderTemplate('login', { title: 'Login', user: null, error: 'Invalid credentials.' }));
    }
    setSession(res, found.id);
    return sendRedirect(res, '/dashboard');
  }

  if (req.method === 'GET' && pathname === '/register') {
    return sendHtml(res, renderTemplate('register', { title: 'Register', user, error: null }));
  }

  if (req.method === 'POST' && pathname === '/register') {
    const body = await parseBody(req);
    if (store.users.find((item) => item.email === body.email)) {
      return sendHtml(res, renderTemplate('register', { title: 'Register', user: null, error: 'Email already registered.' }));
    }
    store.users.push({
      id: generateId(),
      name: body.name,
      email: body.email,
      phone: body.phone,
      password_hash: hashPassword(body.password),
      role: 'user',
      created_at: now()
    });
    saveStore(store);
    return sendRedirect(res, '/login');
  }

  if (req.method === 'GET' && pathname === '/logout') {
    clearSession(req, res);
    return sendRedirect(res, '/');
  }

  if (req.method === 'GET' && pathname === '/dashboard') {
    if (!user) return sendRedirect(res, '/login');
    const favorites = store.favorites
      .filter((item) => item.user_id === user.id)
      .map((fav) => store.cars.find((car) => car.id === fav.car_id))
      .filter(Boolean);
    const comparisons = store.comparisons
      .filter((item) => item.user_id === user.id)
      .map((item) => store.cars.find((car) => car.id === item.car_id))
      .filter(Boolean);
    const savedSearches = store.saved_searches.filter((item) => item.user_id === user.id);
    return sendHtml(res, renderTemplate('dashboard', { title: 'Dashboard', user, favorites, comparisons, savedSearches }));
  }

  if (req.method === 'POST' && pathname === '/favorites') {
    if (!user) return sendRedirect(res, '/login');
    const body = await parseBody(req);
    if (!store.favorites.find((item) => item.user_id === user.id && item.car_id === body.carId)) {
      store.favorites.push({ user_id: user.id, car_id: body.carId, created_at: now() });
      saveStore(store);
    }
    return sendRedirect(res, req.headers.referer || '/dashboard');
  }

  if (req.method === 'POST' && pathname === '/favorites/remove') {
    if (!user) return sendRedirect(res, '/login');
    const body = await parseBody(req);
    store.favorites = store.favorites.filter((item) => !(item.user_id === user.id && item.car_id === body.carId));
    saveStore(store);
    return sendRedirect(res, req.headers.referer || '/dashboard');
  }

  if (req.method === 'POST' && pathname === '/comparisons') {
    if (!user) return sendRedirect(res, '/login');
    const body = await parseBody(req);
    if (!store.comparisons.find((item) => item.user_id === user.id && item.car_id === body.carId)) {
      store.comparisons.push({ user_id: user.id, car_id: body.carId, created_at: now() });
      saveStore(store);
    }
    return sendRedirect(res, '/compare');
  }

  if (req.method === 'GET' && pathname === '/compare') {
    if (!user) return sendRedirect(res, '/login');
    const cars = store.comparisons
      .filter((item) => item.user_id === user.id)
      .map((item) => store.cars.find((car) => car.id === item.car_id))
      .filter(Boolean);
    return sendHtml(res, renderTemplate('compare', { title: 'Compare Cars', user, cars }));
  }

  if (req.method === 'POST' && pathname === '/compare/remove') {
    if (!user) return sendRedirect(res, '/login');
    const body = await parseBody(req);
    store.comparisons = store.comparisons.filter((item) => !(item.user_id === user.id && item.car_id === body.carId));
    saveStore(store);
    return sendRedirect(res, '/compare');
  }

  if (req.method === 'POST' && pathname === '/saved-searches') {
    if (!user) return sendRedirect(res, '/login');
    const body = await parseBody(req);
    store.saved_searches.push({
      id: generateId(),
      user_id: user.id,
      name: body.name,
      filters_json: JSON.stringify(body.filters || {}),
      created_at: now()
    });
    saveStore(store);
    return sendRedirect(res, '/dashboard');
  }

  if (req.method === 'GET' && pathname === '/admin') {
    if (!user || user.role !== 'admin') {
      return sendHtml(res, renderTemplate('403', { title: 'Access denied', user }), 403);
    }
    return sendHtml(
      res,
      renderTemplate('admin', {
        title: 'Admin Dashboard',
        user,
        cars: store.cars,
        inquiries: store.inquiries,
        scouting: store.scouting_requests,
        insurance: store.insurance_leads,
        posts: store.blog_posts
      })
    );
  }

  if (req.method === 'GET' && pathname === '/admin/cars/new') {
    if (!user || user.role !== 'admin') {
      return sendHtml(res, renderTemplate('403', { title: 'Access denied', user }), 403);
    }
    return sendHtml(res, renderTemplate('admin-car-form', { title: 'Add Car', user, car: null }));
  }

  if (req.method === 'POST' && pathname === '/admin/cars') {
    if (!user || user.role !== 'admin') {
      return sendHtml(res, renderTemplate('403', { title: 'Access denied', user }), 403);
    }
    const body = await parseBody(req);
    const id = generateId();
    const photos = (body.photoUrls || '').split(',').map((item) => item.trim()).filter(Boolean);
    store.cars.push({
      id,
      title: body.title,
      make: body.make,
      model: body.model,
      year: Number(body.year),
      price_ksh: Number(body.price),
      mileage_km: Number(body.mileage),
      transmission: body.transmission,
      fuel: body.fuel,
      body: body.body,
      color: body.color,
      location: body.location,
      condition: body.condition,
      status: body.status,
      description: body.description,
      video_url: body.videoUrl,
      created_at: now()
    });
    photos.forEach((url, index) => {
      store.car_photos.push({ id: generateId(), car_id: id, url, position: index });
    });
    saveStore(store);
    return sendRedirect(res, '/admin');
  }

  if (req.method === 'GET' && pathname.startsWith('/admin/cars/') && pathname.endsWith('/edit')) {
    if (!user || user.role !== 'admin') {
      return sendHtml(res, renderTemplate('403', { title: 'Access denied', user }), 403);
    }
    const carId = pathname.split('/')[3];
    const car = store.cars.find((item) => item.id === carId);
    if (!car) {
      return sendHtml(res, renderTemplate('404', { title: 'Not found', user }), 404);
    }
    return sendHtml(res, renderTemplate('admin-car-form', { title: 'Edit Car', user, car }));
  }

  if (req.method === 'POST' && pathname.startsWith('/admin/cars/') && !pathname.endsWith('/delete')) {
    if (!user || user.role !== 'admin') {
      return sendHtml(res, renderTemplate('403', { title: 'Access denied', user }), 403);
    }
    const carId = pathname.split('/')[3];
    const car = store.cars.find((item) => item.id === carId);
    if (!car) {
      return sendHtml(res, renderTemplate('404', { title: 'Not found', user }), 404);
    }
    const body = await parseBody(req);
    car.title = body.title;
    car.make = body.make;
    car.model = body.model;
    car.year = Number(body.year);
    car.price_ksh = Number(body.price);
    car.mileage_km = Number(body.mileage);
    car.transmission = body.transmission;
    car.fuel = body.fuel;
    car.body = body.body;
    car.color = body.color;
    car.location = body.location;
    car.condition = body.condition;
    car.status = body.status;
    car.description = body.description;
    car.video_url = body.videoUrl;
    if (body.photoUrls) {
      store.car_photos = store.car_photos.filter((photo) => photo.car_id !== car.id);
      body.photoUrls
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
        .forEach((url, index) => {
          store.car_photos.push({ id: generateId(), car_id: car.id, url, position: index });
        });
    }
    saveStore(store);
    return sendRedirect(res, '/admin');
  }

  if (req.method === 'POST' && pathname.startsWith('/admin/cars/') && pathname.endsWith('/delete')) {
    if (!user || user.role !== 'admin') {
      return sendHtml(res, renderTemplate('403', { title: 'Access denied', user }), 403);
    }
    const carId = pathname.split('/')[3];
    store.cars = store.cars.filter((item) => item.id !== carId);
    store.car_photos = store.car_photos.filter((item) => item.car_id !== carId);
    saveStore(store);
    return sendRedirect(res, '/admin');
  }

  if (req.method === 'GET' && pathname === '/admin/blog/new') {
    if (!user || user.role !== 'admin') {
      return sendHtml(res, renderTemplate('403', { title: 'Access denied', user }), 403);
    }
    return sendHtml(res, renderTemplate('admin-blog-form', { title: 'New Post', user, post: null }));
  }

  if (req.method === 'POST' && pathname === '/admin/blog') {
    if (!user || user.role !== 'admin') {
      return sendHtml(res, renderTemplate('403', { title: 'Access denied', user }), 403);
    }
    const body = await parseBody(req);
    store.blog_posts.push({
      id: generateId(),
      title: body.title,
      slug: body.slug,
      category: body.category,
      excerpt: body.excerpt,
      content: body.content,
      published: body.published ? 1 : 0,
      created_at: now()
    });
    saveStore(store);
    return sendRedirect(res, '/admin');
  }

  if (req.method === 'GET' && pathname.startsWith('/admin/blog/') && pathname.endsWith('/edit')) {
    if (!user || user.role !== 'admin') {
      return sendHtml(res, renderTemplate('403', { title: 'Access denied', user }), 403);
    }
    const postId = pathname.split('/')[3];
    const post = store.blog_posts.find((item) => item.id === postId);
    if (!post) {
      return sendHtml(res, renderTemplate('404', { title: 'Not found', user }), 404);
    }
    return sendHtml(res, renderTemplate('admin-blog-form', { title: 'Edit Post', user, post }));
  }

  if (req.method === 'POST' && pathname.startsWith('/admin/blog/') && !pathname.endsWith('/delete')) {
    if (!user || user.role !== 'admin') {
      return sendHtml(res, renderTemplate('403', { title: 'Access denied', user }), 403);
    }
    const postId = pathname.split('/')[3];
    const post = store.blog_posts.find((item) => item.id === postId);
    if (!post) {
      return sendHtml(res, renderTemplate('404', { title: 'Not found', user }), 404);
    }
    const body = await parseBody(req);
    post.title = body.title;
    post.slug = body.slug;
    post.category = body.category;
    post.excerpt = body.excerpt;
    post.content = body.content;
    post.published = body.published ? 1 : 0;
    saveStore(store);
    return sendRedirect(res, '/admin');
  }

  if (req.method === 'POST' && pathname.startsWith('/admin/blog/') && pathname.endsWith('/delete')) {
    if (!user || user.role !== 'admin') {
      return sendHtml(res, renderTemplate('403', { title: 'Access denied', user }), 403);
    }
    const postId = pathname.split('/')[3];
    store.blog_posts = store.blog_posts.filter((item) => item.id !== postId);
    saveStore(store);
    return sendRedirect(res, '/admin');
  }

  if (req.method === 'GET' && pathname === '/privacy') {
    return sendHtml(res, renderTemplate('privacy', { title: 'Privacy Policy', user }));
  }

  if (req.method === 'GET' && pathname === '/terms') {
    return sendHtml(res, renderTemplate('terms', { title: 'Terms', user }));
  }

  return sendHtml(res, renderTemplate('404', { title: 'Not found', user }), 404);
});

server.listen(PORT, () => {
  console.log(`Alasiri Motors platform running on http://localhost:${PORT}`);
});
