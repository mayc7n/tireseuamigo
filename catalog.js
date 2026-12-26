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
  if (!token) return [];
  const params = new URLSearchParams({ site_id: 'MLB', status: 'active', q, limit: '5' });
  const data = await request('https://api.mercadolibre.com/products/search?' + params, {
    headers: { Authorization: 'Bearer ' + token }
  });
  return data.results.slice(0, 5).filter(item => /^MLB\d+$/.test(item.id)).map(item => ({
    title: item.name, url: 'https://www.mercadolivre.com.br/p/' + item.id
  }));
}

async function shopee(q) {
  const { SHOPEE_APP_ID: id, SHOPEE_APP_SECRET: secret } = process.env;
  if (!id || !secret) return [];
  const body = JSON.stringify({
    query: '{ productOfferV2(keyword: ' + JSON.stringify(q) +
      ', limit: 5) { nodes { productName productLink } } }'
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
    title: item.productName, url: item.productLink
  }));
}

export async function getCatalog(q) {
  if (typeof q !== 'string' || !q.trim() || q.length > 100) return [];
  const providers = await Promise.allSettled([mercadoLivre(q.trim()), shopee(q.trim())]);
  const items = new Map();
  for (const response of providers) {
    if (response.status !== 'fulfilled') continue;
    for (const item of response.value) {
      if (typeof item.title !== 'string' || !item.title.trim()) continue;
      try {
        const { title, url } = parseGift(item);
        items.set(url, { title, url });
      } catch { /* Ignora links inválidos enviados pelo catálogo. */ }
    }
  }
  return [...items.values()];
}
