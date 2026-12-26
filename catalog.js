import { createHash } from 'node:crypto';
import { parseGift } from './gifts.js';

async function request(url, options) {
  const response = await fetch(url, {
    ...options, redirect: 'error', signal: AbortSignal.timeout(3000)
  });
  if (!response.ok) throw new Error('Catálogo indisponível');
  return response.json();
}

async function mercadoLivre(q) {
  const token = process.env.MELI_ACCESS_TOKEN;
  const params = new URLSearchParams({ site_id: 'MLB', status: 'active', q, limit: '5' });
  const data = await request('https://api.mercadolibre.com/products/search?' + params, {
    headers: { Authorization: 'Bearer ' + token }
  });
  return data.results.slice(0, 5).filter(item => /^MLB\d+$/.test(item.id)).map(item => ({
    title: item.name, url: 'https://www.mercadolivre.com.br/p/' + item.id,
    price: item.currency_id === 'BRL' ? item.price : undefined
  }));
}

async function shopee(q) {
  const { SHOPEE_APP_ID: id, SHOPEE_APP_SECRET: secret } = process.env;
  const body = JSON.stringify({
    query: '{ productOfferV2(keyword: ' + JSON.stringify(q) +
      ', limit: 5) { nodes { productName productLink priceMin priceMax } } }'
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHash('sha256').update(id + timestamp + body + secret).digest('hex');
  const result = await request('https://open-api.affiliate.shopee.com.br/graphql', {
    method: 'POST', body,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `SHA256 Credential=${id}, Timestamp=${timestamp}, Signature=${signature}`
    }
  });
  return result.data.productOfferV2.nodes.slice(0, 5).map(item => ({
    title: item.productName, url: item.productLink,
    price: Number(item.priceMin), maxPrice: Number(item.priceMax)
  }));
}

export const catalogStores = ['Mercado Livre', 'Amazon', 'Shopee', 'TikTok Shop'];

export async function getCatalog(q, store) {
  const configured = [
    ['Mercado Livre', process.env.MELI_ACCESS_TOKEN, mercadoLivre],
    ['Shopee', process.env.SHOPEE_APP_ID && process.env.SHOPEE_APP_SECRET, shopee]
  ];
  const active = configured.filter(([name, ready]) => ready && (!store || store === name));
  const providers = await Promise.allSettled(active.map(([, , search]) => search(q)));
  const items = new Map();
  for (const [index, response] of providers.entries()) {
    if (response.status !== 'fulfilled') continue;
    for (const item of response.value) {
      if (typeof item.title !== 'string' || !item.title.trim()) continue;
      try {
        const gift = parseGift(item);
        if (gift.store !== active[index][0]) continue;
        const price = Number.isFinite(item.price) && item.price > 0 ? item.price : undefined;
        const maxPrice = price && Number.isFinite(item.maxPrice) && item.maxPrice > price
          ? item.maxPrice : undefined;
        items.set(gift.url, { ...gift, price, maxPrice });
      } catch { /* Ignora links inválidos enviados pelo catálogo. */ }
    }
  }
  return {
    items: [...items.values()],
    available: active.length > 0,
    unavailable: providers.some(response => response.status === 'rejected')
  };
}
