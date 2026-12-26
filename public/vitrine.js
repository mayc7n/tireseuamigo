(() => {
  const stores = [
    ['Mercado Livre', ['mercadolivre.com.br', 'mercadolivre.com', 'meli.la'], q => 'https://lista.mercadolivre.com.br/' + encodeURIComponent(q.replace(/\s+/g, '-'))],
    ['Amazon', ['amazon.com.br', 'amazon.com', 'amzn.to', 'amzn.com', 'a.co'], q => 'https://www.amazon.com.br/s?k=' + encodeURIComponent(q)],
    ['Shopee', ['shopee.com.br', 'shope.ee', 'shopee.link'], q => 'https://shopee.com.br/search?keyword=' + encodeURIComponent(q)],
    ['TikTok Shop', ['tiktok.com', 'tiktokshop.com'], q => 'https://www.tiktok.com/search?q=' + encodeURIComponent(q)]
  ];
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({
    '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
  })[c]);
  const arrow = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 18 18 6M7 6h11v11"/></svg>';
  const external = 'target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"';
  const currency = new Intl.NumberFormat('pt-BR', {style:'currency', currency:'BRL'});

  function product(text) {
    const match = text.match(/https?:\/\/[^\s<>"']+/i);
    if (!match) return;
    let url;
    try { url = new URL(match[0].replace(/[.,!;)}\]]+$/, '')); }
    catch { return; }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return;
    if (url.href.length > 2048 || match[0].includes('\\') || (url.pathname === '/' && !url.search)) return;
    url.hash = '';
    const store = stores.find(([, hosts]) => hosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host)));
    if (!store) return;
    let slug = url.pathname.split('/').find(segment => segment.split('-').length >= 3) || '';
    try { slug = decodeURIComponent(slug); } catch { slug = ''; }
    const label = slug.replace(/^MLB-?\d+-?/i, '').replace(/-i\.\d+\.\d+.*$/, '').replace(/[-_]+/g, ' ').trim();
    const shared = text.slice(0, match.index).trim().replace(/[.:\s-]+$/, '');
    const title = (label || shared || '').slice(0, 100);
    return {url:url.href, store:store[0], title};
  }

  function card(gift, control = '') {
    const safe = product(String(gift.url));
    if (!safe) return '';
    const name = escape(gift.title || safe.store);
    const price = Number.isFinite(gift.price) && gift.price > 0
      ? ' · ' + currency.format(gift.price) + (gift.maxPrice > gift.price
        ? ' a ' + currency.format(gift.maxPrice) : '') : '';
    return `<article class="gift-card">
      <a class="gift-open" href="${escape(safe.url)}" ${external} aria-label="Abrir ${name} em ${escape(safe.store)} em nova aba">
        <span class="gift-label">${escape(safe.store)}${price}</span><strong>${name}</strong>${arrow}
      </a>${control}
    </article>`;
  }
  function cards(gifts = []) {
    return gifts.length ? `<div class="gift-list">${gifts.map(gift => card(gift)).join('')}</div>` : '';
  }

  function mount(root, {id, gifts = [], budget, api, message}) {
    const path = 'groups/' + id;
    const get = selector => root.querySelector(selector);
    root.classList.add('vitrine');
    root.innerHTML = `
      <div class="gift-head"><h3>Presentes com link</h3><small aria-live="polite"></small></div>
      <p class="notice">Valor combinado · ${escape(budget || 'A combinar')}</p>
      <div class="gift-list"></div>
      <div class="gift-tabs" role="group" aria-label="Como adicionar um presente">
        <button type="button" data-mode="link" aria-pressed="true">Colar link</button>
        <button type="button" data-mode="search" aria-pressed="false">Buscar ideias</button>
      </div>
      <form class="gift-form form" data-pane="link">
        <label>Link ou texto compartilhado
          <input name="product" autocomplete="off" autocapitalize="off" spellcheck="false" required maxlength="6000" placeholder="Cole aqui o link do presente">
        </label>
        <p class="notice" role="status" data-store></p>
        <div data-details hidden>
          <label>Nome e detalhes (opcional)
            <input name="title" maxlength="100" placeholder="Ex. Camiseta azul, tamanho M">
          </label>
        </div>
        <button class="btn secondary" data-save>Adicionar à lista</button>
      </form>
      <section data-pane="search" hidden>
        <form class="gift-search">
          <input type="search" aria-label="O que você gostaria de ganhar?" required minlength="2" maxlength="100" placeholder="Ex. Fone sem fio">
          <button class="btn">Buscar</button>
          <label class="gift-filter">Loja
            <select name="store">
              <option value="">Todas as lojas</option>
              ${stores.map(([name]) => `<option>${name}</option>`).join('')}
            </select>
          </label>
        </form>
        <div class="gift-chips">${['Café especial','Livro de receitas','Jogo de cartas'].map(q=>`<button type="button">${q}</button>`).join('')}</div>
        <p class="notice" role="status" data-search-status></p>
        <div class="gift-results"></div>
        <section class="gift-external" hidden aria-label="Buscar fora do app">
          <p class="notice">Abra a loja em outra aba e copie o link do presente. O TikTok abre a busca geral.</p>
          <div class="gift-stores"></div>
        </section>
      </section>
      <p class="error" role="alert"></p>`;
    const linkForm = get('[data-pane="link"]');
    const search = get('.gift-search');
    const query = get('input[type=search]');
    const store = get('[name=store]');
    const input = get('[name=product]');
    const title = get('[name=title]');
    const save = get('[data-save]');
    const error = get('.error');
    const list = get('.gift-list');
    const results = get('.gift-results');
    const status = get('[data-search-status]');
    let busy = false, request = 0, found = [], suggestion = '';

    function render() {
      get('.gift-head small').textContent = gifts.length + ' / 12';
      list.innerHTML = gifts.map(gift => card(gift, `<button class="gift-remove" type="button" data-remove="${escape(gift.id)}" aria-label="Remover ${escape(gift.title || gift.store)}">Remover</button>`)).join('');
      save.textContent = gifts.length >= 12 ? 'Limite de 12 presentes atingido' : 'Adicionar à lista';
      controls();
    }
    function controls() {
      root.querySelectorAll('[data-save], [data-add], [data-remove]').forEach(button => {
        button.disabled = busy || (!button.hasAttribute('data-remove') && gifts.length >= 12);
      });
      input.readOnly = title.readOnly = busy;
    }
    function recognize() {
      if (!input.value.trim()) title.value = '';
      const item = product(input.value);
      if (!title.value || title.value === suggestion) title.value = item?.title || '';
      suggestion = item?.title || '';
      get('[data-details]').hidden = !item;
      get('[data-store]').textContent = item ? item.store + ' · Confira os detalhes antes de adicionar.' : 'Mercado Livre, Amazon, Shopee ou TikTok Shop.';
      error.textContent = '';
    }
    async function update(data) {
      if (busy) return;
      busy = true;
      controls();
      error.textContent = '';
      try {
        const response = await api(path + '/gifts', data);
        if (!root.isConnected) return;
        gifts = response.gifts;
        render();
        if (data.remove) {
          message('Presente removido.');
          get('[data-mode="link"]').focus();
        } else {
          if (data.url === product(input.value)?.url) { linkForm.reset(); recognize(); }
          message('Presente adicionado à sua lista.');
          list.querySelector('a')?.focus();
        }
      } catch (err) { error.textContent = err.message; }
      finally { busy = false; controls(); }
    }
    input.onpaste = event => {
      const text = event.clipboardData?.getData('text/plain');
      if (busy || !text || !/[\r\n]/.test(text)) return;
      event.preventDefault();
      input.setRangeText(text.replace(/[\r\n]+/g, ' '), input.selectionStart, input.selectionEnd, 'end');
      recognize();
    };
    input.oninput = recognize;
    linkForm.onsubmit = event => {
      event.preventDefault();
      const item = product(input.value);
      if (!item) {
        error.textContent = 'Cole um link completo que comece com https:// de uma das quatro lojas.';
        input.focus();
        return;
      }
      update({url:item.url, title:title.value.trim()});
    };
    function refreshStores() {
      request++;
      status.textContent = '';
      results.replaceChildren();
      const q = query.value.trim();
      const selected = stores.filter(([name]) => !store.value || name === store.value);
      get('.gift-external').hidden = q.length < 2;
      get('.gift-stores').innerHTML = q.length >= 2 ? selected.map(([name,,url]) =>
        `<a href="${escape(url(q))}" ${external}>${name}${arrow}</a>`).join('') : '';
    }
    query.oninput = refreshStores;
    store.onchange = () => {
      refreshStores();
      if (query.value.trim().length >= 2) search.requestSubmit();
    };
    search.onsubmit = async event => {
      event.preventDefault();
      refreshStores();
      const q = query.value.trim();
      if (q.length < 2) {
        status.textContent = 'Digite pelo menos 2 caracteres para buscar.';
        query.focus();
        return;
      }
      const current = request;
      status.textContent = 'Procurando presentes…';
      try {
        const params = new URLSearchParams({q, store:store.value});
        const response = await api(path + '/catalog?' + params);
        if (current !== request) return;
        found = response.items || [];
        if (found.length) {
          status.textContent = response.unavailable
            ? 'Resultados no app. Uma loja está indisponível no momento.'
            : 'Resultados no app. Confira o preço atualizado na loja.';
        } else if (response.unavailable) {
          status.textContent = 'Catálogo indisponível agora. Continue a busca na loja.';
        } else {
          status.textContent = response.available
            ? 'Nenhum resultado no app. Tente outro termo ou abra a loja.'
            : 'Busca disponível no site da loja.';
        }
        results.innerHTML = found.map((item,i)=>card(item,`<button type="button" class="gift-add" data-add="${i}" aria-label="Adicionar ${escape(item.title)}">Adicionar</button>`)).join('');
        controls();
      } catch {
        if (current === request) status.textContent = 'A busca no app está indisponível. Tente abrir uma das lojas abaixo.';
      }
    };
    root.onclick = event => {
      const button = event.target.closest('button');
      if (!button || button.disabled) return;
      if (button.dataset.mode) {
        root.querySelectorAll('[data-mode]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
        root.querySelectorAll('[data-pane]').forEach(pane=>{
          pane.hidden = pane.dataset.pane !== button.dataset.mode;
          pane.style.display = pane.hidden ? 'none' : '';
        });
        error.textContent = '';
        (linkForm.hidden ? query : input).focus();
      } else if (button.dataset.remove) {
        if (confirm('Remover este presente da sua lista?')) update({remove:Number(button.dataset.remove)});
      } else if (button.hasAttribute('data-add')) {
        const {url,title} = found[Number(button.dataset.add)];
        update({url,title});
      } else if (button.closest('.gift-chips')) {
        query.value = button.textContent;
        search.requestSubmit();
      }
    };
    recognize();
    render();
  }
  window.Vitrine = {mount, cards};
})();
