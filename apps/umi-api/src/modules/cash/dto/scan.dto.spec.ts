import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { ScanDto } from './scan.dto';

describe('ScanDto', () => {
  it('treats empty or whitespace externalReceiptNumber and idempotencyKey as omitted', async () => {
    for (const empty of ['', '   ', undefined]) {
      const dto = plainToInstance(ScanDto, {
        qrPayload: 'KLC-8859039439',
        actions: ['VISIT', 'REDEEM'],
        redeemQuantity: 1,
        externalReceiptNumber: empty,
        idempotencyKey: empty,
      });
      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
      expect(dto.externalReceiptNumber).toBeUndefined();
      expect(dto.idempotencyKey).toBeUndefined();
    }
  });

  it('trims a non-empty externalReceiptNumber and enforces max length', async () => {
    const valid = plainToInstance(ScanDto, {
      qrPayload: 'KLC-8859039439',
      actions: ['REDEEM'],
      externalReceiptNumber: '  TICKET-42  ',
    });
    expect(await validate(valid)).toHaveLength(0);
    expect(valid.externalReceiptNumber).toBe('TICKET-42');

    const tooLong = plainToInstance(ScanDto, {
      qrPayload: 'KLC-8859039439',
      actions: ['REDEEM'],
      externalReceiptNumber: 'x'.repeat(201),
    });
    expect((await validate(tooLong)).length).toBeGreaterThan(0);
  });
});
