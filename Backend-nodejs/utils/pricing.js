/**
 * Prix et frais de port calculés côté serveur.
 * Le navigateur ne décide jamais d'un montant : il n'envoie que des produits et des quantités.
 */

// Grille La Poste — doit rester identique à SHIPPING_TARIFFS (Frontend/src/services/shippingService.ts).
const TARIFFS = [
  [0.25, 5.25], [0.5, 7.35], [0.75, 8.65], [1, 9.40], [2, 10.70],
  [5, 16.60], [10, 24.20], [15, 30.55], [30, 37.85],
];
const MAX_SHIPPING = 50;

const toCents = (euros) => Math.round(parseFloat(euros) * 100);

export function shippingEuros(items) {
  const kg = items.reduce((g, i) => g + (Number(i.weight_grams) || 100) * Number(i.quantity), 0) / 1000;
  const tariff = TARIFFS.find(([max]) => kg <= max);
  return Math.min(MAX_SHIPPING, tariff ? tariff[1] : Math.ceil(kg / 30) * 37.85);
}

export function subtotalCents(items) {
  return items.reduce((sum, i) => sum + toCents(i.unit_price ?? i.price) * Number(i.quantity), 0);
}

/** Vrai si le paiement Stripe couvre exactement ce panier (± 1 centime d'arrondi). */
export function paymentMatchesCart(paymentIntent, items) {
  const shipping = toCents(paymentIntent.metadata?.shippingCost || 0);
  return paymentIntent.currency === 'eur'
    && shipping >= 0
    && Math.abs(paymentIntent.amount - subtotalCents(items) - shipping) <= 1;
}

/** Noms des articles demandés au-delà du stock (un stock non renseigné n'est pas contrôlé). */
export function outOfStock(items) {
  const wanted = new Map();
  for (const i of items) wanted.set(String(i.item_id), (wanted.get(String(i.item_id)) || 0) + Number(i.quantity));
  return [...new Set(items
    .filter(i => i.stock != null && wanted.get(String(i.item_id)) > Number(i.stock))
    .map(i => i.name))];
}

const parseOptions = (value) => {
  try {
    return (typeof value === 'string' ? JSON.parse(value) : value) || {};
  } catch {
    return {};
  }
};

/** Ligne de panier reconstruite depuis le catalogue : seuls quantité et options viennent du client. */
export function cartLine(product, item) {
  const has = (options, key) => typeof key === 'string' && Object.hasOwn(parseOptions(options), key);
  const volume = has(product.volumes, item.volume) ? item.volume : null;
  const fragrance = has(product.fragrances, item.fragrance) ? item.fragrance : null;
  const suffix = fragrance ? ` - ${fragrance}` : volume ? ` (${volume})` : '';
  return {
    name: `${product.name}${suffix}`,
    price: product.price,
    volume,
    fragrance,
    weightGrams: (product.weight_grams || 100) * (volume === '1L' ? 4 : 1),
  };
}
