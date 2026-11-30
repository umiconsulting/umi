import { randomUUID } from 'node:crypto';
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { TableServiceRequest, TableServiceRequestList } from '@umi/contract';
import { IntegrityService } from '../integrity/integrity.service';
import { PgService } from '../../shared/database/pg.service';
import { TableOrderRepository, type ResolvedTableOrderCredential } from './table-order.repository';

type Row = { id: string; kind: 'help' | 'bill'; createdAt: Date; resolvedAt: Date | null };
const result = (row: Row) => ({
  id: row.id,
  kind: row.kind,
  status: row.resolvedAt ? ('resolved' as const) : ('pending' as const),
  createdAt: row.createdAt.toISOString(),
});

@Injectable()
export class TableServiceRequestsService {
  constructor(
    private readonly repo: TableOrderRepository,
    private readonly pg: PgService,
    private readonly integrity: IntegrityService,
  ) {}

  async request(
    credential: ResolvedTableOrderCredential,
    dto: { idempotencyKey: string; kind: 'help' | 'bill' },
  ) {
    const label = await this.repo.tableLabel(
      credential.merchantId,
      credential.locationId,
      credential.tableId,
    );
    if (
      label === null ||
      !(await this.repo.publicProfile(credential.merchantId, credential.locationId))?.serviceEnabled
    )
      throw new NotFoundException();
    const outcome = await this.integrity.execute<ReturnType<typeof result>>(
      {
        merchantId: credential.merchantId,
        locationId: credential.locationId,
        commandId: randomUUID(),
        idempotencyKey: dto.idempotencyKey,
        commandType: 'table_service.request',
        payload: { ...dto, credentialId: credential.credentialId },
      },
      async (tx) => {
        const table = await this.repo.lockTableState(
          tx.client,
          credential.merchantId,
          credential.locationId,
          credential.tableId,
        );
        if (!table?.seatedAt)
          return {
            ok: false,
            code: 'TABLE_NOT_OCCUPIED',
            failureClass: 'conflict',
            retryable: true,
          };
        const existing = await tx.client.query<Row>(
          `SELECT id::text,kind,created_at AS "createdAt",resolved_at AS "resolvedAt" FROM merchant.table_service_request WHERE merchant_id=$1::uuid AND location_id=$2::uuid AND table_id=$3::uuid AND party_seated_at=$4::timestamptz AND kind=$5 AND resolved_at IS NULL`,
          [
            credential.merchantId,
            credential.locationId,
            credential.tableId,
            table.seatedAt,
            dto.kind,
          ],
        );
        if (existing.rows[0]) return { ok: true, value: result(existing.rows[0]) };
        const inserted = await tx.client.query<Row>(
          `INSERT INTO merchant.table_service_request(merchant_id,location_id,table_id,table_label,party_seated_at,kind) VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5::timestamptz,$6) RETURNING id::text,kind,created_at AS "createdAt",resolved_at AS "resolvedAt"`,
          [
            credential.merchantId,
            credential.locationId,
            credential.tableId,
            label,
            table.seatedAt,
            dto.kind,
          ],
        );
        await tx.appendAudit({
          eventType: 'table_service.requested',
          entityType: 'table_service_request',
          entityId: inserted.rows[0].id,
          outcome: 'success',
          publicData: { kind: dto.kind, tableId: credential.tableId },
        });
        return { ok: true, value: result(inserted.rows[0]) };
      },
    );
    if (outcome.status !== 'succeeded' || !outcome.result)
      throw new ConflictException({ code: outcome.failureCode });
    return TableServiceRequest.parse(outcome.result);
  }

  async list(merchantId: string, locations: string[] | null) {
    const rows = await this.pg.tquery<Row & { tableLabel: string; locationId: string }>(
      merchantId,
      `SELECT r.id::text,r.kind,r.table_label AS "tableLabel",r.location_id::text AS "locationId",r.created_at AS "createdAt",r.resolved_at AS "resolvedAt"
      FROM merchant.table_service_request r JOIN merchant.table_state s ON s.merchant_id=r.merchant_id AND s.location_id=r.location_id AND s.table_id=r.table_id AND s.seated_at=r.party_seated_at
      WHERE r.merchant_id=$1::uuid AND ($2::uuid[] IS NULL OR r.location_id=ANY($2::uuid[])) AND r.resolved_at IS NULL ORDER BY r.created_at LIMIT 100`,
      [merchantId, locations],
    );
    return TableServiceRequestList.parse({
      requests: rows.rows.map((row) => ({
        ...result(row),
        tableLabel: row.tableLabel,
        locationId: row.locationId,
      })),
    });
  }

  async resolve(
    merchantId: string,
    locations: string[] | null,
    requestId: string,
    idempotencyKey: string,
  ) {
    const outcome = await this.integrity.execute<ReturnType<typeof result>>(
      {
        merchantId,
        locationId: locations?.length === 1 ? locations[0] : null,
        commandId: randomUUID(),
        idempotencyKey,
        commandType: 'table_service.resolve',
        payload: { requestId },
      },
      async (tx) => {
        const updated = await tx.client.query<Row>(
          `UPDATE merchant.table_service_request SET resolved_at=coalesce(resolved_at,now()) WHERE id=$1::uuid AND merchant_id=$2::uuid AND ($3::uuid[] IS NULL OR location_id=ANY($3::uuid[])) RETURNING id::text,kind,created_at AS "createdAt",resolved_at AS "resolvedAt"`,
          [requestId, merchantId, locations],
        );
        if (!updated.rows[0])
          return {
            ok: false,
            code: 'RESOURCE_NOT_FOUND',
            failureClass: 'authorization',
            retryable: false,
          };
        await tx.appendAudit({
          eventType: 'table_service.resolved',
          entityType: 'table_service_request',
          entityId: requestId,
          outcome: 'success',
        });
        return { ok: true, value: result(updated.rows[0]) };
      },
    );
    if (outcome.status !== 'succeeded' || !outcome.result)
      throw new ConflictException({ code: outcome.failureCode });
    return TableServiceRequest.parse(outcome.result);
  }
}
