import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getCatalog } from './catalog.js';

test('catálogo respeita a loja, valida links e distingue falha de ausência de acesso', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.startsWith('https://api.mercadolibre.com/')) return Response.json({
      results: [{ id: 'MLB123', name: 'Café' }, { id: 'inválido', name: 'Outro' }]
    });
    return Response.json({ data: { productOfferV2: { nodes: [
      { productName: 'Livro', productLink: 'https://shopee.com.br/product/1/2', priceMin: '35', priceMax: '50' },
      { productName: 'Loja errada', productLink: 'https://amazon.com.br/dp/123' }
    ] } } });
  });
  const credentials = { MELI_ACCESS_TOKEN: 'teste', SHOPEE_APP_ID: 'teste', SHOPEE_APP_SECRET: 'teste' };
  const previous = Object.fromEntries(Object.keys(credentials).map(key => [key, process.env[key]]));
  Object.assign(process.env, credentials);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  assert.deepEqual(await getCatalog('livro', 'Amazon'), { items: [], available: false, unavailable: false });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await getCatalog('livro', 'Shopee'), {
    items: [{ title: 'Livro', url: 'https://shopee.com.br/product/1/2', store: 'Shopee', price: 35, maxPrice: 50 }],
    available: true,
    unavailable: false
  });
  assert.equal(fetch.mock.callCount(), 1);
  fetch.mock.mockImplementationOnce(async () => { throw new Error('Falha de conexão'); });
  const partial = await getCatalog('café');
  assert.equal(partial.unavailable, true);
  assert.equal(partial.items[0].store, 'Shopee');
  const mercadoLivre = await getCatalog('café', 'Mercado Livre');
  assert.equal(mercadoLivre.items[0].url, 'https://www.mercadolivre.com.br/p/MLB123');
  assert.equal(mercadoLivre.items[0].price, undefined);
});
