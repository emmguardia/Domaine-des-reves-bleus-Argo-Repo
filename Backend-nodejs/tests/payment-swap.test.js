import { describe, it, expect, vi, beforeEach } from 'vitest';
const h = vi.hoisted(() => ({ cart: [], orders: [], items: [], pis: {}, event: null }));
const P = { 1: { id: 1, name: 'Peigne', price: '7.50', weight_grams: 90, stock: 14 }, 2: { id: 2, name: 'Coat prince', price: '35.50', weight_grams: 115, stock: 6 } };
vi.mock('../config/database.js', () => {
  const query = vi.fn(async (sql, p = []) => {
    if (/FROM users/i.test(sql)) return [{ id: 1, role: 'user', first_name: 'A', last_name: 'B', email: 'a@b.fr' }];
    if (/FROM carts/i.test(sql)) return [{ id: 1, user_id: 1 }];
    if (/^\s*DELETE FROM cart_items/i.test(sql)) { h.cart = []; return { affectedRows: 1 }; }
    if (/^\s*INSERT INTO cart_items/i.test(sql)) { h.cart.push({ item_id: p[1], name: p[2], quantity: p[4], weight_grams: p[7] }); return { affectedRows: 1 }; }
    if (/FROM cart_items/i.test(sql)) return h.cart.map(c => ({ ...c, price: P[c.item_id].price, unit_price: P[c.item_id].price, stock: P[c.item_id].stock }));
    if (/FROM order_items/i.test(sql)) return h.items.filter(i => i.order_id === p[0]);
    if (/FROM products/i.test(sql)) return p.map(id => P[id]).filter(Boolean);
    if (/^\s*INSERT INTO orders/i.test(sql)) {
      const m = sql.match(/\?, '(\w+)', '(\w+)', NOW/);
      h.orders.push({ id: h.orders.length + 1, user_id: p[0], payment_intent_id: p[1], total_amount: p[2], shipping_cost: p[3], shipping_address: p[4], status: m[1], payment_status: m[2] });
      return { insertId: h.orders.length };
    }
    if (/^\s*INSERT INTO order_items/i.test(sql)) { h.items.push({ order_id: p[0], product_id: p[1], name: p[2], price: p[3], quantity: p[4] }); return {}; }
    if (/^\s*UPDATE orders SET status = 'paid'/i.test(sql)) {
      const o = h.orders.find(x => x.id === p[0]);
      if (!o || !['pending', 'failed', 'cancelled'].includes(o.status) || o.payment_status === 'succeeded') return { affectedRows: 0 };
      o.status = 'paid'; o.payment_status = 'succeeded'; return { affectedRows: 1 };
    }
    if (/FROM orders WHERE payment_intent_id/i.test(sql)) return h.orders.filter(o => o.payment_intent_id === p[0]);
    return /^\s*SELECT/i.test(sql) ? [] : { affectedRows: 1, insertId: 1 };
  });
  return { default: { end: vi.fn() }, query, transaction: vi.fn(async cb => cb({ query })) };
});
vi.mock('../config/stripe.js', () => ({ getStripe: () => ({
  webhooks: { constructEvent: () => h.event },
  paymentIntents: {
    create: async o => (h.pis.pi_a = { id: 'pi_a', client_secret: 'cs', status: 'requires_payment_method', ...o }),
    retrieve: async id => h.pis[id], update: async () => ({}), cancel: async () => ({}) } }) }));
vi.mock('../utils/email.js', async o => ({ ...(await o()), sendOrderConfirmationEmail: async () => ({}), sendNewOrderNotificationEmail: async () => ({}) }));
import request from 'supertest';
import app from '../server.js';
import { generateToken } from '../utils/jwt.js';
const T = generateToken(1);
const post = (u, b, t = T) => request(app).post(u).set('Authorization', `Bearer ${t}`).send(b);
const L = (id, quantity) => ({ id, name: 'x', price: 1, quantity });
beforeEach(() => { Object.assign(h, { cart: [], orders: [], items: [], pis: {} }); process.env.STRIPE_WEBHOOK_SECRET = 'w'; process.env.STRIPE_SECRET_KEY = 'k'; });

async function swap(confirm) {
  await post('/api/cart', { items: [L(1, 1)] });
  await post('/api/payment/create-payment-intent', { amount: 750, pickupLocation: 'Arnas' });
  await post('/api/cart', { items: [L(2, 6)] });
  await post('/api/payment/record-failed', { paymentIntentId: 'pi_a' });
  h.pis.pi_a.status = 'succeeded';
  await confirm();
}
describe('commande et paiement', () => {
  it('payer un peigne et recevoir 6 coat prince (page de retour)', async () => {
    await swap(() => post('/api/payment/confirm-order', { paymentIntentId: 'pi_a' }));
    expect(h.orders.some(o => o.status === 'paid')).toBe(false);
  });
  it('idem par le webhook', async () => {
    await swap(() => { h.event = { id: 'e', type: 'payment_intent.succeeded', data: { object: h.pis.pi_a } }; return request(app).post('/api/webhook').set('stripe-signature', 's').set('Content-Type', 'application/json').send('{}'); });
    expect(h.orders.some(o => o.status === 'paid')).toBe(false);
  });
  it('commander plus que le stock', async () => {
    await post('/api/cart', { items: [L(2, 500)] });
    const r = await post('/api/payment/checkout/init', { pickupLocation: 'Arnas' });
    expect(r.status).toBe(409);
  });
  it('lien de mot de passe oublié utilisé comme session', async () => {
    const r = await request(app).get('/api/user').set('Authorization', `Bearer ${generateToken(1, false, { type: 'password-reset', resetToken: 'x' })}`);
    expect(r.status).toBe(401);
  });
  it.each(['create-order', 'record-failed'])('%s ne donne pas le numéro de commande d’un autre client', async (route) => {
    h.orders.push({ id: 42, user_id: 2, payment_intent_id: 'pi_b', status: 'pending', payment_status: 'pending' });
    const r = await post(`/api/payment/${route}`, { paymentIntentId: 'pi_b' });
    expect(r.status).toBe(403);
    expect(r.body.orderId).toBeUndefined();
    h.orders[0].user_id = 1;
    expect((await post(`/api/payment/${route}`, { paymentIntentId: 'pi_b' })).body.orderId).toBe(42);
  });
  it('le parcours normal passe', async () => {
    await post('/api/cart', { items: [L(1, 2)] });
    const i = await post('/api/payment/checkout/init', { pickupLocation: 'Arnas' });
    expect(i.status).toBe(200);
    h.pis.pi_a.status = 'succeeded';
    const r = await post('/api/payment/confirm-order', { paymentIntentId: 'pi_a' });
    expect(r.status).toBe(200); expect(h.orders[0].status).toBe('paid');
  });
});
describe('IP derrière Cloudflare', () => {
  it('trois erreurs admin d’un visiteur ne bloquent pas les autres', async () => {
    const go = ip => request(app).post('/api/admin/login').set('CF-Connecting-IP', ip).send({ username: 'x', password: 'y' });
    for (let i = 0; i < 4; i++) await go('203.0.113.5');
    expect([403, 429]).toContain((await go('203.0.113.5')).status);
    expect((await go('203.0.113.6')).status).toBe(401);
  });
});
