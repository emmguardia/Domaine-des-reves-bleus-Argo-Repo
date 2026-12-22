import express from 'express';
import { 
  sendNewContactNotificationEmail, 
  sendContactConfirmationEmail
} from '../utils/email.js';
import { publicRateLimiter } from '../config/security.js';
import { body, handleValidationErrors } from '../middleware/validation.js';

const router = express.Router();

/**
 * Un nom qui contient un lien ou une adresse sert à faire passer du spam dans
 * l'accusé de réception, envoyé à une adresse que n'importe qui peut saisir.
 */
const isPlainName = (name) => typeof name === 'string' && name.length <= 100
  && !/[/:<>@\r\n]|\.\p{L}{2,}(\s|$)/u.test(name);

/**
 * POST /api/email/contact
 * Envoie un email de contact (publique mais rate-limited)
 */
router.post('/contact', publicRateLimiter, [
  body('firstName').trim().notEmpty().withMessage('Le prénom est requis'),
  body('lastName').trim().notEmpty().withMessage('Le nom est requis'),
  body('email').trim().isEmail().withMessage('Email invalide').normalizeEmail(),
  body('message').trim().notEmpty().withMessage('Le message est requis'),
  body('phone').optional().trim(),
  body('subject').optional().trim(),
  handleValidationErrors
], async (req, res) => {
  try {
    const { firstName, lastName, email, message, phone, subject } = req.body;
    const clientIP = req.ip || req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';

    console.log(`📧 [EMAIL-CONTACT] Nouveau message de ${firstName} ${lastName} (${email}) - IP: ${clientIP}`);

    // Envoyer l'email de notification à l'admin
    const adminEmail = process.env.ADMIN_EMAIL || 'domainedesrevesbleus@gmail.com';
    const adminResult = await sendNewContactNotificationEmail(adminEmail, {
      firstName,
      lastName,
      from_name: `${firstName} ${lastName}`,
      from_email: email,
      email: email,
      phone: phone || null,
      subject: subject || 'Nouveau message de contact',
      message: message
    });

    if (!adminResult.success) {
      console.error('❌ [EMAIL-CONTACT] Erreur lors de l\'envoi à l\'admin:', adminResult.error);
    }

    // Envoyer l'email de confirmation à l'utilisateur
    const userResult = isPlainName(firstName) && isPlainName(lastName)
      ? await sendContactConfirmationEmail(email, { firstName, lastName })
      : { success: false, error: 'nom suspect, accusé de réception non envoyé' };

    if (!userResult.success) {
      console.error('❌ [EMAIL-CONTACT] Erreur lors de l\'envoi de confirmation:', userResult.error);
    }

    res.json({
      success: true,
      message: 'Votre message a été envoyé avec succès !'
    });
  } catch (error) {
    console.error('❌ [EMAIL-CONTACT] Erreur:', error);
    res.status(500).json({
      error: 'Erreur serveur',
      detail: 'Erreur lors de l\'envoi du message'
    });
  }
});

export default router;
