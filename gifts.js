const stores = {
 'Mercado Livre':['mercadolivre.com.br','mercadolivre.com','meli.la'],
 Amazon:['amazon.com.br','amazon.com','amzn.to','amzn.com','a.co'],
 Shopee:['shopee.com.br','shope.ee','shopee.link'],
 'TikTok Shop':['tiktok.com','tiktokshop.com']
};

export function parseGift({url,title}) {
 const invalid = () => { throw Object.assign(new Error('Cole o link HTTPS do produto de uma das quatro lojas.'),{status:400}); };
 if (typeof url !== 'string' || url.length > 2048 || /[\s\\]/.test(url.trim())) invalid();
 let link;
 try { link = new URL(url) } catch { invalid() }
 const store = Object.keys(stores).find(name => stores[name].some(host =>
   link.hostname === host || link.hostname.endsWith('.'+host)));
 if (!store || link.protocol !== 'https:' || link.port || link.username || link.password ||
     link.pathname === '/' && !link.search) invalid();
 link.hash='';
 return {store,url:link.href,title:typeof title==='string' && title.trim()?title.trim().slice(0,120):store};
}
