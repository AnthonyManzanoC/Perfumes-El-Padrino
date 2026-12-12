import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const date = '2026-12-12';
const api = process.env.PERFUMES_API_URL ?? 'https://perfumes-el-padrino-api.onrender.com';
const site = process.env.PERFUMES_SITE_URL ?? 'https://perfumes-el-padrino.vercel.app';
const [mode = '--plan', ...extraArgs] = process.argv.slice(2);
assert(!extraArgs.length && ['--validate', '--plan', '--apply', '--verify'].includes(mode));

const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const writeJson = (file, data) => fs.writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
const inventory = await readJson(`catalog/inventory-${date}.json`);
const arrivals = await readJson(`catalog/new-arrivals-${date}.json`);
const arrivalInfo = new Map(arrivals.map(product => [product.slug, product]));
const existing = [...inventory.listed, ...inventory.unavailable];
const rows = [...inventory.listed, ...inventory.arrivals];
assert.equal(rows.length, 112);
assert.equal(existing.length, 101);
assert.equal(arrivals.length, inventory.arrivals.length);
assert.equal(new Set([...existing, ...inventory.arrivals].map(row => row.slug)).size, existing.length + arrivals.length);
assert.equal(new Set(existing.map(row => row.id)).size, existing.length);

for (const row of rows) {
  assert(row.price > 0 && (row.compareAtPrice === null || row.compareAtPrice > row.price), row.slug);
  assert(row.sizeMl === undefined || (Number.isInteger(row.sizeMl) && row.sizeMl > 0), row.slug);
}

for (const { slug } of inventory.arrivals) {
  const product = arrivalInfo.get(slug);
  assert(product?.brand && product.name && product.description && product.notesCsv && product.category && product.gender, slug);
  const expectedImages = [1, 2, 3].map(number => `/catalog/${date}/${slug}/${number}.webp`);
  assert.deepEqual(product.images, expectedImages, slug);
  const hashes = await Promise.all(expectedImages.map(async url => {
    const image = await fs.readFile(`public${url}`);
    assert.equal(image.toString('ascii', 8, 12), 'WEBP', url);
    assert(image.length > 3000, url);
    return createHash('sha256').update(image).digest('hex');
  }));
  assert.equal(new Set(hashes).size, expectedImages.length, slug);
}

const summary = { pictured: rows.length, keptUnavailable: inventory.unavailable.length, newProducts: arrivals.length, newImages: arrivals.length * 3 };
if (mode === '--validate') {
  console.log(summary);
  process.exit(0);
}

async function request(route, options = {}) {
  const response = await fetch(`${api}${route}`, { signal: AbortSignal.timeout(45000), ...options });
  const body = await response.text();
  if (!response.ok) throw new Error(`${options.method ?? 'GET'} ${route}: HTTP ${response.status}`);
  return body ? JSON.parse(body) : undefined;
}

async function verifyAssets() {
  const urls = arrivals.flatMap(product => product.images);
  for (let offset = 0; offset < urls.length; offset += 8) {
    await Promise.all(urls.slice(offset, offset + 8).map(async url => {
      const response = await fetch(`${site}${url}`, { method: 'HEAD', signal: AbortSignal.timeout(20000) });
      assert(response.ok && response.headers.get('content-type')?.startsWith('image/'), `Imagen sin publicar: ${url} (${response.status})`);
    }));
  }
}

const email = process.env.PERFUMES_ADMIN_EMAIL;
const password = process.env.PERFUMES_ADMIN_PASSWORD;
assert(email && password, 'Configura PERFUMES_ADMIN_EMAIL y PERFUMES_ADMIN_PASSWORD en el entorno del proceso.');
const json = { 'content-type': 'application/json' };
if (mode === '--apply' || mode === '--verify') await verifyAssets();
const login = await request('/api/admin/login', { method: 'POST', headers: json, body: JSON.stringify({ email, password }) });
const auth = { ...json, authorization: `Bearer ${login.token}` };
const getProducts = () => request('/api/admin/products', { headers: auth });
const getStorefront = () => request('/api/storefront');
const fields = ['name', 'brand', 'description', 'gender', 'sizeMl', 'price', 'compareAtPrice', 'freeShipping', 'shippingFee', 'stock', 'imageUrl', 'notesCsv', 'categoryId', 'featured', 'bestseller', 'newUntil', 'isActive', 'sortOrder'];
const sameProduct = (left, right) => left.brand === right.brand && left.name === right.name && left.sizeMl === right.sizeMl;

function updatePayload(product, fieldsToChange) {
  return {
    ...Object.fromEntries(fields.map(field => [field, product[field] ?? null])),
    originalStock: product.stock,
    images: product.images.map(({ url, altText }) => ({ url, altText })),
    ...fieldsToChange,
  };
}

function verifyPrices(product, row) {
  assert.equal(product.price, row.price, `${product.slug}: precio`);
  assert.equal(product.compareAtPrice, row.compareAtPrice, `${product.slug}: oferta`);
  if (row.sizeMl !== undefined) assert.equal(product.sizeMl, row.sizeMl, `${product.slug}: presentación`);
}

try {
  const [before, storeBefore, categories] = await Promise.all([
    getProducts(), getStorefront(), request('/api/admin/categories', { headers: auth }),
  ]);
  const beforeById = new Map(before.map(product => [product.id, product]));
  const stockById = new Map(storeBefore.products.map(product => [product.id, product.stock]));
  const categoriesBySlug = new Map(categories.map(category => [category.slug, category.id]));
  const existingIds = new Set(existing.map(row => row.id));
  for (const row of existing) {
    const product = beforeById.get(row.id);
    assert(product?.isActive && product.slug === row.slug && stockById.has(row.id), `Ficha esperada: ${row.slug}`);
  }

  const plan = [];
  for (const row of inventory.listed) {
    const product = beforeById.get(row.id);
    // Apply the reviewed replenishment once. Keep the two test reservations for Khamrah.
    const restore = stockById.get(row.id) === 0 && Date.parse(row.restoreIfUnchangedSince) === Date.parse(product.updatedAt);
    const changes = {
      price: row.price,
      compareAtPrice: row.compareAtPrice,
      sizeMl: row.sizeMl ?? product.sizeMl,
      stock: restore ? product.stock + 1 : product.stock,
    };
    if (Object.entries(changes).some(([field, value]) => product[field] !== value)) {
      plan.push({ kind: 'update', slug: row.slug, id: row.id, payload: updatePayload(product, changes) });
    }
  }

  for (const row of inventory.unavailable) {
    const product = beforeById.get(row.id);
    assert.equal(product.stock, stockById.get(row.id), `Unidades reservadas para una ficha ausente: ${row.slug}`);
    if (product.stock > 0) plan.push({ kind: 'unavailable', slug: row.slug, id: row.id, payload: updatePayload(product, { stock: 0 }) });
  }

  const newUntil = new Date(Date.now() + 30 * 86400_000).toISOString();
  const sortStart = 1 + Math.max(...before.filter(product => existingIds.has(product.id)).map(product => product.sortOrder));
  for (const [index, row] of inventory.arrivals.entries()) {
    const product = arrivalInfo.get(row.slug);
    const categoryId = categoriesBySlug.get(product.category);
    assert(categoryId, `Categoría desconocida para ${row.slug}`);
    const { name, brand, gender, notesCsv, description } = product;
    const payload = {
      name, brand, gender, notesCsv, description, categoryId, sizeMl: row.sizeMl ?? null,
      price: row.price, compareAtPrice: row.compareAtPrice, stock: 1,
      freeShipping: true, shippingFee: null, imageUrl: product.images[0],
      images: product.images.map((url, i) => ({ url, altText: product.imageAltTexts?.[i] ?? `${brand} ${name}${row.sizeMl ? `, ${row.sizeMl} ml` : ''}, foto ${i + 1}` })),
      featured: false, bestseller: false, newUntil, isActive: true, sortOrder: sortStart + index,
    };
    const matches = before.filter(item => sameProduct(item, payload));
    if (matches.length) {
      assert.equal(matches.length, 1, row.slug);
      const [match] = matches;
      assert(!existingIds.has(match.id) && match.isActive, `La novedad coincide con una ficha anterior: ${row.slug}`);
      verifyPrices(match, row);
      assert.deepEqual(match.images.map(image => image.url), product.images, row.slug);
      existingIds.add(match.id);
    } else {
      plan.push({ kind: 'create', slug: row.slug, payload });
    }
  }
  assert(before.every(product => existingIds.has(product.id)), 'Se detectaron fichas fuera de la revisión.');

  console.log(JSON.stringify({ mode, ...summary, plan: plan.map(({ kind, slug, payload }) => ({ kind, slug, stock: payload.stock, price: payload.price })) }, null, 2));
  if (mode === '--apply' && plan.length) {
    const health = await request('/health');
    assert(health.catalogRevision >= '2026-10-18', 'La API debe preservar las URLs de fichas existentes.');
    const directory = path.join('work', 'catalog-backups', `inventory-${date}-${Date.now()}`);
    await fs.mkdir(directory, { recursive: true });
    await writeJson(path.join(directory, 'before-products.json'), before);
    await writeJson(path.join(directory, 'plan.json'), plan);
    for (const { id, slug, payload } of plan) {
      const saved = await request(`/api/admin/products${id ? `/${id}` : ''}`, { method: id ? 'PUT' : 'POST', headers: auth, body: JSON.stringify(payload) });
      if (id) assert(saved.slug === slug && saved.id === id, `URL modificada: ${slug}`);
      if (!id || payload.stock !== payload.originalStock) assert.equal(saved.stock, payload.stock, `${saved.slug}: stock`);
      console.log(`Ficha guardada: ${saved.slug}`);
    }
  }

  if (mode === '--apply' || mode === '--verify') {
    const store = await getStorefront();
    const byId = new Map(store.products.map(product => [product.id, product]));
    for (const row of existing) assert.equal(byId.get(row.id)?.slug, row.slug, row.slug);
    for (const row of inventory.listed) verifyPrices(byId.get(row.id), row);
    for (const row of inventory.unavailable) assert.equal(byId.get(row.id).stock, 0, row.slug);
    if (mode === '--apply') {
      for (const row of inventory.listed.filter(item => item.restoreIfUnchangedSince)) {
        assert(byId.get(row.id).stock > 0, `Sin unidades para compra tras la reposición: ${row.slug}`);
      }
    }
    for (const row of inventory.arrivals) {
      const product = arrivalInfo.get(row.slug);
      const matches = store.products.filter(item => sameProduct(item, { ...product, sizeMl: row.sizeMl ?? null }));
      assert.equal(matches.length, 1, row.slug);
      verifyPrices(matches[0], row);
      assert.deepEqual(matches[0].images.map(image => image.url), product.images, row.slug);
    }
    assert.equal(store.products.length, existing.length + arrivals.length);
    console.log(JSON.stringify({ ...summary, verified: true, total: store.products.length, picturedWithNoFreeStock: inventory.listed.filter(row => byId.get(row.id).stock === 0).map(row => row.slug) }, null, 2));
  }
} finally {
  await request('/api/admin/logout', { method: 'POST', headers: auth }).catch(() => {});
}
