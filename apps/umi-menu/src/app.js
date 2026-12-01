'use strict';
let checkingCart = false;
let pickupContactDraft = { name: '', phone: '' };
function cartMarkup() {
  if (loading || !menu)
    return '<div class="cart-empty"><h3>Consulta el menú</h3><p>Los productos se cargan desde el restaurante.</p></div>';
  if (context.kind !== 'table' && context.kind !== 'pickup')
    return (
      '<div class="cart-empty"><div class="bag-drawing">' +
      icon('table') +
      '</div><h3>Consulta el menú</h3><p>Para pedir, escanea el QR de tu mesa. El personal puede ayudarte.</p></div>'
    );
  if (context.kind === 'pickup' && !menu.pickup?.availableNow && !pending)
    return '<div class="cart-empty"><h3>Recogida no disponible ahora</h3><p>Consulta los horarios del restaurante. Tu carrito se conserva.</p></div>';
  let valid = canOrder() && (Boolean(pending) || quantity() <= orderUnitLimit()),
    sum = 0;
  const lines = cart
    .map((line, index) => {
      const item = items().find((item) => item.productId === line.productId);
      let linePrice = '';
      try {
        const amount = MenuState.priceLine(items(), line);
        sum += amount;
        linePrice = money(amount);
      } catch {
        valid = false;
        linePrice = 'Revisar producto';
      }
      const names =
        item?.optionGroups
          .flatMap((group) => group.modifiers)
          .filter((modifier) =>
            line.modifiers?.some((selection) => selection.modifierId === modifier.id),
          )
          .map((modifier) => modifier.name) ?? [];
      const variantName = item?.variants?.find((variant) => variant.id === line.variantId)?.name;
      if (variantName) names.unshift(variantName);
      return `<div class="cart-line">${item ? productPhoto(item) : photoPlaceholder('neutral')}<div class="cart-line-content"><div class="cart-line-heading"><div class="line-title">${escapeHTML(item?.name ?? 'Producto no disponible')}</div><button class="cart-remove" type="button" data-remove-line="${index}" aria-label="Quitar ${escapeHTML(item?.name ?? 'producto')} del pedido" title="Quitar producto" ${pending || sending || checkingCart ? 'disabled' : ''}>${icon('x')}</button></div><div class="line-options">${escapeHTML(names.join(' · '))}</div>${line.note ? `<div class="line-options">${escapeHTML(line.note)}</div>` : ''}<button type="button" class="cart-edit text-btn" data-edit-line="${index}" ${!item || pending || sending || checkingCart ? 'disabled' : ''} aria-label="Editar ${escapeHTML(item?.name ?? 'producto')}">Editar</button><div class="line-bottom"><div class="stepper"><button data-qty="${index}" data-delta="-1" aria-label="Quitar una unidad de ${escapeHTML(item?.name ?? 'producto')}" ${pending || sending || checkingCart ? 'disabled' : ''}>${icon('minus')}</button><span>${escapeHTML(line.quantity)}</span><button data-qty="${index}" data-delta="1" aria-label="Añadir una unidad de ${escapeHTML(item?.name ?? 'producto')}" ${pending || sending || checkingCart || line.quantity >= 50 || quantity() >= orderUnitLimit() ? 'disabled' : ''}>${icon('plus')}</button></div><span class="line-price">${escapeHTML(linePrice)}</span></div></div></div>`;
    })
    .join('');
  return (
    (cart.length
      ? `<button class="cart-clear secondary" type="button" data-clear-cart ${pending || sending || checkingCart ? 'disabled' : ''}>Vaciar carrito</button>` +
        lines +
        `<div class="subtotal"><span>Total estimado</span><strong>${valid ? money(sum) : 'Por revisar'}</strong></div>`
      : '<div class="cart-empty"><div class="bag-drawing">' +
        icon('bag') +
        '</div><h3>Tu pedido está vacío</h3><p>Elige productos del menú. Podrás revisarlos antes de enviar.</p></div>') +
    (Number.isFinite(orderUnitLimit())
      ? `<p class="cart-unit-limit small muted">Para recoger: ${quantity()} de ${orderUnitLimit()} unidades.</p>`
      : '') +
    (pending
      ? '<p class="pending-notice" role="status">Hay un envío pendiente de comprobar. Reintenta el mismo pedido antes de cambiar productos.</p>'
      : '') +
    `<button class="primary" data-checkout ${sending || checkingCart || (!pending && (!cart.length || !valid)) ? 'disabled' : ''}>${checkingCart ? 'Revisando catálogo…' : sending ? 'Comprobando envío…' : pending ? 'Comprobar envío pendiente' : 'Revisar mi pedido'} ${icon('arrow')}</button><p class="cart-footnote">${icon('card')}${context.kind === 'pickup' ? 'Pago al recoger. Tu solicitud necesita aceptación del personal.' : 'El pago se realiza con el personal del restaurante.'} El restaurante calcula el importe final.</p>`
  );
}
function bindCart(root) {
  root.querySelectorAll('[data-edit-line]').forEach((button) => {
    button.onclick = () => {
      if (pending || sending || checkingCart) return;
      const index = Number(button.dataset.editLine);
      if (cart[index]) openProduct(cart[index].productId, index);
    };
  });
  root.querySelectorAll('[data-clear-cart]').forEach((button) => {
    button.onclick = () => {
      if (pending || sending || checkingCart || !cart.length) return;
      const removed = structuredClone(cart);
      cart = [];
      saveState();
      renderCart();
      notify('Carrito vacío.', {
        label: 'Deshacer',
        run: () => {
          if (pending || sending || !canOrder()) {
            notify('Termina la comprobación del envío antes de cambiar el pedido.');
            return;
          }
          try {
            let restored = cart;
            removed.forEach((line) => {
              MenuState.validateLine(items(), line);
              restored = MenuState.addLine(restored, line);
            });
            cart = ensureOrderUnitLimit(restored);
            saveState();
            renderCart();
            notify('Carrito recuperado.');
          } catch (error) {
            notify(error.message);
          }
        },
      });
    };
  });
  root.querySelectorAll('[data-qty]').forEach((button) => {
    button.onclick = () => {
      if (pending || sending || checkingCart) return;
      const index = Number(button.dataset.qty),
        line = cart[index];
      if (!line) return;
      if (
        Number(button.dataset.delta) > 0 &&
        (line.quantity >= 50 || quantity() >= orderUnitLimit())
      ) {
        notify('Alcanzaste el límite de unidades de este pedido.');
        return;
      }
      line.quantity += Number(button.dataset.delta);
      cart = cart.filter((line) => line.quantity > 0);
      saveState();
      renderCart();
    };
  });
  root.querySelectorAll('[data-remove-line]').forEach((button) => {
    button.onclick = () => {
      if (pending || sending || checkingCart) return;
      const index = Number(button.dataset.removeLine);
      const removed = cart[index];
      if (!removed) return;
      cart = cart.filter((_, i) => i !== index);
      saveState();
      renderCart();
      notify('Producto quitado.', {
        label: 'Deshacer',
        run: () => {
          if (pending || sending || !canOrder()) {
            notify('Termina la comprobación del envío antes de cambiar el pedido.');
            return;
          }
          try {
            MenuState.validateLine(items(), removed);
            cart = ensureOrderUnitLimit(MenuState.addLine(cart, removed));
            saveState();
            renderCart();
            notify('Producto recuperado.');
          } catch (error) {
            notify(error.message);
          }
        },
      });
    };
  });
  root.querySelectorAll('[data-checkout]').forEach((button) => {
    button.onclick = openCheckout;
  });
  root.querySelectorAll('[data-view-order]').forEach((button) => {
    button.onclick = () => {
      renderReceipt();
      refreshReceipt();
      showDialog('#status-dialog');
    };
  });
}
function renderCart() {
  const last =
    receipt && menu
      ? '<button class="secondary order-link" data-view-order>Ver último pedido recibido</button>'
      : '';
  $('#cart-content').innerHTML = cartMarkup() + last;
  $('#cart-count').textContent = quantity();
  $('#cart-count').setAttribute(
    'aria-label',
    `${quantity()} ${quantity() === 1 ? 'unidad' : 'unidades'}`,
  );
  bindCart($('#cart-content'));
  $('#mobile-count').textContent = quantity();
  $('#mobile-label').textContent =
    context?.kind === 'table' || context?.kind === 'pickup'
      ? 'Ver mi pedido'
      : 'Información del menú';
  let sum = 0;
  try {
    sum = cart.reduce((total, line) => total + MenuState.priceLine(items(), line), 0);
  } catch {
    sum = null;
  }
  $('#mobile-total').textContent = canOrder() && sum !== null ? money(sum) : '';
  if ($('#cart-dialog').open) renderCartDialog();
  syncProductAddButtons();
}
function renderCartDialog() {
  setDialogContent(
    '#cart-dialog',
    `<div class="dialog-top"><h2 id="cart-dialog-title">Tu pedido</h2><button class="icon-btn" data-close aria-label="Cerrar pedido">${icon('x')}</button></div><div class="modal-body">${cartMarkup()}${receipt ? '<button class="secondary order-link" data-view-order>Ver último pedido recibido</button>' : ''}</div>`,
  );
  bindCart($('#cart-dialog'));
}

function checkoutSummary() {
  let sum = 0,
    valid = true;
  const lines = cart
    .map((line) => {
      const item = items().find((product) => product.productId === line.productId);
      const variant = item?.variants?.find((choice) => choice.id === line.variantId);
      const modifiers =
        item?.optionGroups
          .flatMap((group) => group.modifiers)
          .filter((modifier) =>
            line.modifiers.some((choice) => choice.modifierId === modifier.id),
          ) ?? [];
      let price = 'Por revisar';
      try {
        const amount = MenuState.priceLine(items(), line);
        sum += amount;
        price = money(amount);
      } catch {
        valid = false;
      }
      const options = [
        ...(variant
          ? [
              `${variant.name} · ${money(item.price.minorUnits + variant.priceDelta.minorUnits)} por unidad`,
            ]
          : []),
        ...modifiers.map(
          (modifier) =>
            `${modifier.name} · ${modifier.priceDelta.minorUnits ? `${modifier.priceDelta.minorUnits > 0 ? '+' : ''}${money(modifier.priceDelta.minorUnits)} por unidad` : 'incluida'}`,
        ),
      ];
      return `<li><div><strong>${line.quantity} × ${escapeHTML(item?.name ?? 'Producto no disponible')}</strong>${options.length ? `<p>${escapeHTML(options.join(' · '))}</p>` : ''}${line.note ? `<p>Indicaciones: ${escapeHTML(line.note)}</p>` : ''}</div><span>${escapeHTML(price)}</span></li>`;
    })
    .join('');
  return `<ul class="checkout-summary">${lines}</ul><div class="checkout-total"><span>Total estimado · ${quantity()} ${quantity() === 1 ? 'unidad' : 'unidades'}</span><strong>${valid ? escapeHTML(money(sum)) : 'Por revisar'}</strong></div>`;
}
function validatePickupContactForm({ focus = false, field = null } = {}) {
  const name = $('#pickup-name'),
    phone = $('#pickup-phone');
  if (!name || !phone) return null;
  const result = UmiMenuAPI.validatePickupContact(name.value, phone.value);
  for (const key of ['name', 'phone']) {
    if (field && field !== key) continue;
    const input = $(`#pickup-${key}`),
      message = $(`#pickup-${key}-error`);
    const error = result.errors[key] ?? '';
    input.setAttribute('aria-invalid', String(Boolean(error)));
    message.textContent = error;
    message.hidden = !error;
  }
  if (!result.success && focus) {
    $('#checkout-error').textContent = 'Revisa los campos señalados para solicitar tu pedido.';
    $('#checkout-dialog [aria-invalid="true"]')?.focus();
  }
  return result.success ? result.data : null;
}
function bindPickupContact() {
  for (const field of ['name', 'phone']) {
    const input = $(`#pickup-${field}`);
    if (!input) continue;
    input.value = pickupContactDraft[field];
    input.oninput = () => {
      pickupContactDraft[field] = input.value;
      if (input.getAttribute('aria-invalid') === 'true') validatePickupContactForm({ field });
      if (!$('#checkout-dialog [aria-invalid="true"]')) $('#checkout-error').textContent = '';
    };
  }
}
async function openCheckout() {
  if (!canOrder() || sending || checkingCart || !cart.length) return;
  if (!pending) {
    checkingCart = true;
    renderCart();
    try {
      const latest = await UmiMenuAPI.loadMenu(context);
      const previous = items();
      const previousCurrency = menu.currency;
      const oldPrices = cart.map((line) => {
        try {
          return MenuState.priceLine(previous, line);
        } catch {
          return null;
        }
      });
      menu = latest;
      renderContext();
      renderCategories();
      renderProducts();
      const changed = cart
        .map((line, index) => {
          const item = items().find((item) => item.productId === line.productId);
          try {
            MenuState.validateLine(items(), line);
          } catch (error) {
            const name =
              item?.name ??
              previous.find((item) => item.productId === line.productId)?.name ??
              'Producto';
            throw new Error(`${name}: ${error.message}`);
          }
          return menu.currency !== previousCurrency ||
            MenuState.priceLine(items(), line) !== oldPrices[index]
            ? item.name
            : null;
        })
        .filter(Boolean);
      if (changed.length) {
        notify(`Cambió el precio de: ${changed.join(', ')}. Revisa el carrito antes de confirmar.`);
        return;
      }
      if (!canOrder() || !cart.length) {
        notify('El restaurante no recibe pedidos ahora. Tu carrito se conserva.');
        return;
      }
    } catch (error) {
      notify(error.message || 'No pudimos revisar el catálogo. Tu carrito se conserva.');
      return;
    } finally {
      checkingCart = false;
      renderCart();
    }
  }
  try {
    if (!pending) {
      ensureOrderUnitLimit(cart);
      cart.forEach((line) => MenuState.validateLine(items(), line));
    }
  } catch (error) {
    notify(error.message);
    return;
  }
  setDialogContent(
    '#checkout-dialog',
    `<div class="dialog-top"><h2 id="checkout-dialog-title">${pending ? 'Comprobar envío pendiente' : 'Confirmar pedido'}</h2><button class="icon-btn" data-close aria-label="Cerrar confirmación">${icon('x')}</button></div><div class="modal-body"><p>${escapeHTML(menu.merchantName)} · ${escapeHTML(menu.locationName)} · ${escapeHTML(context.kind === 'pickup' ? 'Para recoger' : menu.tableLabel)}</p><p>${pending ? 'Se enviará exactamente la misma solicitud, con la misma clave de envío. El restaurante devuelve la confirmación si ya recibió el pedido.' : 'El importe del carrito es una estimación. El restaurante verifica disponibilidad, opciones y precios al recibir el pedido. El pago se realiza con el personal del restaurante.'}</p>${checkoutSummary()}<p class="small muted">Revisa los productos y cierra esta ventana si necesitas cambiar tu pedido.</p>${context.kind === 'pickup' && !pending ? '<div class="note-field"><label class="field-label" for="pickup-name">Nombre de quien recoge</label><input class="field" id="pickup-name" autocomplete="name" maxlength="160" aria-describedby="pickup-name-error" aria-invalid="false" required><p class="field-error" id="pickup-name-error" hidden></p><label class="field-label" for="pickup-phone">Teléfono con código de país</label><input class="field" id="pickup-phone" type="tel" autocomplete="tel" placeholder="+52 667 123 4567" maxlength="24" aria-describedby="pickup-phone-hint pickup-phone-error" aria-invalid="false" required><p class="small muted" id="pickup-phone-hint">México: 10 dígitos. Otros países: + y código de país.</p><p class="field-error" id="pickup-phone-error" hidden></p><p class="small muted">El personal te contactará para confirmar. Espera la aceptación antes de ir al restaurante.</p></div>' : ''}<p id="checkout-error" role="alert"></p><button class="primary" id="place-order">${pending ? 'Comprobar el mismo envío' : context.kind === 'pickup' ? 'Solicitar pedido para recoger' : 'Enviar pedido a mi mesa'}</button></div>`,
  );
  $('#place-order').onclick = submitOrder;
  bindPickupContact();
  showDialog('#checkout-dialog');
}
async function submitOrder() {
  if (!navigator.locks) {
    notify('Abre el menú en un navegador actualizado con conexión segura para enviar el pedido.');
    return;
  }
  try {
    await navigator.locks.request(storageKey, { ifAvailable: true }, async (lock) => {
      if (!lock) {
        notify('El pedido se comprueba en otra pestaña. Espera la confirmación.');
        return;
      }
      if (!readState()) {
        $('#checkout-error').textContent =
          'No pudimos leer el borrador guardado. Permite el almacenamiento del navegador y vuelve a intentar. Tu carrito sigue en esta pestaña.';
        return;
      }
      if (!cart.length) {
        closeDialogs();
        renderCart();
        return;
      }
      await sendPendingOrder();
    });
  } catch {
    notify(
      'No pudimos bloquear el envío de forma segura. Conserva esta pestaña y vuelve a intentar.',
    );
  }
}
async function sendPendingOrder() {
  if (!canOrder() || sending) return;
  sending = true;
  $('#place-order').disabled = true;
  $('#place-order').textContent = 'Comprobando envío…';
  $('#checkout-error').textContent = '';
  const previousPending = pending;
  let attempted = false;
  try {
    if (!pending) {
      cart.forEach((line) => MenuState.validateLine(items(), line));
      const body = MenuState.pendingRequest(cart, crypto.randomUUID());
      if (context.kind === 'pickup') {
        if (quantity() > menu.pickup.maxUnits)
          throw new Error(`Puedes solicitar hasta ${menu.pickup.maxUnits} unidades.`);
        const contact = validatePickupContactForm({ focus: true });
        if (!contact) {
          $('#place-order').textContent = 'Solicitar pedido para recoger';
          return;
        }
        body.locationId = menu.locationId;
        body.guestName = contact.guestName;
        body.guestPhone = contact.guestPhone;
      }
      pending = { body: UmiMenuAPI.parsePending(body) };
    }
    saveState(true);
    renderCart();
    for (const id of ['pickup-name', 'pickup-phone']) {
      if ($(`#${id}`)) $(`#${id}`).disabled = true;
    }
    attempted = true;
    const result = await UmiMenuAPI.placeOrder(context, pending.body);
    receipt = result;
    receiptKey = result.trackingSupported ? pending.body.idempotencyKey : null;
    receiptDetails = null;
    receiptCheckedAt = null;
    receiptError = '';
    pending = null;
    cart = [];
    pickupContactDraft = { name: '', phone: '' };
    saveState();
    closeDialogs();
    renderReceipt();
    showDialog('#status-dialog');
    refreshReceipt();
  } catch (error) {
    if (!attempted) pending = previousPending;
    else if (
      error instanceof UmiMenuAPI.MenuApiError &&
      ((!error.uncertain && !pending?.uncertain) || error.definitive)
    )
      pending = null;
    else if (pending) pending.uncertain = true;
    saveState();
    $('#checkout-error').textContent = error.message;
    $('#place-order').textContent = pending
      ? 'Comprobar el mismo envío'
      : context.kind === 'pickup'
        ? 'Revisar de nuevo'
        : 'Volver a enviar';
    if (context.kind === 'pickup' && !pending)
      $('#place-order').onclick = $('#pickup-name') ? submitOrder : openCheckout;
  } finally {
    sending = false;
    for (const id of ['pickup-name', 'pickup-phone']) {
      if ($(`#${id}`)) $(`#${id}`).disabled = Boolean(pending);
    }
    $('#place-order') && ($('#place-order').disabled = false);
    renderCart();
  }
}
function renderReceipt() {
  if (!receipt || !menu) return;
  const labels = {
    placed: receiptDetails?.requiresStaffAcceptance ? 'Pendiente de aceptación' : 'Pedido recibido',
    preparing: 'En preparación',
    ready: 'Pedido listo',
    completed: 'Pedido completado',
    canceled: 'Pedido cancelado',
    expired: 'Solicitud vencida',
  };
  const title = receiptDetails
    ? labels[receiptDetails.status]
    : receipt.requiresStaffAcceptance
      ? 'Pendiente de aceptación'
      : 'Pedido recibido';
  const total = receiptDetails?.total ?? receipt.total;
  const detail = receiptDetails
    ? `<ul class="checkout-summary">${receiptDetails.lines.map((line) => `<li><div><strong>${line.quantity} × ${escapeHTML(line.name)}</strong>${line.variantName ? `<p>${escapeHTML(line.variantName)}</p>` : ''}${line.modifiers.length ? `<p>${escapeHTML(line.modifiers.join(' · '))}</p>` : ''}${line.note ? `<p>${escapeHTML(line.note)}</p>` : ''}</div><span>${escapeHTML(money(line.total.minorUnits, line.total.currency))}</span></li>`).join('')}</ul>`
    : '';
  setDialogContent(
    '#status-dialog',
    `<div class="dialog-top"><h2 id="status-dialog-title">${title}</h2><button class="icon-btn" data-close aria-label="Cerrar pedido recibido">${icon('x')}</button></div><div class="modal-body"><p class="order-number">${escapeHTML(receipt.reference)}</p><p>${escapeHTML(menu.merchantName)} · ${escapeHTML(menu.locationName)} · ${context.kind === 'pickup' ? 'Para recoger' : escapeHTML(menu.tableLabel)}</p><p>${receipt.unitCount} ${receipt.unitCount === 1 ? 'unidad' : 'unidades'} · ${escapeHTML(money(total.minorUnits, total.currency))}</p>${detail}${receipt.reviewExpiresAt && !receiptDetails?.status?.match(/^(preparing|ready|completed|canceled)$/) ? `<p class="small">Sin aceptación antes de ${escapeHTML(new Intl.DateTimeFormat('es-MX', { timeStyle: 'short' }).format(new Date(receipt.reviewExpiresAt)))}, la solicitud vence.</p>` : ''}<p>${context.kind === 'pickup' ? 'Pago al recoger. Si está pendiente, el personal debe contactar contigo y aceptar la solicitud antes de prepararla. No acudas hasta recibir la aceptación.' : 'El pago se realiza con el personal del restaurante.'}</p>${receiptDetails ? `<p class="small muted">Estado consultado al restaurante: ${escapeHTML(new Intl.DateTimeFormat('es-MX', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(receiptCheckedAt)))}</p>` : ''}${receiptKey ? `<button type="button" class="secondary" id="refresh-order" ${receiptLoading ? 'disabled' : ''}>${receiptLoading ? 'Consultando…' : 'Actualizar estado'}</button>` : '<p class="small muted">Para conocer el avance o hacer un cambio, consulta al personal.</p>'}${receiptError ? `<p role="alert">${escapeHTML(receiptError)}</p>` : ''}</div>`,
  );
  $('#refresh-order')?.addEventListener('click', refreshReceipt);
}
async function refreshReceipt() {
  if (!receipt || !receiptKey || receiptLoading) return;
  const orderId = receipt.orderId;
  const key = receiptKey;
  receiptLoading = true;
  receiptError = '';
  renderReceipt();
  try {
    const details = await UmiMenuAPI.loadOrderStatus(context, orderId, key);
    if (receipt?.orderId !== orderId || receiptKey !== key) return;
    receiptDetails = details;
    receiptCheckedAt = new Date().toISOString();
  } catch {
    if (receipt?.orderId !== orderId || receiptKey !== key) return;
    receiptError =
      'No pudimos actualizar el estado. El último estado mostrado puede haber cambiado. Inténtalo de nuevo.';
  } finally {
    receiptLoading = false;
    renderReceipt();
  }
}
function restaurantInfoMarkup() {
  const profile = menu?.profile;
  const name = escapeHTML(menu?.merchantName ?? 'Menú digital');
  const location = escapeHTML(menu?.locationName ?? 'Consulta el enlace del restaurante.');
  let content = `<div class="info-item">${icon('pin')}<div><strong>${name}</strong><p>${location}</p></div></div>`;
  if (profile?.address)
    content += `<address class="restaurant-address">${escapeHTML(profile.address)}</address>`;
  const pin =
    profile?.latitude != null && profile?.longitude != null
      ? `${profile.latitude},${profile.longitude}`
      : profile?.address;
  if (pin)
    content += `<a class="secondary restaurant-map" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(pin)}" target="_blank" rel="noopener noreferrer">${icon('pin')} Cómo llegar</a>`;
  const hours = (windows) =>
    windows === null
      ? 'Horario no registrado'
      : !windows.length
        ? 'Cerrado'
        : windows
            .map((w) => `${w.open}–${w.close}${w.close < w.open ? ' (día siguiente)' : ''}`)
            .join(' · ');
  if (profile?.phone)
    content += `<p class="restaurant-contact"><a href="tel:${escapeHTML(profile.phone)}">Llamar al restaurante · ${escapeHTML(profile.phone)}</a></p>`;
  if (profile?.instagramUrl)
    content += `<p class="restaurant-contact"><a href="${escapeHTML(profile.instagramUrl)}" target="_blank" rel="noopener noreferrer">Instagram del restaurante</a></p>`;
  if (profile?.weeklyHours?.some((day) => day.windows !== null)) {
    const days = {
      mon: 'Lunes',
      tue: 'Martes',
      wed: 'Miércoles',
      thu: 'Jueves',
      fri: 'Viernes',
      sat: 'Sábado',
      sun: 'Domingo',
    };
    content += `<section class="restaurant-hours"><h3>Horarios</h3><p class="small">Hoy: ${escapeHTML(hours(profile.today.windows))}</p><dl>${profile.weeklyHours.map((day) => `<div><dt>${days[day.day]}</dt><dd>${escapeHTML(hours(day.windows))}</dd></div>`).join('')}</dl><p class="small muted">Hora local del restaurante · ${escapeHTML(profile.timezone)}</p></section>`;
  }
  return content;
}
function renderInfo() {
  $('#info-dialog .modal-body').innerHTML =
    restaurantInfoMarkup() +
    `<div class="info-item">${icon('card')}<div><strong>${context?.kind === 'table' ? 'Pago con el personal' : 'Consulta del menú'}</strong><p>${context?.kind === 'table' ? 'El restaurante calcula el importe final de tu pedido.' : 'Escanea el QR de tu mesa para hacer un pedido.'}</p></div></div>`;
  if (context?.kind === 'table' && menu?.serviceRequestsSupported) {
    const actions = document.createElement('div');
    actions.className = 'table-service-actions';
    for (const [kind, label] of [
      ['help', 'Solicitar ayuda'],
      ['bill', 'Pedir la cuenta'],
    ]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.textContent = label;
      button.onclick = async () => {
        actions.querySelectorAll('button').forEach((b) => (b.disabled = true));
        try {
          await UmiMenuAPI.requestTableService(context, {
            idempotencyKey: crypto.randomUUID(),
            kind,
          });
          notify('Solicitud recibida. El personal la verá en Pedidos.');
        } catch (error) {
          notify(error.message);
        } finally {
          actions.querySelectorAll('button').forEach((b) => (b.disabled = false));
        }
      };
      actions.append(button);
    }
    $('#info-dialog .modal-body').append(actions);
  }
  $('#info-title').textContent = menu
    ? `Información de ${menu.merchantName}`
    : 'Información del menú';
  showDialog('#info-dialog');
}
function showLoadError(message) {
  $('#menu-status').classList.remove('is-loading');
  $('#products').setAttribute('aria-busy', 'false');
  $('#products').innerHTML = '';
  $('#menu-status').innerHTML =
    `<p role="alert">${escapeHTML(message)}</p><button class="secondary" id="retry-menu">Volver a cargar el menú</button>`;
  $('#retry-menu').onclick = loadCurrentMenu;
}
async function loadCurrentMenu() {
  if (sending || (loading && context)) return;
  loading = true;
  closeDialogs();
  menu = null;
  $('#products').innerHTML =
    '<div class="product-grid loading-products" aria-hidden="true"><div class="product-skeleton"><span></span><span></span></div><div class="product-skeleton"><span></span><span></span></div><div class="product-skeleton"><span></span><span></span></div><div class="product-skeleton"><span></span><span></span></div><div class="product-skeleton"><span></span><span></span></div><div class="product-skeleton"><span></span><span></span></div></div>';
  $('#products').setAttribute('aria-busy', 'true');
  $('#menu-status').classList.add('is-loading');
  $('#products').removeAttribute('aria-labelledby');
  $('#products').setAttribute('aria-label', 'Productos del menú');
  $('.categories').innerHTML = '';
  $('#menu-status').innerHTML = '<p role="status">Cargando el menú del restaurante…</p>';
  renderCart();
  try {
    if (!context) context = UmiMenuAPI.resolveContext(new URL(location.href));
    if (!storageKey) {
      storageKey = await UmiMenuAPI.contextKey(context);
      readState();
    }
    menu = await UmiMenuAPI.loadMenu(context);
    loading = false;
    $('#menu-status').innerHTML = '';
    $('#menu-status').classList.remove('is-loading');
    $('#products').setAttribute('aria-busy', 'false');
    if (typeof connectionNotice !== 'undefined') connectionNotice.hidden = true;
    renderContext();
    renderCategories();
    if (context.kind !== 'table' && !menu.locationId) {
      $('#products').innerHTML = menu.locations.length
        ? `<div class="empty-results"><h3>Elige una sucursal</h3><p>Consulta sus productos y precios.</p><div class="location-choices">${menu.locations.map((branch) => `<button class="secondary" data-location="${branch.id}">${escapeHTML(branch.name)}</button>`).join('')}</div></div>`
        : '<div class="empty-results"><h3>Sin sucursales disponibles</h3><p>Consulta al restaurante.</p></div>';
      $('#products')
        .querySelectorAll('[data-location]')
        .forEach((button) => {
          button.onclick = () => {
            const url = new URL(location.href);
            url.searchParams.set('locationId', button.dataset.location);
            location.assign(url.pathname + url.search);
          };
        });
    } else renderProducts();
    renderCart();
  } catch (error) {
    loading = false;
    menu = null;
    renderContext();
    renderCart();
    showLoadError(error.message);
  }
}
$('#search').oninput = (event) => {
  search = event.target.value;
  $('#clear-search').hidden = !search;
  if (menu && (context.kind === 'table' || menu.locationId)) renderProducts();
};
$('#clear-search').onclick = clearMenuSearch;
$('#info-button').onclick = renderInfo;
$('#mobile-cart-button').onclick = () => {
  if (context?.kind !== 'table' && context?.kind !== 'pickup') renderInfo();
  else {
    renderCartDialog();
    showDialog('#cart-dialog');
  }
};
$('#refresh-menu').onclick = loadCurrentMenu;
loadCurrentMenu();

window.addEventListener('storage', (event) => {
  if ((event.key !== storageKey && event.key !== null) || sending) return;
  if (!readState())
    notify('No pudimos sincronizar el borrador. Se conserva el contenido de esta pestaña.');
  closeDialogs();
  renderCart();
});

// Connection hints never submit an order or treat the browser signal as API health.
const connectionNotice = document.createElement('div');
connectionNotice.id = 'connection-notice';
connectionNotice.className = 'connection-notice';
connectionNotice.setAttribute('role', 'status');
connectionNotice.hidden = true;
$('#menu-status').before(connectionNotice);
function showConnectionHint(reconnected = false) {
  connectionNotice.hidden = false;
  connectionNotice.replaceChildren();
  const message = document.createElement('p');
  message.textContent = reconnected
    ? 'La conexión parece haber vuelto. Actualiza el menú antes de continuar. Tu carrito se conserva.'
    : 'Parece que no tienes conexión. Tu carrito se conserva en este navegador. Si intentaste enviar, comprueba el mismo envío al volver.';
  connectionNotice.append(message);
  if (reconnected) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = 'Actualizar menú';
    button.onclick = () => {
      if (sending || loading) return;
      loadCurrentMenu();
    };
    connectionNotice.append(button);
  }
}
window.addEventListener('offline', () => showConnectionHint());
window.addEventListener('online', () => showConnectionHint(true));
if (navigator.onLine === false) showConnectionHint();
