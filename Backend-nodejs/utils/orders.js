import { query, transaction } from '../config/database.js';
import logger from '../config/logger.js';
import { sendOrderConfirmationEmail, sendNewOrderNotificationEmail } from './email.js';
import { paymentMatchesCart } from './pricing.js';

const parseAddress = (raw) => {
  if (typeof raw !== 'string') return raw || {}; // colonne JSON : déjà un objet
  try { return JSON.parse(raw); } catch { return {}; }
};

/**
 * Passe en « payée » une commande dont Stripe a confirmé le paiement : stock, panier, emails.
 * Appelée par la page de retour ET par le webhook ; seul le premier des deux agit.
 * Une commande annulée ou en échec est reprise aussi : le client a bien été débité.
 *
 * @returns {Promise<boolean>} false si la commande était déjà traitée
 * @throws statusCode 409 si le montant payé ne couvre pas les articles de la commande
 */
export async function confirmPaidOrder(order, paymentIntent) {
  let confirmed = false;
  await transaction(async (conn) => {
    // Les articles de la commande doivent être exactement ceux qui ont été payés.
    const items = await conn.query(
      'SELECT product_id, quantity, price FROM order_items WHERE order_id = ?',
      [order.id]
    );
    if (!paymentMatchesCart(paymentIntent, items || [])) {
      logger.error({ pi: paymentIntent.id, orderId: order.id, amount: paymentIntent.amount },
        '[ORDER] Le montant payé ne correspond pas à la commande — à vérifier à la main');
      throw Object.assign(new Error('Le montant payé ne correspond pas à la commande'), { statusCode: 409 });
    }

    const upd = await conn.query(
      `UPDATE orders SET status = 'paid', payment_status = 'succeeded', updated_at = NOW()
       WHERE id = ? AND status IN ('pending', 'failed', 'cancelled')
         AND (payment_status IS NULL OR payment_status <> 'succeeded')`,
      [order.id]
    );
    if (upd.affectedRows === 0) return;
    confirmed = true;

    for (const it of items) {
      if (it.product_id == null) continue;
      await conn.query(
        'UPDATE products SET stock = stock - ?, updated_at = NOW() WHERE id = ?',
        [Number(it.quantity), Number(it.product_id)]
      );
    }
  });
  if (!confirmed) return false;

  // La commande est payée : la suite ne doit plus faire échouer la requête.
  try {
    const carts = await query('SELECT id FROM carts WHERE user_id = ?', [order.user_id]);
    if (carts?.length) await query('DELETE FROM cart_items WHERE cart_id = ?', [carts[0].id]);
  } catch (err) {
    logger.error({ err, orderId: order.id }, '[ORDER] Panier non vidé');
  }
  sendOrderEmails(order, paymentIntent)
    .catch(err => logger.error({ err, orderId: order.id }, '[ORDER] Emails non envoyés'));
  return true;
}

async function sendOrderEmails(order, paymentIntent) {
  const items = await query(
    `SELECT oi.name, COALESCE(p.price, oi.price) as price, oi.quantity,
            COALESCE(NULLIF(oi.image,''), p.image) as image
     FROM order_items oi
     LEFT JOIN products p ON p.id = oi.product_id
     WHERE oi.order_id = ?`,
    [order.id]
  );
  const [user] = await query('SELECT first_name, last_name, email, phone FROM users WHERE id = ?', [order.user_id]);
  if (!user) return;

  const common = {
    orderNumber: paymentIntent.id,
    items: items.map(i => ({ name: i.name, price: parseFloat(i.price), quantity: i.quantity, image: i.image })),
    totalAmount: paymentIntent.amount / 100,
    shippingCost: parseFloat(paymentIntent.metadata?.shippingCost || '0'),
    shippingAddress: parseAddress(order.shipping_address),
  };
  await sendOrderConfirmationEmail(user.email, {
    ...common, firstName: user.first_name, lastName: user.last_name, orderDate: new Date().toISOString(),
  });
  await sendNewOrderNotificationEmail({
    ...common,
    customerName: `${user.first_name} ${user.last_name}`,
    customerEmail: user.email,
    customerPhone: user.phone,
    paymentMethod: 'Stripe',
  });
}
