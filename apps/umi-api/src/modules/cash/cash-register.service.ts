import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { QrService } from '../../shared/auth/qr.service';
import type { RegisterMemberRequest } from '@umi/contract';
import { CashRegisterRepository } from './cash-register.repository';
import { CustomerSessionService } from './customer-session.service';

/** generateCardNumber — ported verbatim from umi-cash qr.ts (default prefix LYL). */
function generateCardNumber(prefix: string | null | undefined): string {
  const p = prefix || 'LYL';
  const num = Math.floor(Math.random() * 9_000_000_000) + 1_000_000_000; // 10 digits
  return `${p}-${num}`;
}

export type RegisterInput = RegisterMemberRequest;

/**
 * The public registration answer.
 *
 * When `CASH_REGISTRATION_REQUIRE_PHONE_PROOF === 'true'`, it carries no
 * credential and no customer identifier and returns the same body for a new
 * phone and a known phone.
 *
 * By default (`false` until OTP/WhatsApp proof ships), it restores immediate
 * customer session issuance for new registrations and 409 returning-customer
 * session re-issue so live cafés keep working.
 */
export type RegisterResult =
  | {
      verificationRequired: true;
      message: string;
    }
  | {
      alreadyRegistered: true;
      error: string;
      accessToken: string;
      user: { id: string; name: string | null; role: 'CUSTOMER' };
    }
  | {
      alreadyRegistered: false;
      userId: string;
      cardId: string;
      cardNumber: string;
      accessToken: string;
      user: { id: string; name: string; role: 'CUSTOMER' };
      message: string;
    };

/**
 * The authenticated staff registration answer.
 *
 * A staff member with `customer.create` may enrol a member at the counter. The
 * answer carries the card so the dashboard dialog can show the number. It never
 * carries a CUSTOMER token: registration is not proof, even when a staff member
 * performs it.
 */
export interface StaffRegisterResult {
  alreadyRegistered: boolean;
  customerId: string;
  cardId: string;
  cardNumber: string;
  name: string;
  message: string;
}

/**
 * Customer self-registration.
 *
 * Gated behind `CASH_REGISTRATION_REQUIRE_PHONE_PROOF === 'true'` (default
 * `false`). When enabled, resolves the customer, mints a loyalty card when the
 * customer has none, and returns a proof-required answer with no session.
 * When disabled (default until OTP ships), mints a CUSTOMER access session for
 * new registrations and re-issues a session on returning phones with an active
 * card so the controller can answer HTTP 409 without stripping `accessToken`.
 */
@Injectable()
export class CashRegisterService {
  constructor(
    private readonly repo: CashRegisterRepository,
    private readonly session: CustomerSessionService,
    private readonly qr: QrService,
  ) {}

  async register(
    merchantId: string,
    merchantName: string,
    input: RegisterInput,
    _userAgent: string | null,
  ): Promise<RegisterResult> {
    const cfg = await this.repo.merchantConfig(merchantId);
    if (!cfg) throw new NotFoundException({ error: 'Merchant no encontrado' });
    if (!cfg.selfRegistration) {
      throw new ForbiddenException({ error: 'El registro no está disponible' });
    }
    if (!cfg.loyaltyConfigured) {
      throw new HttpException({ error: 'Programa de lealtad no configurado' }, 500);
    }

    const normalized = await this.repo.normalizePhone(input.phone);
    if (!normalized) {
      throw new BadRequestException({ error: 'Número de teléfono no válido' });
    }

    const requirePhoneProof = process.env.CASH_REGISTRATION_REQUIRE_PHONE_PROOF === 'true';
    const existing = await this.repo.findExisting(merchantId, normalized);
    if (existing) {
      if (requirePhoneProof) {
        // The caller supplied no proof of ownership. Create a card only when the
        // customer has none, and never rewrite the existing profile from this
        // unauthenticated request.
        if (!existing.hasCard) {
          await this.createCard(merchantId, existing.personId, cfg.cardPrefix);
        }
        return this.verificationRequired(merchantName);
      }
      if (existing.hasCard) {
        const { accessToken } = await this.session.createSession(
          existing.personId,
          'CUSTOMER',
          merchantId,
        );
        // Already registered: return the existing customer session directly so the
        // controller sends HTTP 409 without AllExceptionsFilter stripping accessToken.
        return {
          alreadyRegistered: true,
          error: 'Este teléfono ya está registrado',
          accessToken,
          user: { id: existing.personId, name: existing.displayName, role: 'CUSTOMER' },
        };
      }
    }

    const personId = await this.repo.resolveContact(merchantId, input.phone, input.name);
    await this.repo.updatePerson(personId, input.name, input.birthDate);
    const created = await this.createCard(merchantId, personId, cfg.cardPrefix);
    if (requirePhoneProof) {
      return this.verificationRequired(merchantName);
    }

    const { accessToken } = await this.session.createSession(personId, 'CUSTOMER', merchantId);
    return {
      alreadyRegistered: false,
      userId: personId,
      cardId: created.cardId,
      cardNumber: created.cardNumber,
      accessToken,
      user: { id: personId, name: input.name, role: 'CUSTOMER' },
      message: `¡Bienvenido a ${merchantName}!`,
    };
  }

  private verificationRequired(merchantName: string): RegisterResult {
    return {
      verificationRequired: true,
      message: `Solicitud recibida. Verifica tu teléfono para usar tu tarjeta en ${merchantName}.`,
    };
  }

  /**
   * Authenticated staff enrolment. The caller holds `customer.create`.
   *
   * Self-registration being off does not block the counter: the setting governs
   * the public form, not the staff dialog. The profile of an existing customer is
   * not rewritten, and no customer session is minted.
   */
  async registerStaff(
    merchantId: string,
    merchantName: string,
    input: RegisterInput,
  ): Promise<StaffRegisterResult> {
    const cfg = await this.repo.merchantConfig(merchantId);
    if (!cfg) throw new NotFoundException({ error: 'Merchant no encontrado' });
    if (!cfg.loyaltyConfigured) {
      throw new HttpException({ error: 'Programa de lealtad no configurado' }, 500);
    }

    const normalized = await this.repo.normalizePhone(input.phone);
    if (!normalized) {
      throw new BadRequestException({ error: 'Número de teléfono no válido' });
    }

    const existing = await this.repo.findExisting(merchantId, normalized);
    if (existing) {
      const card =
        existing.cardId && existing.cardNumber
          ? { cardId: existing.cardId, cardNumber: existing.cardNumber }
          : await this.createCard(merchantId, existing.personId, cfg.cardPrefix);
      return {
        alreadyRegistered: true,
        customerId: existing.personId,
        cardId: card.cardId,
        cardNumber: card.cardNumber,
        name: existing.displayName ?? input.name,
        message: 'Este teléfono ya está registrado',
      };
    }

    const personId = await this.repo.resolveContact(merchantId, input.phone, input.name);
    await this.repo.updatePerson(personId, input.name, input.birthDate);
    const card = await this.createCard(merchantId, personId, cfg.cardPrefix);
    return {
      alreadyRegistered: false,
      customerId: personId,
      cardId: card.cardId,
      cardNumber: card.cardNumber,
      name: input.name,
      message: `¡Bienvenido a ${merchantName}!`,
    };
  }

  private async createCard(
    merchantId: string,
    personId: string,
    cardPrefix: string | null,
  ): Promise<{ cardId: string; cardNumber: string }> {
    let created: { cardId: string; cardNumber: string } | null = null;
    for (let attempt = 0; attempt < 5 && !created; attempt++) {
      try {
        created = await this.repo.createCard({
          merchantId,
          personId,
          cardNumber: generateCardNumber(cardPrefix),
          qrToken: this.qr.generateRandomToken(),
        });
      } catch (err) {
        if ((err as { code?: string })?.code === '23505') continue; // card_number collision
        throw err;
      }
    }
    if (!created) throw new HttpException({ error: 'Error al registrar' }, 500);
    return created;
  }
}
