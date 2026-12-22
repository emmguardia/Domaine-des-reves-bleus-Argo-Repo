import { describe, it, expect, vi, beforeEach } from 'vitest';

// Base et Stripe simulés en mémoire : on rejoue des attaques complètes sans rien contacter.
const h = vi.hoisted(() => ({ cart: [], orders: [], items: [], pis: {}, updates: [], created: [] }));
const PRODUCTS = {
  1: { id: 1, name: 'Savon', price: '5.00', weight_grams: 100, volumes: null, fragrances: '{"Lavande":1}' },
  2: { id: 2, name: 'Coffret', price: '200.00', weight_grams: 900, volumes: null, fragrances: null },
};

vi.mock('../config/database.js', () => {
  const query = vi.fn(async (sql, p = []) => {
    if (/FROM users/i.test(sql)) return [{ id: 1, role: 'user', first_name: 'A', last_name: 'B', email: 'a@b.fr' }];
    if (/FROM carts/i.test(sql)) return [{ id: 1, user_id: 1 }];
    if (/^\s*DELETE FROM cart_items/i.test(sql)) { h.cart = []; return { affectedRows: 1 }; }
    if (/^\s*INSERT INTO cart_items/i.test(sql)) {
      const [, item_id, name, price, quantity, image, volume, weight_grams, fragrance] = p;
      h.cart.push({ item_id, name, price, quantity, image, volume, weight_grams, fragrance });
      return { affectedRows: 1 };
    }
    if (/FROM cart_items/i.test(sql)) {
      const inner = !/LEFT JOIN products/i.test(sql);
      return h.cart.filter((c) => !inner || PRODUCTS[c.item_id]).map((c) => {
        const price = PRODUCTS[c.item_id]?.price ?? c.price;
        return { ...c, price, unit_price: price };
      });
    }
    if (/FROM products/i.test(sql)) return p.map((id) => PRODUCTS[id]).filter(Boolean);
    if (/^\s*INSERT INTO orders/i.test(sql)) { h.orders.push(p); return { insertId: h.orders.length }; }
    if (/^\s*INSERT INTO order_items/i.test(sql)) { h.items.push(p); return { insertId: 1 }; }
    return /^\s*SELECT/i.test(sql) ? [] : { affectedRows: 1, insertId: 1 };
  });
  return { default: { end: vi.fn() }, query, transaction: vi.fn(async (cb) => cb({ query })) };
});
vi.mock('../config/stripe.js', () => ({
  getStripe: () => ({
    paymentIntents: {
      create: async (o) => { h.created.push(o); return { id: 'pi_new', client_secret: 'cs', status: 'requires_payment_method', ...o }; },
      retrieve: async (id) => h.pis[id],
      update: async (id, o) => { h.updates.push([id, o]); return {}; },
      cancel: async () => ({}),
    },
  }),
}));
const mail = vi.hoisted(() => vi.fn(async () => ({ success: true })));
vi.mock('../utils/email.js', async (orig) => ({
  ...(await orig()), sendOrderConfirmationEmail: mail, sendNewOrderNotificationEmail: mail,
}));

import request from 'supertest';
import app from '../server.js';
import { generateToken } from '../utils/jwt.js';

const post = (url, body) => request(app).post(url).set('Authorization', `Bearer ${generateToken(1)}`).send(body);
const line = (id, extra = {}) => ({ id, name: 'x', price: 1, quantity: 1, ...extra });
const row = (item_id, quantity = 1) => ({ item_id, name: 'x', price: '0.01', quantity, weight_grams: 100 });
const paid = (extra = {}) => ({ id: 'pi_1', status: 'succeeded', amount: 500, currency: 'eur', metadata: { userId: '1' }, ...extra });
const ship = { firstName: 'A', lastName: 'B', email: 'a@b.fr', phone: '0600000000', address: '1 rue X' };

beforeEach(() => { Object.assign(h, { cart: [], orders: [], items: [], pis: {}, updates: [], created: [] }); mail.mockClear(); });

describe('prix imposé par le client', () => {
  it('ignore un produit inexistant envoyé avec un prix choisi', async () => {
    const res = await post('/api/cart', { items: [line(999999, { name: 'Coffret', price: 0.01 }), line(1)] });
    expect(res.status).toBe(200);
    expect(h.cart.map((c) => c.item_id)).toEqual([1]);
  });

  it('reprend nom, prix et poids du catalogue', async () => {
    await post('/api/cart', { items: [line(1, { name: 'Coffret géant', price: 0.01, weightGrams: 1, fragrance: 'Lavande' })] });
    expect(h.cart[0]).toMatchObject({ name: 'Savon - Lavande', price: '5.00', weight_grams: 100, fragrance: 'Lavande' });
  });

  it('refuse de payer un ancien panier dont le produit n’existe pas', async () => {
    h.cart = [row(999999)];
    const res = await post('/api/payment/checkout/init', { pickupLocation: 'Arnas' });
    expect(res.status).toBe(400);
    expect(h.created).toHaveLength(0);
  });
});

describe('panier échangé après paiement (create-order)', () => {
  it('refuse une commande à 200 € payée 5 €', async () => {
    h.pis.pi_1 = paid();
    h.cart = [row(2)];
    const res = await post('/api/payment/create-order', { paymentIntentId: 'pi_1' });
    expect(res.status).toBe(409);
    expect(h.orders).toHaveLength(0);
  });

  it('refuse un paiement dans une autre devise', async () => {
    h.pis.pi_1 = paid({ currency: 'usd' });
    h.cart = [row(1)];
    expect((await post('/api/payment/create-order', { paymentIntentId: 'pi_1' })).status).toBe(409);
    expect(h.orders).toHaveLength(0);
  });

  it('refuse des frais de port négatifs qui compenseraient l’écart', async () => {
    h.pis.pi_1 = paid({ metadata: { userId: '1', shippingCost: '-195' } });
    h.cart = [row(2)];
    expect((await post('/api/payment/create-order', { paymentIntentId: 'pi_1' })).status).toBe(409);
  });

  it('crée la commande quand le montant payé correspond', async () => {
    h.pis.pi_1 = paid({ amount: 1225, metadata: { userId: '1', shippingCost: '7.25' } });
    h.cart = [row(1)];
    const res = await post('/api/payment/create-order', { paymentIntentId: 'pi_1' });
    expect(res.status).toBe(200);
    expect(h.orders).toHaveLength(1);
  });
});

describe('frais de port', () => {
  it('ne laisse pas le client mettre les frais de port à 0', async () => {
    h.cart = [row(1)];
    const res = await post('/api/payment/checkout/init', { shippingInfo: ship, shippingCost: 0 });
    expect(res.status).toBe(200);
    expect(h.created[0].amount).toBeGreaterThan(500);
  });

  it('retrait sur place : aucun frais', async () => {
    h.cart = [row(1)];
    await post('/api/payment/checkout/init', { pickupLocation: 'Arnas' });
    expect(h.created[0].amount).toBe(500);
  });
});

describe('routes ouvertes', () => {
  it('n’envoie pas d’email de commande pour un inconnu', async () => {
    const res = await request(app).post('/api/email/order-confirmation').send({
      email: 'victime@example.com', firstName: 'A', lastName: 'B', orderNumber: '1', orderDate: 'x',
      items: [{ name: 'Cliquez ici' }], totalAmount: 1, shippingCost: 0, shippingAddress: 'x',
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(mail).not.toHaveBeenCalled();
  });

  it('ne modifie pas le paiement d’un autre client', async () => {
    h.pis.pi_2 = paid({ id: 'pi_2', metadata: { userId: '2' } });
    await post('/api/payment/save-shipping', { paymentIntentId: 'pi_2', shippingInfo: ship });
    expect(h.updates).toHaveLength(0);
  });

  it('ne donne pas le statut du paiement d’un autre client', async () => {
    h.pis.pi_2 = paid({ id: 'pi_2', metadata: { userId: '2' } });
    const res = await request(app).get('/api/payment/get-payment-status?payment_intent=pi_2')
      .set('Authorization', `Bearer ${generateToken(1)}`);
    expect(res.status).toBe(403);
  });
});
