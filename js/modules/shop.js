/**
 * Shopify Storefront API client for the headless store (store.html).
 * The Storefront token is public by design (read catalog + create carts only),
 * so it ships in the browser.
 */

// Public token from the Headless channel in the Shopify admin.
const STOREFRONT_TOKEN = '6ea26b1ed840b10b231a05b9dc32a962';
const SHOP_API = 'https://tvthku-6h.myshopify.com/api/2026-07/graphql.json';

async function shopQuery(query, variables = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-Shopify-Storefront-Access-Token': STOREFRONT_TOKEN };
  const res = await fetch(SHOP_API, { method: 'POST', headers, body: JSON.stringify({ query, variables }) });
  if (!res.ok) throw new Error(`Store request failed (${res.status})`);
  const { data, errors } = await res.json();
  if (errors?.length) throw new Error(errors[0].message);
  return data;
}

export async function listProducts() {
  const data = await shopQuery(`query Products {
    products(first: 50) {
      nodes {
        handle title
        featuredImage { url altText }
        priceRange { minVariantPrice { amount currencyCode } }
      }
    }
  }`);
  return data.products.nodes;
}

export async function getProduct(handle) {
  const data = await shopQuery(`query Product($handle: String!) {
    product(handle: $handle) {
      title descriptionHtml
      images(first: 10) { nodes { url altText } }
      options { name optionValues { name } }
      variants(first: 100) {
        nodes { id availableForSale price { amount currencyCode } selectedOptions { name value } }
      }
    }
  }`, { handle });
  return data.product;
}

// The cart lives in Shopify; this device keeps only its id, so it survives reloads.
const CART_KEY = 'prism_cart_id';
const CART_FIELDS = `
  id checkoutUrl totalQuantity
  cost { subtotalAmount { amount currencyCode } }
  lines(first: 100) {
    nodes {
      id quantity
      cost { totalAmount { amount currencyCode } }
      merchandise {
        ... on ProductVariant {
          id title
          image { url altText }
          product { title handle }
        }
      }
    }
  }`;

/**
 * Unwraps a cart mutation payload: throws the first user error, else returns the cart.
 * Warnings ride along on `cart.warnings`: Shopify trims a line to the stock it has and only warns.
 */
function cartFrom({ cart, userErrors, warnings }) {
  if (userErrors.length) throw new Error(userErrors[0].message);
  return { ...cart, warnings: warnings.map((w) => w.message) };
}

/** This device's cart, or null. Forgets an id Shopify no longer knows (expired or checked out). */
export async function getCart() {
  const id = localStorage.getItem(CART_KEY);
  if (!id) return null;
  const data = await shopQuery(`query Cart($id: ID!) { cart(id: $id) { ${CART_FIELDS} } }`, { id });
  if (!data.cart) localStorage.removeItem(CART_KEY);
  return data.cart;
}

export async function addToCart(variantId, quantity) {
  const lines = [{ merchandiseId: variantId, quantity }];
  const id = localStorage.getItem(CART_KEY);
  if (id) {
    try {
      const data = await shopQuery(`mutation Add($id: ID!, $lines: [CartLineInput!]!) {
        cartLinesAdd(cartId: $id, lines: $lines) { cart { ${CART_FIELDS} } userErrors { message } warnings { message } }
      }`, { id, lines });
      return cartFrom(data.cartLinesAdd);
    } catch (err) {
      // An expired or checked-out cart fails the add: getCart forgets it, then start a new cart.
      // Any other failure (sold out, too many) is the buyer's to see.
      if (await getCart()) throw err;
    }
  }
  const data = await shopQuery(`mutation Create($lines: [CartLineInput!]!) {
    cartCreate(input: { lines: $lines }) { cart { ${CART_FIELDS} } userErrors { message } warnings { message } }
  }`, { lines });
  const cart = cartFrom(data.cartCreate);
  localStorage.setItem(CART_KEY, cart.id);
  return cart;
}

export async function setLineQuantity(lineId, quantity) {
  const data = await shopQuery(`mutation Update($id: ID!, $lines: [CartLineUpdateInput!]!) {
    cartLinesUpdate(cartId: $id, lines: $lines) { cart { ${CART_FIELDS} } userErrors { message } warnings { message } }
  }`, { id: localStorage.getItem(CART_KEY), lines: [{ id: lineId, quantity }] });
  return cartFrom(data.cartLinesUpdate);
}

export async function removeLine(lineId) {
  const data = await shopQuery(`mutation Remove($id: ID!, $lineIds: [ID!]!) {
    cartLinesRemove(cartId: $id, lineIds: $lineIds) { cart { ${CART_FIELDS} } userErrors { message } warnings { message } }
  }`, { id: localStorage.getItem(CART_KEY), lineIds: [lineId] });
  return cartFrom(data.cartLinesRemove);
}

/** Variant whose options equal `chosen` ({ optionName: value }), or undefined. */
export function findVariant(variants, chosen) {
  return variants.find((v) => v.selectedOptions.every((o) => chosen[o.name] === o.value));
}

/**
 * Product descriptionHtml made safe to render: escape everything, then restore only bare
 * formatting tags. A tag with any attribute stays escaped, so no script, handler or link survives.
 */
export function safeDescriptionHtml(html) {
  return html
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    .replace(/&lt;(\/?)(p|ul|ol|li|strong|em|b|i|br)&gt;/g, '<$1$2>');
}

export function formatPrice({ amount, currencyCode }) {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: currencyCode }).format(Number(amount));
}
