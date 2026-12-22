import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_x';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test';
  return { order: null, stock: 10, cartCleared: 0, fail: false, mail: vi.fn(async () => ({ success: true })) };
});


vi.mock('../config/database.js', () => {
  const query = vi.fn(async (sql, p = []) => {
    if (h.fail) throw new Error('base indisponible');
    if (/FROM orders/i.test(sql)) return h.order ? [{ ...h.order }] : [];
    if (/UPDATE orders/i.test(sql)) {
      if (h.order.payment_status === 'succeeded' || !['pending', 'failed', 'cancelled'].includes(h.order.status)) return { affectedRows: 0 };
      Object.assign(h.order, { status: 'paid', payment_status: 'succeeded' });
      return { affectedRows: 1 };
    }
    if (/FROM order_items/i.test(sql)) return [{ product_id: 1, quantity: 2, name: 'Savon', price: '5.00', image: '' }];
    if (/UPDATE products/i.test(sql)) { h.stock -= p[0]; return { affectedRows: 1 }; }
    if (/FROM carts/i.test(sql)) return [{ id: 1 }];
    if (/DELETE FROM cart_items/i.test(sql)) { h.cartCleared += 1; return {}; }
    if (/FROM users/i.test(sql)) return [{ id: 1, first_name: 'A', last_name: 'B', email: 'a@b.fr' }];
    return [];
  });
  return { default: { end: vi.fn() }, query, transaction: async (cb) => cb({ query }) };
});
vi.mock('../utils/email.js', async (orig) => ({
  ...(await orig()), sendOrderConfirmationEmail: h.mail, sendNewOrderNotificationEmail: h.mail,
}));

import request from 'supertest';
import app from '../server.js';
import { getStripe } from '../config/stripe.js';

// Vraie signature Stripe, vérifiée par le vrai SDK (aucun appel réseau).
const send = (secret = 'whsec_test') => {
  const payload = JSON.stringify({
    id: 'evt_1', object: 'event', type: 'payment_intent.succeeded',
    data: { object: { id: 'pi_1', status: 'succeeded', amount: 1000, currency: 'eur', metadata: { userId: '1' } } },
  }, null, 2);
  const signature = getStripe().webhooks.generateTestHeaderString({ payload, secret });
  return request(app).post('/api/webhook').set('stripe-signature', signature).set('Content-Type', 'application/json').send(payload);
};

beforeEach(() => {
  h.order = { id: 7, user_id: 1, status: 'pending', payment_status: 'pending', shipping_address: '{}' };
  Object.assign(h, { stock: 10, cartCleared: 0, fail: false });
  h.mail.mockClear();
});

describe('webhook Stripe', () => {
  it('passe la commande en payée même si le client a fermé la page', async () => {
    expect((await send()).status).toBe(200);
    expect(h.order).toMatchObject({ status: 'paid', payment_status: 'succeeded' });
    expect(h.stock).toBe(8);
    expect(h.cartCleared).toBe(1);
    await vi.waitFor(() => expect(h.mail).toHaveBeenCalledTimes(2));
  });

  it('ne traite qu’une fois un message envoyé deux fois', async () => {
    await send();
    expect((await send()).status).toBe(200);
    expect(h.stock).toBe(8);
  });

  it('récupère une commande payée après un premier refus de carte', async () => {
    h.order.status = 'failed';
    await send();
    expect(h.order.status).toBe('paid');
  });

  it('ne touche pas une commande déjà en préparation', async () => {
    Object.assign(h.order, { status: 'preparing', payment_status: 'succeeded' });
    await send();
    expect(h.order.status).toBe('preparing');
  });

  it('refuse une fausse signature', async () => {
    expect((await send('whsec_pirate')).status).toBe(400);
    expect(h.order.status).toBe('pending');
  });

  it('répond 500 en cas de panne pour que Stripe réessaie', async () => {
    h.fail = true;
    expect((await send()).status).toBe(500);
  });
});
