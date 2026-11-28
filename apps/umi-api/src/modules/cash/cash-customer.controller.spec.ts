import { describe, expect, it, vi } from 'vitest';
import { CashCustomerController } from './cash-customer.controller';

describe('CashCustomerController.registerCustomer', () => {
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

  it('keeps the 201 payload and default status for a new customer', async () => {
    const created = {
      userId: 'customer-2',
      cardId: 'card-2',
      cardNumber: 'EGR-1234567890',
      accessToken: 'new-access',
      user: { id: 'customer-2', name: 'Nuevo', role: 'CUSTOMER' as const },
      message: '¡Bienvenido a El Gran Ribera!',
    };
    const controller = new CashCustomerController(
      { register: async () => ({ alreadyRegistered: false, ...created }) } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const reply = { status: vi.fn() };

    const result = await controller.registerCustomer(
      { merchantId: 'merchant-1', name: 'El Gran Ribera' } as never,
      { name: 'Nuevo', phone: '+526671112222', birthDate: '1995-01-01' },
      undefined,
      reply as never,
    );

    expect(result).toEqual(created);
    expect(reply.status).not.toHaveBeenCalled();
  });
});
