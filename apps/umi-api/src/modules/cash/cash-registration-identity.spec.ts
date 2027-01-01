import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CashRegisterService } from './cash-register.service';
import { CashCustomerController } from './cash-customer.controller';

/**
 * Synthetic verification of the public-registration phone proof gate
 * (`CASH_REGISTRATION_REQUIRE_PHONE_PROOF`).
 *
 * - When `CASH_REGISTRATION_REQUIRE_PHONE_PROOF === 'true'`, registration never
 *   mints a session and never reveals whether the phone is already known (202).
 * - When unset or `'false'` (default until OTP ships), registration restores
 *   immediate session issuance (201) and returning-customer session re-issue (409).
 */

const INPUT = { name: 'Ana López', phone: '9991234567', birthDate: '1990-05-15' };
const VERIFICATION_MESSAGE =
  'Solicitud recibida. Verifica tu teléfono para usar tu tarjeta en Kala.';
const ORIGINAL_PHONE_PROOF = process.env.CASH_REGISTRATION_REQUIRE_PHONE_PROOF;

afterEach(() => {
  if (ORIGINAL_PHONE_PROOF === undefined) {
    delete process.env.CASH_REGISTRATION_REQUIRE_PHONE_PROOF;
  } else {
    process.env.CASH_REGISTRATION_REQUIRE_PHONE_PROOF = ORIGINAL_PHONE_PROOF;
  }
});

function harness(
  existing: {
    personId: string;
    displayName: string | null;
    hasCard: boolean;
    cardId: string | null;
    cardNumber: string | null;
  } | null,
) {
  const repo = {
    merchantConfig: vi.fn().mockResolvedValue({
      name: 'Kala',
      loyaltyConfigured: true,
      cardPrefix: null,
      selfRegistration: true,
    }),
    normalizePhone: vi.fn().mockResolvedValue('+5219991234567'),
    findExisting: vi.fn().mockResolvedValue(existing),
    resolveContact: vi.fn().mockResolvedValue('person-1'),
    updatePerson: vi.fn().mockResolvedValue(undefined),
    createCard: vi.fn().mockResolvedValue({ cardId: 'card-1', cardNumber: 'LYL-1234567890' }),
  };
  const session = {
    createSession: vi.fn().mockResolvedValue({ accessToken: 'acc', refreshToken: 'ref' }),
  };
  const qr = { generateRandomToken: vi.fn().mockReturnValue('qrtok') };
  const svc = new CashRegisterService(repo as never, session as never, qr as never);
  return { svc, repo, session };
}

describe('public Cash registration identity boundary (CASH_REGISTRATION_REQUIRE_PHONE_PROOF=true)', () => {
  beforeEach(() => {
    process.env.CASH_REGISTRATION_REQUIRE_PHONE_PROOF = 'true';
  });

  it('mints no session for an existing phone that already has a card', async () => {
    const h = harness({
      personId: 'p9',
      displayName: 'Existing',
      hasCard: true,
      cardId: 'card-9',
      cardNumber: 'LYL-9999999999',
    });
    const result = await h.svc.register('t1', 'Kala', INPUT, null);

    expect(result).toEqual({ verificationRequired: true, message: VERIFICATION_MESSAGE });
    expect(result).not.toHaveProperty('accessToken');
    expect(result).not.toHaveProperty('refreshToken');
    expect(result).not.toHaveProperty('user');
    expect(result).not.toHaveProperty('cardNumber');
    expect(h.session.createSession).not.toHaveBeenCalled();
    expect(h.repo.createCard).not.toHaveBeenCalled();
    expect(h.repo.updatePerson).not.toHaveBeenCalled();
  });

  it('does not overwrite an existing customer profile when the phone has no card', async () => {
    const h = harness({
      personId: 'p9',
      displayName: 'Existing',
      hasCard: false,
      cardId: null,
      cardNumber: null,
    });
    const result = await h.svc.register('t1', 'Kala', INPUT, null);

    expect(result).toEqual({ verificationRequired: true, message: VERIFICATION_MESSAGE });
    expect(h.session.createSession).not.toHaveBeenCalled();
    expect(h.repo.updatePerson).not.toHaveBeenCalled();
    expect(h.repo.createCard).toHaveBeenCalledTimes(1);
  });

  it('mints no session for a new phone', async () => {
    const h = harness(null);
    const result = await h.svc.register('t1', 'Kala', INPUT, null);

    expect(result).toEqual({ verificationRequired: true, message: VERIFICATION_MESSAGE });
    expect(result).not.toHaveProperty('accessToken');
    expect(h.session.createSession).not.toHaveBeenCalled();
    expect(h.repo.createCard).toHaveBeenCalledTimes(1);
    expect(h.repo.updatePerson).toHaveBeenCalledWith('person-1', INPUT.name, INPUT.birthDate);
  });

  it('returns one indistinguishable body for a new and an existing phone', async () => {
    const fresh = await harness(null).svc.register('t1', 'Kala', INPUT, null);
    const known = await harness({
      personId: 'p9',
      displayName: 'Existing',
      hasCard: true,
      cardId: 'card-9',
      cardNumber: 'LYL-9999999999',
    }).svc.register('t1', 'Kala', INPUT, null);
    expect(Object.keys(fresh).sort()).toEqual(Object.keys(known).sort());
    expect(fresh).toEqual(known);
  });
});

describe('public Cash registration legacy mode (flag unset/false)', () => {
  beforeEach(() => {
    delete process.env.CASH_REGISTRATION_REQUIRE_PHONE_PROOF;
  });

  it('issues a CUSTOMER session on new registration and returning phone with card', async () => {
    const freshH = harness(null);
    const fresh = await freshH.svc.register('t1', 'Kala', INPUT, null);
    expect(fresh).toMatchObject({
      alreadyRegistered: false,
      accessToken: 'acc',
      user: { id: 'person-1', name: INPUT.name, role: 'CUSTOMER' },
    });
    expect(freshH.session.createSession).toHaveBeenCalledWith('person-1', 'CUSTOMER', 't1');

    const knownH = harness({
      personId: 'p9',
      displayName: 'Existing',
      hasCard: true,
      cardId: 'card-9',
      cardNumber: 'LYL-9999999999',
    });
    const known = await knownH.svc.register('t1', 'Kala', INPUT, null);
    expect(known).toEqual({
      alreadyRegistered: true,
      error: 'Este teléfono ya está registrado',
      accessToken: 'acc',
      user: { id: 'p9', name: 'Existing', role: 'CUSTOMER' },
    });
    expect(knownH.session.createSession).toHaveBeenCalledWith('p9', 'CUSTOMER', 't1');
  });
});

describe('public Cash registration response', () => {
  it('answers 202 with the verification contract and no credential when phone proof is required', async () => {
    const register = {
      register: vi.fn().mockResolvedValue({
        verificationRequired: true,
        message: VERIFICATION_MESSAGE,
      }),
    };
    const controller = new CashCustomerController(
      register as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const reply = { status: vi.fn() };

    const body = await controller.registerCustomer(
      { merchantId: 'merchant', name: 'Kala' } as never,
      { name: 'Ana', phone: '9991234567', birthDate: '1990-05-15' },
      undefined,
      reply as never,
    );

    expect(body).toEqual({ verificationRequired: true, message: VERIFICATION_MESSAGE });
    expect(reply.status).toHaveBeenCalledWith(202);
  });
});
