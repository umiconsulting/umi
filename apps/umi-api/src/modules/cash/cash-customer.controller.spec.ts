import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { CashCustomerController } from './cash-customer.controller';

const PROOF_PAYLOAD = {
  verificationRequired: true,
  message: 'Solicitud recibida. Verifica tu teléfono para usar tu tarjeta en Test.',
};

describe('CashCustomerController.registerCustomer', () => {
  it('defaults HTTP status metadata to 201', () => {
    expect(
      Reflect.getMetadata(HTTP_CODE_METADATA, CashCustomerController.prototype.registerCustomer),
    ).toBe(201);
  });

  it('keeps the 201 payload and default status for a new customer when phone proof is off', async () => {
    const created = {
      userId: 'customer-2',
      cardId: 'card-2',
      cardNumber: 'EGR-1234567890',
      accessToken: 'new-access',
      user: { id: 'customer-2', name: 'Nuevo', role: 'CUSTOMER' as const },
      message: '¡Bienvenido a El Gran Ribera!',
    };
    const register = {
      register: vi.fn().mockResolvedValue({ alreadyRegistered: false, ...created }),
    };
    const controller = new CashCustomerController(
      register as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const reply = { status: vi.fn() };

    const result = await controller.registerCustomer(
      { merchantId: 'merchant-1', name: 'El Gran Ribera' } as never,
      { name: 'Nuevo', phone: '+526671112222', birthDate: '1995-01-01' },
      'ua/1.0',
      reply as never,
    );

    expect(result).toEqual(created);
    expect(reply.status).not.toHaveBeenCalled();
    expect(register.register).toHaveBeenCalledWith(
      'merchant-1',
      'El Gran Ribera',
      { name: 'Nuevo', phone: '+526671112222', birthDate: '1995-01-01' },
      'ua/1.0',
    );
  });

  it('returns the existing customer session with HTTP 409 without passing through AllExceptionsFilter', async () => {
    const session = {
      error: 'Este teléfono ya está registrado',
      accessToken: 'test-access',
      user: { id: 'customer-1', name: 'Aracely López', role: 'CUSTOMER' as const },
    };
    const controller = new CashCustomerController(
      { register: async () => ({ alreadyRegistered: true, ...session }) } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const reply = { status: vi.fn() };

    const result = await controller.registerCustomer(
      { merchantId: 'merchant-1', name: 'El Gran Ribera' } as never,
      { name: 'Aracely López', phone: '+526673568618', birthDate: '1993-06-11' },
      'Mozilla/5.0',
      reply as never,
    );

    expect(result).toEqual(session);
    expect(reply.status).toHaveBeenCalledWith(409);
  });

  it('answers 202 with the proof-required body and no credential when phone proof is on', async () => {
    const register = { register: vi.fn().mockResolvedValue(PROOF_PAYLOAD) };
    const controller = new CashCustomerController(
      register as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const reply = { status: vi.fn() };

    const body = await controller.registerCustomer(
      { merchantId: 'merchant', name: 'Test' } as never,
      { name: 'Ana', phone: '9991234567', birthDate: '1990-05-15' },
      undefined,
      reply as never,
    );

    expect(body).toEqual(PROOF_PAYLOAD);
    expect(body).not.toHaveProperty('accessToken');
    expect(reply.status).toHaveBeenCalledWith(202);
  });
});
