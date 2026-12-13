import { initLayout } from './layout.js';
import { escapeHtml } from './core/utils.js';
import { listProducts, getProduct, checkoutUrlFor, findVariant, formatPrice } from './modules/shop.js';

initLayout({ activePage: 'store' });

const main = document.getElementById('store-main');
const handle = new URLSearchParams(location.search).get('p');

(handle ? renderProduct(handle) : renderList()).catch((err) => {
  console.error(err);
  main.innerHTML = `<wa-callout variant="danger"><wa-icon slot="icon" name="circle-exclamation"></wa-icon>
    The store couldn't load. Please try again in a moment.</wa-callout>`;
});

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
          <wa-button variant="brand" id="store-buy">
            <wa-icon slot="start" name="cart-shopping"></wa-icon>
            <span id="store-buy-label">Buy now</span>
          </wa-button>
        </div>
      </div>
    </div>`;

  const price = document.getElementById('store-price');
  const buy = document.getElementById('store-buy');
  const update = () => {
    const variant = findVariant(variants, chosen);
    price.textContent = variant ? formatPrice(variant.price) : '';
    buy.disabled = !variant?.availableForSale;
    document.getElementById('store-buy-label').textContent = variant?.availableForSale ? 'Buy now' : 'Sold out';
  };
  main.querySelectorAll('wa-radio-group').forEach((group) => {
    group.addEventListener('change', () => { chosen[group.name] = group.value; update(); });
  });
  update();

  buy.addEventListener('click', async () => {
    const variant = findVariant(variants, chosen);
    const quantity = Math.max(1, Number(document.getElementById('store-qty').value) || 1);
    buy.loading = true;
    try {
      location.href = await checkoutUrlFor(variant.id, quantity);
    } catch (err) {
      console.error(err);
      buy.loading = false;
      buy.insertAdjacentHTML('afterend', '<wa-callout variant="danger">Checkout couldn’t start. Please try again.</wa-callout>');
    }
  });
}
