import { initLayout } from './layout.js';
import { escapeHtml } from './core/utils.js';
import {
  listProducts, getProduct, findVariant, formatPrice,
  getCart, addToCart, setLineQuantity, removeLine,
} from './modules/shop.js';

initLayout({ activePage: 'store' });

const main = document.getElementById('store-main');
const drawer = document.getElementById('cart-drawer');
const cartLines = document.getElementById('cart-lines');
const cartFooter = document.getElementById('cart-footer');
const cartCount = document.getElementById('cart-count');
const handle = new URLSearchParams(location.search).get('p');

(handle ? renderProduct(handle) : renderList()).catch((err) => {
  console.error(err);
  main.innerHTML = `<wa-callout variant="danger"><wa-icon slot="icon" name="circle-exclamation"></wa-icon>
    The store couldn't load. Please try again in a moment.</wa-callout>`;
});

document.getElementById('cart-open').addEventListener('click', () => drawer.setAttribute('open', ''));
getCart().then(renderCart).catch((err) => console.error(err));

async function renderList() {
  const products = await listProducts();
  main.innerHTML = `
    <h1>Store</h1>
    <div class="wa-grid store-grid">
      ${products.map((p) => `
        <a href="?p=${encodeURIComponent(p.handle)}" class="wa-link-plain">
          <wa-card>
            ${p.featuredImage ? `<img slot="media" src="${escapeHtml(p.featuredImage.url)}" alt="${escapeHtml(p.featuredImage.altText || p.title)}" />` : ''}
            <div class="wa-stack">
              <div class="wa-flank:end wa-align-items-start wa-heading-l">
                <span>${escapeHtml(p.title)}</span>
                <span>${formatPrice(p.priceRange.minVariantPrice)}</span>
              </div>
              <p class="wa-caption-s">${escapeHtml(p.description)}</p>
            </div>
          </wa-card>
        </a>`).join('')}
    </div>`;
}

async function renderProduct(productHandle) {
  const product = await getProduct(productHandle);
  if (!product) {
    main.innerHTML = '<p>That product isn’t available. <a href="store.html">Back to the store</a></p>';
    return;
  }
  document.title = `${product.title} - PRISM`;
  const variants = product.variants.nodes;
  // A product with no real options has one variant titled "Default Title": no pickers.
  const options = variants.length > 1 ? product.options : [];
  const chosen = Object.fromEntries(variants[0].selectedOptions.map((o) => [o.name, o.value]));

  main.innerHTML = `
    <div class="wa-stack wa-gap-2xl">
      <wa-breadcrumb>
        <wa-breadcrumb-item href="store.html">Store</wa-breadcrumb-item>
        <wa-breadcrumb-item>${escapeHtml(product.title)}</wa-breadcrumb-item>
      </wa-breadcrumb>
      <div class="wa-grid wa-gap-xl store-detail">
        ${product.images.nodes.length ? `<div class="wa-stack wa-gap-xs">
          ${product.images.nodes.map((img) => `
            <div class="wa-frame:square wa-border-radius-m">
              <img src="${escapeHtml(img.url)}" alt="${escapeHtml(img.altText || product.title)}" />
            </div>`).join('')}
        </div>` : ''}
        <div class="wa-stack wa-gap-xl">
          <div class="wa-stack wa-gap-xs">
            <h1 class="wa-heading-xl">${escapeHtml(product.title)}</h1>
            <span class="wa-body-xl" id="store-price"></span>
          </div>
          <p>${escapeHtml(product.description)}</p>
          ${options.map((opt) => `
            <wa-radio-group label="${escapeHtml(opt.name)}" name="${escapeHtml(opt.name)}" value="${escapeHtml(chosen[opt.name])}" orientation="horizontal">
              ${opt.optionValues.map((v) => `<wa-radio appearance="button" value="${escapeHtml(v.name)}">${escapeHtml(v.name)}</wa-radio>`).join('')}
            </wa-radio-group>`).join('')}
          <wa-number-input label="Quantity" id="store-qty" value="1" min="1" max="99"></wa-number-input>
          <wa-button variant="brand" id="store-add">
            <wa-icon slot="start" name="cart-plus"></wa-icon>
            <span id="store-add-label">Add to cart</span>
          </wa-button>
          <div id="store-add-error"></div>
        </div>
      </div>
    </div>`;

  const price = document.getElementById('store-price');
  const add = document.getElementById('store-add');
  const addError = document.getElementById('store-add-error');
  const update = () => {
    const variant = findVariant(variants, chosen);
    price.textContent = variant ? formatPrice(variant.price) : '';
    add.disabled = !variant?.availableForSale;
    document.getElementById('store-add-label').textContent = variant?.availableForSale ? 'Add to cart' : 'Sold out';
  };
  main.querySelectorAll('wa-radio-group').forEach((group) => {
    group.addEventListener('change', () => { chosen[group.name] = group.value; update(); });
  });
  update();

  add.addEventListener('click', async () => {
    const variant = findVariant(variants, chosen);
    const quantity = Math.max(1, Number(document.getElementById('store-qty').value) || 1);
    add.loading = true;
    addError.innerHTML = '';
    try {
      renderCart(await addToCart(variant.id, quantity));
      drawer.setAttribute('open', '');
    } catch (err) {
      console.error(err);
      addError.innerHTML = `<wa-callout variant="danger">${escapeHtml(err.message || 'That couldn’t be added. Please try again.')}</wa-callout>`;
    } finally {
      add.loading = false;
    }
  });
}

function renderCart(cart) {
  const lines = cart?.lines.nodes ?? [];
  cartCount.innerHTML = cart?.totalQuantity ? `<wa-badge pill>${cart.totalQuantity}</wa-badge>` : '';

  if (!lines.length) {
    cartLines.innerHTML = '<p class="wa-color-text-quiet">Your cart is empty.</p>';
    cartFooter.innerHTML = '';
    return;
  }

  const warnings = (cart.warnings ?? []).map((message) =>
    `<wa-callout variant="warning"><wa-icon slot="icon" name="triangle-exclamation"></wa-icon>${escapeHtml(message)}</wa-callout>`).join('');

  cartLines.innerHTML = warnings + lines.map((line) => {
    const item = line.merchandise;
    // Single-variant products are titled "Default Title": not worth showing.
    const variantTitle = item.title === 'Default Title' ? '' : item.title;
    return `
      <div class="wa-flank wa-gap-m wa-align-items-start cart-line" data-line="${escapeHtml(line.id)}">
        ${item.image
          ? `<div class="wa-frame:square wa-border-radius-s"><img src="${escapeHtml(item.image.url)}" alt="${escapeHtml(item.image.altText || item.product.title)}" /></div>`
          : '<div class="wa-frame:square wa-border-radius-s cart-thumb-empty"><wa-icon name="box"></wa-icon></div>'}
        <div class="wa-stack wa-gap-xs">
          <div class="wa-flank:end wa-align-items-start">
            <a href="store.html?p=${encodeURIComponent(item.product.handle)}">${escapeHtml(item.product.title)}</a>
            <span>${formatPrice(line.cost.totalAmount)}</span>
          </div>
          ${variantTitle ? `<span class="wa-caption-s">${escapeHtml(variantTitle)}</span>` : ''}
          <div class="wa-cluster wa-gap-xs">
            <wa-number-input size="small" class="cart-qty" label="Quantity" value="${line.quantity}" min="1" max="99"></wa-number-input>
            <wa-button size="small" appearance="plain" class="cart-remove">
              <wa-icon name="trash" label="Remove ${escapeHtml(item.product.title)}"></wa-icon>
            </wa-button>
          </div>
        </div>
      </div>`;
  }).join('');

  cartFooter.innerHTML = `
    <div class="wa-flank:end wa-heading-s">
      <span>Subtotal</span>
      <span>${formatPrice(cart.cost.subtotalAmount)}</span>
    </div>
    <span class="wa-caption-s">Shipping and taxes are added at checkout.</span>
    <wa-button variant="brand" href="${escapeHtml(cart.checkoutUrl)}">Check out</wa-button>`;
}

// One listener for every line: the lines are re-rendered after each change.
cartLines.addEventListener('change', (event) => {
  const input = event.target.closest('.cart-qty');
  if (!input) return;
  const quantity = Math.max(1, Number(input.value) || 1);
  changeCart(() => setLineQuantity(input.closest('.cart-line').dataset.line, quantity));
});
cartLines.addEventListener('click', (event) => {
  const button = event.target.closest('.cart-remove');
  if (!button) return;
  changeCart(() => removeLine(button.closest('.cart-line').dataset.line));
});

async function changeCart(mutate) {
  cartLines.setAttribute('inert', '');
  try {
    renderCart(await mutate());
  } catch (err) {
    console.error(err);
    cartLines.insertAdjacentHTML('afterbegin', `<wa-callout variant="danger">${escapeHtml(err.message || 'The cart couldn’t be updated.')}</wa-callout>`);
  } finally {
    cartLines.removeAttribute('inert');
  }
}
