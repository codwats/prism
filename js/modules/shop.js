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
        handle title description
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
      title description
      images(first: 10) { nodes { url altText } }
      options { name optionValues { name } }
      variants(first: 100) {
        nodes { id availableForSale price { amount currencyCode } selectedOptions { name value } }
      }
    }
  }`, { handle });
  return data.product;
}

/** Creates a one-line cart and returns Shopify's hosted checkout URL. */
export async function checkoutUrlFor(variantId, quantity) {
  const data = await shopQuery(`mutation Buy($lines: [CartLineInput!]!) {
    cartCreate(input: { lines: $lines }) {
      cart { checkoutUrl }
      userErrors { message }
    }
  }`, { lines: [{ merchandiseId: variantId, quantity }] });
  const { cart, userErrors } = data.cartCreate;
  if (userErrors.length) throw new Error(userErrors[0].message);
  return cart.checkoutUrl;
}

/** Variant whose options equal `chosen` ({ optionName: value }), or undefined. */
export function findVariant(variants, chosen) {
  return variants.find((v) => v.selectedOptions.every((o) => chosen[o.name] === o.value));
}

export function formatPrice({ amount, currencyCode }) {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: currencyCode }).format(Number(amount));
}
