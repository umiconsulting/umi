'use strict';
const $ = (selector, root = document) => root.querySelector(selector);
const escapeHTML = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
let menu = null,
  context = null,
  storageKey = null,
  cart = [],
  pending = null,
  receipt = null,
  receiptKey = null,
  receiptDetails = null,
  receiptError = '',
  receiptLoading = false,
  receiptCheckedAt = null;
let category = 'all',
  search = '',
  selectedProduct = null,
  selectedQty = 1,
  selectedCartIndex = null,
  sending = false,
  loading = true;
let toastTimer;
const money = (minorUnits, currency = menu?.currency ?? 'MXN') =>
  `${new Intl.NumberFormat('es-MX', { style: 'currency', currency, currencyDisplay: 'narrowSymbol' }).format(minorUnits / 100)} ${currency}`;
const items = () => menu?.items ?? [];
const quantity = () => cart.reduce((sum, line) => sum + line.quantity, 0);
const canOrder = () =>
  !loading &&
  Boolean(menu) &&
  (context?.kind === 'table' ||
    (context?.kind === 'pickup' && (menu?.pickup?.availableNow || Boolean(pending))));
const failedPhotoUrls = new Set();
const photo = (item) => {
  try {
    return item.imageUrl &&
      !failedPhotoUrls.has(item.imageUrl) &&
      new URL(item.imageUrl).protocol === 'https:'
      ? item.imageUrl
      : null;
  } catch {
    return null;
  }
};
function placeholderKind(item) {
  const category = normalized(item?.category?.name ?? '');
  const name = normalized(item?.name ?? '');
  const classify = (text) => {
    if (
      /\b(postres?|pasteles?|cake|brownie|galletas?|cookies?|cheesecake|flan|tartas?|dulces?|panaderia|pan dulce|croissant|concha|coricos?|coyota|chocolatin|berlinesa|danesa|donas?|medialuna|oreja|peinado|rol|roll|trenza)\b/.test(
        text,
      )
    )
      return 'dessert';
    if (
      /\b(bebidas?|cafes?|coffee|espresso|americano|capuccino|cappuccino|latte|flatwhite|moca|mocha|matcha|chai|te|tisana|limonada|kombucha|kombu|cold brew|carajillo|aeropress|v60|origami|prensa|chocorico|jamai k|topochico|margarita|jugos?|smoothies?)\b/.test(
        text,
      )
    )
      return 'drink';
    if (
      /\b(comidas?|alimentos?|desayunos?|sandwich|sandwiches|panini|pizza|pepperoni|ensaladas?|hamburguesas?|burgir|bagel|huevos?|chilaquiles|omelette|tocino|sopas?|pasta|hogaza|brioche)\b/.test(
        text,
      )
    )
      return 'food';
    return null;
  };
  return classify(category) ?? classify(name) ?? 'neutral';
}
const photoPlaceholder = (kind = 'neutral') => {
  const icons = { food: 'pastry', drink: 'coffee', dessert: 'cake', neutral: 'bag' };
  const type = Object.hasOwn(icons, kind) ? kind : 'neutral';
  return `<span class="menu-photo-placeholder placeholder-${type}" aria-hidden="true">${icon(icons[type])}</span>`;
};
const productPhoto = (item, large = false, eager = false) =>
  photo(item)
    ? `<img data-fallback-kind="${placeholderKind(item)}" src="${escapeHTML(photo(item))}" alt="${large ? escapeHTML(item.name) : ''}" width="800" height="600" loading="${large || eager ? 'eager' : 'lazy'}" decoding="async" referrerpolicy="no-referrer">`
    : photoPlaceholder(placeholderKind(item));
document.addEventListener(
  'error',
  (event) => {
    const image = event.target;
    if (
      !(image instanceof HTMLImageElement) ||
      !image.closest('.menu-product,.cart-line,.modal-photo,.photo-viewer')
    )
      return;
    failedPhotoUrls.add(image.src);
    image.closest('.product-card')?.querySelector('[data-photo-product]')?.remove();
    const placeholder = document.createElement('span');
    placeholder.innerHTML = photoPlaceholder(image.dataset.fallbackKind);
    const button = image.closest('.photo-enlarge');
    (button ?? image).replaceWith(placeholder.firstElementChild);
  },
  true,
);
function notify(message, action) {
  const toast = $('#toast');
  const activeDialog = [...document.querySelectorAll('dialog[open]')].at(-1);
  (activeDialog ?? document.body).append(toast);
  toast.replaceChildren(document.createTextNode(message));
  toast.inert = false;
  toast.classList.add('show');
  toast.style.pointerEvents = action ? 'auto' : 'none';
  const hide = () => {
    toast.classList.remove('show');
    toast.inert = true;
    toast.style.pointerEvents = 'none';
  };
  const schedule = () => {
    clearTimeout(toastTimer);
    if (!toast.contains(document.activeElement))
      toastTimer = setTimeout(hide, action ? 10000 : 5000);
  };
  toast.onpointerenter = () => clearTimeout(toastTimer);
  toast.onpointerleave = schedule;
  toast.onfocusin = () => clearTimeout(toastTimer);
  toast.onfocusout = schedule;
  if (action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = action.label;
    button.onclick = () => {
      clearTimeout(toastTimer);
      hide();
      action.run();
    };
    toast.append(button);
  }
  schedule();
}
function setDialogContent(target, markup) {
  const dialog = typeof target === 'string' ? $(target) : target;
  const active = document.activeElement;
  const hadFocus = dialog.open && dialog.contains(active);
  const focusId = hadFocus ? active.id : '';
  const toast = $('#toast');
  const containsToast = toast && dialog.contains(toast);
  if (containsToast) document.body.append(toast);
  dialog.innerHTML = markup;
  if (containsToast && dialog.open && toast.classList.contains('show')) dialog.append(toast);
  if (hadFocus) {
    const replacement = focusId ? document.getElementById(focusId) : null;
    const target =
      replacement && dialog.contains(replacement) && !replacement.disabled
        ? replacement
        : dialog.querySelector('h2');
    if (target) {
      if (target.tagName === 'H2') target.tabIndex = -1;
      target.focus({ preventScroll: true });
    }
  }
}
function showDialog(id) {
  if (!$(id).open) $(id).showModal();
}
function closeDialogs() {
  document.querySelectorAll('dialog[open]').forEach((dialog) => dialog.close());
}
document.addEventListener('click', (event) => {
  const close = event.target.closest('[data-close]');
  if (close) close.closest('dialog')?.close();
  if (event.target instanceof HTMLDialogElement) {
    const r = event.target.getBoundingClientRect();
    if (
      event.clientX < r.left ||
      event.clientX > r.right ||
      event.clientY < r.top ||
      event.clientY > r.bottom
    )
      event.target.close();
  }
});
function saveState(required = false) {
  try {
    if (!storageKey) throw new Error();
    localStorage.setItem(storageKey, JSON.stringify({ cart, pending, receipt, receiptKey }));
    return true;
  } catch {
    if (required)
      throw new Error(
        'Permite guardar datos en este navegador antes de enviar. Esto permite recuperar un envío sin duplicarlo.',
      );
    notify('El navegador no pudo guardar el borrador. Conserva esta pestaña abierta.');
    return false;
  }
}
function readState() {
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw === null) return true;
    const saved = JSON.parse(raw);
    const nextCart = saved?.cart?.length ? UmiMenuAPI.parseCart(saved.cart) : [];
    const nextPending = saved?.pending
      ? {
          body: UmiMenuAPI.parsePending(saved.pending.body),
          uncertain: saved.pending.uncertain === true,
        }
      : null;
    const nextReceipt = UmiMenuAPI.parseReceipt(saved?.receipt);
    if (receipt?.orderId !== nextReceipt?.orderId) {
      receiptDetails = null;
      receiptCheckedAt = null;
      receiptError = '';
    }
    cart = nextPending ? structuredClone(nextPending.body.lines) : nextCart;
    pending = nextPending;
    receipt = nextReceipt;
    receiptKey = /^[a-f0-9-]{36}$/i.test(saved?.receiptKey ?? '') ? saved.receiptKey : null;
    return true;
  } catch {
    // A failed read must not erase an in-memory draft or an uncertain submission.
    return false;
  }
}
function renderContext() {
  const label =
    context?.kind === 'table' && menu
      ? menu.tableLabel
      : context?.kind === 'pickup'
        ? 'Para recoger'
        : 'Consulta del menú';
  const description =
    context?.kind === 'table'
      ? 'El restaurante confirma tu pedido al enviarlo.'
      : context?.kind === 'pickup'
        ? 'Pago al recoger. El personal debe aceptar tu solicitud antes de prepararla.'
        : 'Para pedir desde la mesa, escanea su QR. Puedes consultar el menú sin hacer un pedido.';
  $('#fulfillment').innerHTML =
    `<div class="row"><span class="context-icon">${icon('table')}</span><div><div class="context-title">${escapeHTML(label)}</div></div></div><p class="small muted">${escapeHTML(description)}</p>`;
  $('#mobile-context').textContent = label;
  $('#pickup-start')?.remove();
  if (context?.kind === 'browse' && menu?.locationId && menu?.pickup?.enabled) {
    const button = document.createElement('button');
    button.id = 'pickup-start';
    button.className = 'secondary';
    button.textContent = menu.pickup.availableNow
      ? 'Ordena y recoge'
      : 'Recogida no disponible ahora';
    button.disabled = !menu.pickup.availableNow;
    button.onclick = () => {
      const url = new URL(location.href);
      url.searchParams.set('locationId', menu.locationId);
      url.searchParams.set('pickup', '1');
      location.assign(url.pathname + url.search);
    };
    $('.welcome').after(button);
  }
  $('.brand-name').textContent = menu?.merchantName ?? 'umi';
  const brand = $('.brand');
  brand.querySelector('.restaurant-logo')?.remove();
  if (menu?.profile?.logoUrl) {
    const image = document.createElement('img');
    image.className = 'restaurant-logo';
    image.src = menu.profile.logoUrl;
    image.alt = '';
    image.width = 48;
    image.height = 48;
    image.referrerPolicy = 'no-referrer';
    image.onerror = () => image.remove();
    brand.prepend(image);
  }
  document.title = menu ? `${menu.merchantName} · Menú con Umi` : 'Menú con Umi';
  $('#navigation-table').textContent = label;
  $('#navigation-table').hidden = false;
  $('#menu-currency').textContent =
    `Precios en ${menu?.currency ?? 'la moneda del restaurante'}. Si tienes una alergia, consulta al personal.`;
}
const menuTypeGroups = [
  { id: 'type-drink', name: 'Bebidas', kind: 'drink' },
  { id: 'type-food', name: 'Comida', kind: 'food' },
  { id: 'type-dessert', name: 'Postres y panadería', kind: 'dessert' },
  { id: 'type-other', name: 'Otros', kind: 'neutral' },
];
function productCategory(item, hasPublishedCategories) {
  if (hasPublishedCategories)
    return item.category ?? { id: 'uncategorized', name: 'Sin categoría' };
  return menuTypeGroups.find((group) => group.kind === placeholderKind(item));
}
function categories() {
  const published = items().some((item) => item.category?.id);
  const groups = new Map();
  for (const item of items()) {
    const group = productCategory(item, published);
    const existing = groups.get(group.id);
    groups.set(group.id, {
      id: group.id,
      name: group.name,
      displayOrder: group.displayOrder ?? 0,
      count: (existing?.count ?? 0) + 1,
    });
  }
  const ordered = published
    ? [...groups.values()].sort((a, b) =>
        a.id === 'uncategorized'
          ? 1
          : b.id === 'uncategorized'
            ? -1
            : a.displayOrder - b.displayOrder || a.name.localeCompare(b.name, 'es'),
      )
    : menuTypeGroups.filter((group) => groups.has(group.id)).map((group) => groups.get(group.id));
  return [{ id: 'all', name: 'Todo el menú', count: items().length }, ...ordered];
}
function renderCategories() {
  const groups = categories();
  if (!groups.some((group) => group.id === category)) category = 'all';
  $('.categories').innerHTML = groups
    .map(
      (group) =>
        `<button class="category" id="filter-${group.id}" role="tab" aria-selected="${group.id === category}" aria-controls="products" tabindex="${group.id === category ? '0' : '-1'}" type="button" data-category="${group.id}"><span>${escapeHTML(group.name)}</span><span class="category-count">${group.count}</span></button>`,
    )
    .join('');
  const activate = (id) => {
    category = id;
    renderCategories();
    renderProducts();
    const active = $(`[data-category="${category}"]`);
    active.focus({ preventScroll: true });
    active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  $('.categories')
    .querySelectorAll('button')
    .forEach((button, index) => {
      button.onclick = () => activate(button.dataset.category);
      button.onkeydown = (event) => {
        const next =
          event.key === 'ArrowRight'
            ? (index + 1) % groups.length
            : event.key === 'ArrowLeft'
              ? (index + groups.length - 1) % groups.length
              : event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? groups.length - 1
                  : null;
        if (next === null) return;
        event.preventDefault();
        activate(groups[next].id);
      };
    });
  $('#products').setAttribute('role', 'tabpanel');
  $('#products').setAttribute('aria-labelledby', `filter-${category}`);
}
function normalized(value) {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}
function availabilityLabel(item) {
  if (item.hasVariants && item.availability === 'enabled')
    return item.variants?.some((variant) => variant.availability === 'enabled')
      ? 'Elige una presentación'
      : 'Presentaciones no disponibles';
  return (
    {
      enabled: '',
      disabled: 'No disponible',
      temporarily_unavailable: 'Agotado por ahora',
      out_of_assortment: 'No disponible en esta sucursal',
      future_availability: 'Disponible más adelante',
    }[item.availability] ?? 'No disponible'
  );
}
function clearMenuSearch() {
  search = '';
  $('#search').value = '';
  $('#clear-search').hidden = true;
  renderProducts();
  $('#search').focus();
}
function canAddProduct(item) {
  return canOrder() && !pending && !sending && item.availability === 'enabled';
}
function productAddButton(item) {
  return `<button class="product-add icon-btn" type="button" data-add-product="${item.productId}" aria-label="Agregar ${escapeHTML(item.name)} al carrito" aria-haspopup="dialog" ${loading || !menu ? 'disabled' : ''}>${icon('plus')}</button>`;
}
function productPriceLabel(item) {
  const choices = item.variants?.filter((variant) => variant.availability === 'enabled') ?? [];
  if (!item.hasVariants || !choices.length) return money(item.price.minorUnits);
  const prices = choices.map((variant) => item.price.minorUnits + variant.priceDelta.minorUnits);
  const minimum = Math.min(...prices);
  return `${new Set(prices).size > 1 ? 'Desde ' : ''}${money(minimum)}`;
}
function presentationSummary(item) {
  const choices = item.variants?.filter((variant) => variant.availability === 'enabled') ?? [];
  if (!item.hasVariants || !choices.length) return '';
  return `<dl class="presentation-summary">${choices
    .slice(0, 3)
    .map(
      (variant) =>
        `<div><dt>${escapeHTML(variant.name)}</dt><dd>${escapeHTML(money(item.price.minorUnits + variant.priceDelta.minorUnits))}</dd></div>`,
    )
    .join(
      '',
    )}</dl>${choices.length > 3 ? `<p class="small muted">${choices.length} presentaciones en +</p>` : ''}`;
}
function productDetailsMarkup(item) {
  const name = escapeHTML(item.name);
  const groups = item.optionGroups
    .slice(0, 2)
    .map(
      (group) =>
        `<div class="card-option-summary"><strong>${escapeHTML(group.name)}</strong><p class="card-option-rule">${group.minSelect ? `Elige al menos ${group.minSelect}` : 'Opcional'}${group.maxSelect ? ` · Máximo ${group.maxSelect}` : ''}</p></div>`,
    )
    .join('');
  const variantCount = item.variants?.length ?? 0;
  const allergy = item.allergens.length
    ? 'Alérgenos registrados. Revísalos en +.'
    : '¿Alergias? Consulta al personal.';
  return `<div class="card-detail-photo">${productPhoto(item)}${photo(item) ? `<button type="button" class="icon-btn card-photo-zoom" data-photo-product="${item.productId}" aria-label="Ampliar foto de ${name}">${icon('search')}</button>` : '<span class="card-photo-caption">Imagen ilustrativa</span>'}</div><header class="card-detail-header"><div class="card-detail-identity"><span class="card-detail-label">${escapeHTML(item.category?.name ?? 'Detalles')}</span><h3>${name}</h3><p class="card-detail-price">${escapeHTML(money(item.price.minorUnits))}${item.hasVariants ? '<span>Precio base</span>' : ''}</p></div></header><div class="product-card-details" role="region" aria-label="Resumen de ${name}"><div class="product-card-summary">${item.description?.trim() ? `<section class="card-detail-section"><p class="card-description-preview">${escapeHTML(item.description)}</p></section>` : ''}${presentationSummary(item)}${item.hasVariants && !item.variants?.length ? `<p class="card-variant-count">${variantCount ? `${variantCount} ${variantCount === 1 ? 'presentación' : 'presentaciones'}` : 'Elige una presentación'}</p>` : ''}${groups ? `<section class="card-detail-section"><h4>Opciones</h4>${groups}</section>` : ''}</div><div class="card-allergen-note">${icon('info')}<p>${allergy}</p></div></div><div class="product-card-footer">${productAddButton(item)}</div>`;
}
function productCard(item, index) {
  const name = escapeHTML(item.name);
  const availability = availabilityLabel(item);
  return `<article class="menu-product product-card" data-product="${item.productId}" aria-label="${name}"><div class="product-card-inner"><div class="product-card-front"><button class="product-card-open" type="button" data-flip-product aria-expanded="false" aria-controls="details-${item.productId}" aria-label="Ver detalles de ${name}">${productPhoto(item, false, index < 2)}<span class="menu-product-name">${name}</span>${availability ? `<span class="small muted card-availability">${escapeHTML(availability)}</span>` : ''}</button><div class="product-card-footer"><span class="menu-product-price">${escapeHTML(productPriceLabel(item))}</span>${productAddButton(item)}</div></div><div class="product-card-back" id="details-${item.productId}" aria-hidden="true" role="group" tabindex="0" aria-label="Detalles de ${name}. Pulsa Enter o Escape para volver." inert>${productDetailsMarkup(item)}</div></div></article>`;
}
function flipProductCard(card, flipped) {
  card.classList.toggle('is-flipped', flipped);
  const front = card.querySelector('.product-card-front');
  const back = card.querySelector('.product-card-back');
  const opener = card.querySelector('[data-flip-product]');
  front.inert = flipped;
  back.inert = !flipped;
  front.setAttribute('aria-hidden', String(flipped));
  back.setAttribute('aria-hidden', String(!flipped));
  opener.setAttribute('aria-expanded', String(flipped));
  (flipped ? back : opener).focus({ preventScroll: true });
}
function syncProductAddButtons() {
  document.querySelectorAll('[data-add-product]').forEach((button) => {
    const id = button.dataset.addProduct;
    const item = items().find((item) => item.productId === id);
    button.disabled = !item || loading || checkingCart || !menu;
    if (item)
      button.setAttribute(
        'aria-label',
        canAddProduct(item) ? `Agregar ${item.name} al carrito` : `Ver detalles de ${item.name}`,
      );
  });
}
function addProductFromCard(id) {
  const item = items().find((item) => item.productId === id);
  if (!item || loading || checkingCart || !menu) return;
  openProduct(id);
}
function renderProducts() {
  if (context?.kind !== 'table' && !menu?.locationId) return;
  const published = items().some((item) => item.category?.id);
  const terms = normalized(search).trim().split(/\s+/).filter(Boolean);
  const matches = items().filter((item) => {
    const text = normalized(
      [
        item.name,
        item.description ?? '',
        productCategory(item, published).name,
        ...(item.variants ?? [])
          .filter((variant) => variant.availability === 'enabled')
          .map((variant) => variant.name),
      ].join(' '),
    );
    return terms.every((term) => text.includes(term));
  });
  const list = matches.filter(
    (item) => category === 'all' || productCategory(item, published).id === category,
  );
  const elsewhere = matches.length - list.length;
  const otherCategories =
    category !== 'all' && terms.length && elsewhere
      ? `<button class="secondary" id="search-all-categories">Buscar en todo el menú (${elsewhere} ${elsewhere === 1 ? 'producto más' : 'productos más'})</button>`
      : '';
  $('#category-title').textContent = search
    ? 'Resultados de búsqueda'
    : (categories().find((group) => group.id === category)?.name ?? 'Menú');
  $('#result-count').textContent = `${list.length} ${list.length === 1 ? 'producto' : 'productos'}`;
  $('#products').innerHTML = list.length
    ? `${otherCategories ? `<div class="search-scope">${otherCategories}</div>` : ''}<div class="product-grid">${list.map(productCard).join('')}</div>`
    : search.trim()
      ? `<div class="empty-results"><h3>No encontramos «${escapeHTML(search.trim())}»${category !== 'all' ? ' en esta categoría' : ''}</h3><p>Prueba otro nombre o borra la búsqueda para ver los productos de esta categoría.</p><div class="empty-results-actions">${otherCategories}<button class="secondary" id="reset-search">Borrar búsqueda</button></div></div>`
      : '<div class="empty-results"><h3>Sin productos disponibles</h3><p>Revisa otra categoría o consulta al personal.</p></div>';
  $('#reset-search')?.addEventListener('click', clearMenuSearch);
  $('#search-all-categories')?.addEventListener('click', () => {
    category = 'all';
    renderCategories();
    renderProducts();
    $('#search').focus({ preventScroll: true });
  });
  $('#products')
    .querySelectorAll('[data-product]')
    .forEach((card) => {
      card.querySelector('[data-flip-product]').onclick = () => flipProductCard(card, true);
      card.querySelector('.product-card-back').onclick = (event) => {
        if (!event.target.closest('button,input,textarea,select,a,label'))
          flipProductCard(card, false);
      };
      card
        .querySelector('[data-photo-product]')
        ?.addEventListener('click', () =>
          showProductPhoto(items().find((item) => item.productId === card.dataset.product)),
        );
      card.querySelectorAll('[data-add-product]').forEach((button) => {
        button.onclick = () => addProductFromCard(button.dataset.addProduct);
      });
      card.addEventListener('keydown', (event) => {
        if (
          (event.key === 'Escape' ||
            (event.key === 'Enter' && event.target === card.querySelector('.product-card-back'))) &&
          card.classList.contains('is-flipped')
        ) {
          event.preventDefault();
          flipProductCard(card, false);
        }
      });
    });
}
function selectedLine() {
  return {
    productId: selectedProduct.productId,
    quantity: selectedQty,
    ...($('#product-dialog input[data-variant]:checked')
      ? { variantId: $('#product-dialog input[data-variant]:checked').dataset.variant }
      : {}),
    modifiers: [...$('#product-dialog').querySelectorAll('input[data-modifier]:checked')].map(
      (input) => ({ modifierId: input.dataset.modifier, quantity: 1 }),
    ),
    note: $('#product-note')?.value.trim() || null,
  };
}
function orderUnitLimit() {
  return context?.kind === 'pickup' && menu?.pickup ? menu.pickup.maxUnits : Infinity;
}
function ensureOrderUnitLimit(lines) {
  const limit = orderUnitLimit();
  const total = lines.reduce((sum, line) => sum + line.quantity, 0);
  if (total > limit)
    throw new Error(
      `El pedido tendría ${total} unidades. Para recoger se permiten hasta ${limit}; reduce la cantidad o quita otro producto.`,
    );
  return lines;
}
function productQuantityLimit() {
  const originalUnits = selectedCartIndex === null ? 0 : (cart[selectedCartIndex]?.quantity ?? 0);
  return Math.max(0, Math.min(50, orderUnitLimit() - quantity() + originalUnits));
}
function optionGroupMarkup(group, editable) {
  const rule =
    group.maxSelect === 1
      ? group.minSelect
        ? 'Elige una opción.'
        : 'Puedes elegir una opción.'
      : group.maxSelect === null
        ? group.minSelect
          ? `Elige al menos ${group.minSelect}.`
          : 'Elige las opciones que quieras.'
        : group.minSelect === group.maxSelect
          ? `Elige ${group.minSelect}.`
          : group.minSelect
            ? `Elige entre ${group.minSelect} y ${group.maxSelect}.`
            : `Elige hasta ${group.maxSelect}.`;
  const description = `option-help-${group.id}`;
  return `<fieldset class="option-group" data-option-group="${group.id}" aria-describedby="${description}" ${editable ? '' : 'disabled'}><legend>${escapeHTML(group.name)} <span class="selection-badge">${group.minSelect ? 'Obligatorio' : 'Opcional'}</span></legend><p class="selection-rule" id="${description}">${rule}</p>${group.minSelect === 0 && group.maxSelect === 1 ? `<label class="option-row"><input type="radio" name="group-${group.id}" checked><span>Ninguna</span></label>` : ''}${group.modifiers.map((modifier) => `<label class="option-row"><input type="${group.maxSelect === 1 ? 'radio' : 'checkbox'}" name="group-${group.id}" data-modifier="${modifier.id}"><span>${escapeHTML(modifier.name)}</span><span class="option-price">${modifier.priceDelta.minorUnits ? `${modifier.priceDelta.minorUnits > 0 ? '+' : ''}${escapeHTML(money(modifier.priceDelta.minorUnits))}` : 'Incluida'}</span></label>`).join('')}${editable ? '<p class="option-progress" aria-live="polite"></p>' : ''}</fieldset>`;
}
function productSelectionSummary(item, line) {
  const variant = item.variants?.find((value) => value.id === line.variantId);
  const names = item.optionGroups
    .flatMap((group) => group.modifiers)
    .filter((modifier) => line.modifiers.some((value) => value.modifierId === modifier.id))
    .map((modifier) => modifier.name);
  return `${line.quantity} × ${item.name}${variant ? ` · ${variant.name}` : ''}${names.length ? ` · ${names.join(' · ')}` : ''}`;
}
function variantChoices(item, editable) {
  const choices = item.variants ?? [];
  return `<fieldset class="option-group" ${editable ? '' : 'disabled'}><legend>Tamaño o presentación <span class="selection-badge">Obligatorio</span></legend><p class="selection-rule">Elige una presentación. El precio corresponde a una unidad.</p>${choices.length ? choices.map((variant) => `<label class="option-row"><input type="radio" name="product-variant" data-variant="${variant.id}" ${variant.availability === 'enabled' ? '' : 'disabled'}><span>${escapeHTML(variant.name)}${variant.availability === 'enabled' ? '' : ' · No disponible'}</span><span>${escapeHTML(money(item.price.minorUnits + variant.priceDelta.minorUnits))}</span></label>`).join('') : '<p class="small" role="status">No pudimos cargar las presentaciones. Actualiza el menú antes de agregar este producto.</p>'}</fieldset>`;
}
function openProduct(id, editIndex = null) {
  const original = editIndex === null ? null : structuredClone(cart[editIndex]);
  if (editIndex !== null && (!original || pending || sending)) return;
  selectedProduct = items().find((item) => item.productId === id);
  if (!selectedProduct) return;
  selectedQty = original?.quantity ?? 1;
  selectedCartIndex = editIndex;
  const item = selectedProduct;
  const editable = canOrder() && !pending && !sending && item.availability === 'enabled';
  setDialogContent(
    '#product-dialog',
    `<div class="modal-photo ${photo(item) ? '' : 'illustrative-photo'}">${productPhoto(item, true)}<button class="icon-btn" data-close aria-label="Cerrar producto">${icon('x')}</button></div><div class="modal-body"><h2 id="product-dialog-title">${escapeHTML(item.name)}</h2><p class="description">${escapeHTML(item.description ?? '')}</p>${item.allergens.length ? `<p class="small">Alérgenos registrados: ${item.allergens.map((a) => escapeHTML(a.label ?? a.name ?? a.code)).join(', ')}. Consulta al personal.</p>` : '<p class="small muted">Consulta al personal si tienes una alergia.</p>'}${availabilityLabel(item) ? `<p>${escapeHTML(availabilityLabel(item))}</p>` : ''}<div class="product-configuration">${item.hasVariants ? variantChoices(item, editable) : ''}${item.optionGroups.length ? `<h3 class="configuration-title">Opciones y extras</h3>${item.optionGroups.map((group) => optionGroupMarkup(group, editable)).join('')}` : ''}</div>${editable ? '<div class="note-field"><label class="field-label" for="product-note">Indicaciones <span class="optional">Opcional</span></label><textarea class="field" id="product-note" maxlength="500" placeholder="Por ejemplo: sin azúcar."></textarea></div>' : ''}${editable ? '<section class="product-selection" aria-label="Resumen de tu selección"><h3>Tu selección</h3><p id="product-selection-summary"></p><p class="small muted" id="product-unit-limit"></p></section>' : ''}<p class="small" id="product-error" role="status" tabindex="-1"></p></div><div class="modal-actions">${editable ? `<div class="stepper"><button type="button" id="product-minus" aria-label="Reducir cantidad">${icon('minus')}</button><span id="product-quantity">1</span><button type="button" id="product-plus" aria-label="Aumentar cantidad">${icon('plus')}</button></div><button class="primary" id="add-to-cart"><span>${original ? 'Guardar cambios' : 'Agregar al pedido'}</span><span id="product-total"></span></button>` : `<p class="small">${pending ? 'Comprueba primero el envío pendiente.' : context?.kind === 'table' ? 'Consulta al personal para pedir este producto.' : 'Escanea el QR de tu mesa para hacer un pedido.'}</p>`}</div>`,
  );
  if (editable) {
    if (original) {
      $('#product-dialog')
        .querySelectorAll('input[data-variant]')
        .forEach((input) => {
          input.checked = input.dataset.variant === original.variantId;
        });
      $('#product-dialog')
        .querySelectorAll('input[data-modifier]')
        .forEach((input) => {
          input.checked = original.modifiers.some(
            (selection) => selection.modifierId === input.dataset.modifier,
          );
          if (input.checked && input.type === 'radio') {
            const none = input.closest('fieldset').querySelector('input:not([data-modifier])');
            if (none) none.checked = false;
          }
        });
      $('#product-note').value = original.note ?? '';
    }
    $('#product-minus').onclick = () => {
      selectedQty = Math.max(1, selectedQty - 1);
      updateProductTotal();
    };
    $('#product-plus').onclick = () => {
      selectedQty = Math.min(productQuantityLimit(), selectedQty + 1);
      updateProductTotal();
    };
    $('#product-dialog')
      .querySelectorAll('input,textarea')
      .forEach((input) => {
        input.oninput = updateProductTotal;
      });
    $('#add-to-cart').onclick = () => {
      try {
        const line = selectedLine();
        MenuState.validateLine(items(), line);
        if (original && JSON.stringify(cart[editIndex]) !== JSON.stringify(original))
          throw new Error('El carrito cambió. Cierra el producto y vuelve a editarlo.');
        cart = ensureOrderUnitLimit(
          MenuState.addLine(original ? cart.filter((_, index) => index !== editIndex) : cart, line),
        );
        saveState();
        $('#product-dialog').close();
        renderCart();
        if (original) {
          const target = $('#cart-dialog').open
            ? $('#cart-dialog [data-checkout]')
            : $('#mobile-cart-button').getClientRects().length
              ? $('#mobile-cart-button')
              : $('#cart-content [data-checkout]');
          target?.focus({ preventScroll: true });
        }
        notify(original ? 'Producto actualizado.' : 'Agregado a tu pedido.');
      } catch (error) {
        $('#product-error').textContent = error.message;
        $('#product-error').focus({ preventScroll: true });
      }
    };
    updateProductTotal();
  }
  showDialog('#product-dialog');
  if (typeof enableProductPhoto === 'function') enableProductPhoto(item);
}
function updateProductTotal() {
  $('#product-dialog')
    .querySelectorAll('fieldset[data-option-group]')
    .forEach((fieldset) => {
      const group = selectedProduct.optionGroups.find(
        (group) => group.id === fieldset.dataset.optionGroup,
      );
      const count = fieldset.querySelectorAll('input[data-modifier]:checked').length;
      const complete =
        count >= group.minSelect && (group.maxSelect === null || count <= group.maxSelect);
      fieldset.dataset.complete = String(complete);
      const progress = fieldset.querySelector('.option-progress');
      if (progress) {
        const message = `${count} ${count === 1 ? 'seleccionada' : 'seleccionadas'}${!complete && count < group.minSelect ? ` · Faltan ${group.minSelect - count}` : ''}`;
        if (progress.textContent !== message) progress.textContent = message;
      }
      if (group.maxSelect === 1 || group.maxSelect === null) return;
      fieldset.querySelectorAll('input:not(:checked)').forEach((input) => {
        input.disabled = count >= group.maxSelect;
      });
    });
  $('#product-quantity').textContent = selectedQty;
  $('#product-minus').disabled = selectedQty === 1;
  $('#product-plus').disabled = selectedQty >= productQuantityLimit();
  const line = selectedLine();
  $('#product-selection-summary').textContent = productSelectionSummary(selectedProduct, line);
  const limit = orderUnitLimit();
  $('#product-unit-limit').textContent = Number.isFinite(limit)
    ? `Para recoger: máximo ${limit} unidades entre todos los productos del pedido.`
    : '';
  try {
    const amount = MenuState.priceLine(items(), line);
    ensureOrderUnitLimit(
      MenuState.addLine(
        selectedCartIndex === null ? cart : cart.filter((_, index) => index !== selectedCartIndex),
        line,
      ),
    );
    $('#product-total').textContent = money(amount);
    $('#product-error').textContent = '';
    $('#add-to-cart').disabled = false;
  } catch (error) {
    $('#product-total').textContent = '';
    $('#product-error').textContent = error.message;
    $('#add-to-cart').disabled = true;
  }
}
