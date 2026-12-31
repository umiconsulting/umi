import { describe, expect, it } from 'vitest';
import { validateConfig } from './config.schema';

const base = {
  NODE_ENV: 'test',
  UMI_ENVIRONMENT: 'test',
  DATABASE_TLS_MODE: 'disable',
  DATABASE_URL_APP: 'postgresql://umi_app:pw@localhost:5432/postgres',
  DATABASE_URL_WORKER: 'postgresql://umi_worker:pw@localhost:5432/postgres',
  REDIS_URL: 'redis://localhost:6379',
};

describe('validateConfig', () => {
  it('rejects an unbounded startup retry count', () => {
    expect(() => validateConfig({ ...base, STARTUP_RETRY_ATTEMPTS: '100' })).toThrowError(
      /STARTUP_RETRY_ATTEMPTS/,
    );
  });
  it('accepts a minimal valid environment and applies defaults', () => {
    const cfg = validateConfig({ ...base });
    expect(cfg.PORT).toBe(3000);
    expect(cfg.NODE_ENV).toBe('test');
    expect(cfg.CASH_WRITE_ENABLED).toBe(false);
    expect(cfg.CASH_REGISTRATION_REQUIRE_PHONE_PROOF).toBe(false);
    expect(cfg.EXPECTED_MIGRATION_HEAD).toBeUndefined();
    expect(cfg.HEALTHCHECKS_PING_URL).toBeUndefined();
  });

  it('parses optional migration head, healthchecks ping url, and phone proof flag', () => {
    const cfg = validateConfig({
      ...base,
      EXPECTED_MIGRATION_HEAD: '20261230180000_runtime_migration_head.sql',
      HEALTHCHECKS_PING_URL: 'https://hc-ping.com/00000000-0000-0000-0000-000000000000',
      CASH_REGISTRATION_REQUIRE_PHONE_PROOF: 'true',
    });
    expect(cfg.EXPECTED_MIGRATION_HEAD).toBe('20261230180000_runtime_migration_head.sql');
    expect(cfg.HEALTHCHECKS_PING_URL).toBe(
      'https://hc-ping.com/00000000-0000-0000-0000-000000000000',
    );
    expect(cfg.CASH_REGISTRATION_REQUIRE_PHONE_PROOF).toBe(true);
    expect(() => validateConfig({ ...base, HEALTHCHECKS_PING_URL: 'not-a-url' })).toThrowError(
      /HEALTHCHECKS_PING_URL/,
    );
    expect(() =>
      validateConfig({ ...base, CASH_REGISTRATION_REQUIRE_PHONE_PROOF: 'maybe' }),
    ).toThrowError(/CASH_REGISTRATION_REQUIRE_PHONE_PROOF/);
  });

  it('parses CASH_WRITE_ENABLED="false" as boolean false (not truthy string)', () => {
    const cfg = validateConfig({ ...base, CASH_WRITE_ENABLED: 'false' });
    expect(cfg.CASH_WRITE_ENABLED).toBe(false);
  });

  it('parses CASH_WRITE_ENABLED="true" as boolean true', () => {
    const cfg = validateConfig({ ...base, CASH_WRITE_ENABLED: 'true' });
    expect(cfg.CASH_WRITE_ENABLED).toBe(true);
  });

  it("rejects a typo'd boolean flag instead of silently disabling it", () => {
    expect(() => validateConfig({ ...base, CASH_WRITE_ENABLED: 'ture' })).toThrowError(
      /CASH_WRITE_ENABLED/,
    );
    expect(() => validateConfig({ ...base, OUTBOX_RELAY_ENABLED: 'enabled' })).toThrowError(
      /OUTBOX_RELAY_ENABLED/,
    );
  });

  it('accepts on/off/yes/no boolean spellings', () => {
    expect(validateConfig({ ...base, CASH_WRITE_ENABLED: 'on' }).CASH_WRITE_ENABLED).toBe(true);
    expect(validateConfig({ ...base, CASH_WRITE_ENABLED: 'off' }).CASH_WRITE_ENABLED).toBe(false);
  });

  it('throws when a required database url is missing', () => {
    expect(() =>
      validateConfig({ NODE_ENV: 'test', UMI_ENVIRONMENT: 'test', REDIS_URL: base.REDIS_URL }),
    ).toThrowError(/DATABASE_URL_APP/);
  });

  it('coerces PORT from string', () => {
    const cfg = validateConfig({ ...base, PORT: '8080' });
    expect(cfg.PORT).toBe(8080);
  });

  it('defaults the authenticated address ceiling above the anonymous one', () => {
    const cfg = validateConfig({ ...base });
    expect(cfg.RATE_LIMIT_IP_PER_MINUTE).toBe(300);
    expect(cfg.RATE_LIMIT_IP_AUTHENTICATED_PER_MINUTE).toBe(3000);
  });

  it('accepts an explicit authenticated address ceiling', () => {
    const cfg = validateConfig({ ...base, RATE_LIMIT_IP_AUTHENTICATED_PER_MINUTE: '6000' });
    expect(cfg.RATE_LIMIT_IP_AUTHENTICATED_PER_MINUTE).toBe(6000);
  });

  it('refuses an authenticated address ceiling below the anonymous one', () => {
    expect(() =>
      validateConfig({
        ...base,
        RATE_LIMIT_IP_PER_MINUTE: '600',
        RATE_LIMIT_IP_AUTHENTICATED_PER_MINUTE: '300',
      }),
    ).toThrowError(/RATE_LIMIT_IP_AUTHENTICATED_PER_MINUTE/);
  });

  it('refuses an out-of-range authenticated address ceiling', () => {
    expect(() =>
      validateConfig({ ...base, RATE_LIMIT_IP_AUTHENTICATED_PER_MINUTE: '10001' }),
    ).toThrowError(/RATE_LIMIT_IP_AUTHENTICATED_PER_MINUTE/);
  });

  it('requires an explicit UMI environment', () => {
    const { UMI_ENVIRONMENT: _environment, ...withoutEnvironment } = base;
    expect(() => validateConfig(withoutEnvironment)).toThrowError(/UMI_ENVIRONMENT/);
  });

  it('accepts a complete pilot runtime configuration', () => {
    const cfg = validateConfig({
      ...base,
      NODE_ENV: 'production',
      UMI_ENVIRONMENT: 'pilot',
      // D4: a production boot connects verify-full or not at all.
      PGSSLROOTCERT: '/certs/supabase-ca.crt',
      DATABASE_TLS_MODE: 'verify-full',
      PUBLIC_API_URL: 'https://pilot.example.com',
      PUBLIC_DASHBOARD_URL: 'https://pilot.example.com',
      CORS_ORIGINS: 'https://pilot.example.com',
      TRUSTED_PROXY_CIDRS: '172.31.64.10/32',
      JWT_SECRET: 'j'.repeat(32),
      APP_QR_SECRET: 'q'.repeat(32),
      JWT_ACCESS_SECRET: 'a'.repeat(32),
      JWT_REFRESH_SECRET: 'r'.repeat(32),
      MFA_OTP_PEPPER: 'm'.repeat(32),
      CUSTOMER_VALUE_SECRET: 'c'.repeat(32),
      OPERATIONS_TOKEN: 'o'.repeat(32),
      RELEASE_VERSION: '6.0.0-pilot.1',
      RELEASE_GIT_COMMIT: 'a'.repeat(40),
      RELEASE_BUILD_TIMESTAMP: '2026-08-11T12:00:00.000Z',
      CONTRACT_VERSION: '2.12.0',
      EXPECTED_SCHEMA_VERSION: 'build-v3-46',
      CONFIG_SCHEMA_VERSION: '1',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otel-collector:4318',
    });
    expect(cfg.UMI_ENVIRONMENT).toBe('pilot');
  });

  it('rejects unsafe pilot defaults', () => {
    expect(() =>
      validateConfig({
        ...base,
        NODE_ENV: 'production',
        UMI_ENVIRONMENT: 'pilot',
        PUBLIC_API_URL: 'http://localhost:3000',
        PUBLIC_DASHBOARD_URL: 'https://pilot.example.com',
        CORS_ORIGINS: '*',
        COOKIE_SECURE: 'false',
      }),
    ).toThrowError(/PUBLIC_API_URL|CORS_ORIGINS|COOKIE_SECURE|RELEASE_VERSION/);
  });

  it('requires object storage secrets only when object storage is enabled', () => {
    expect(() => validateConfig({ ...base, OBJECT_STORAGE_ENABLED: 'true' })).toThrowError(
      /OBJECT_STORAGE_ENDPOINT|OBJECT_STORAGE_ACCESS_KEY|OBJECT_STORAGE_SECRET_KEY/,
    );
  });
});

/**
 * D4 — the TLS control must not fail open.
 *
 * `PGSSLROOTCERT` carries the Postgres server's root CA. `PgService` builds
 * `ssl: { ca, rejectUnauthorized: true }` from it, so a wrong CA or a wrong
 * hostname makes the handshake fail at connect. Without the variable there is no
 * `ssl` option at all, and the connection to Supabase is plaintext over the
 * public internet.
 *
 * Before this rule, an absent variable in production logged `no TLS —
 * local/dev` and the service booted. A silent downgrade of a security control is
 * worse than an outage, because nothing reports it.
 */
describe('validateConfig · production TLS', () => {
  const prod = { ...base, NODE_ENV: 'production' };

  it('refuses a production boot when PGSSLROOTCERT is absent', () => {
    expect(() => validateConfig(prod)).toThrowError(/PGSSLROOTCERT/);
  });

  it('names the control in the message, so the operator can act on it', () => {
    expect(() => validateConfig(prod)).toThrowError(/TLS|plaintext/i);
  });

  it('accepts a production boot with a CA file path', () => {
    const cfg = validateConfig({ ...prod, PGSSLROOTCERT: '/certs/supabase-ca.crt' });
    expect(cfg.PGSSLROOTCERT).toBe('/certs/supabase-ca.crt');
  });

  it('accepts a production boot with an inline PEM', () => {
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
    expect(validateConfig({ ...prod, PGSSLROOTCERT: pem }).PGSSLROOTCERT).toBe(pem);
  });

  it('rejects an EMPTY PGSSLROOTCERT, which reaches PgService as no TLS at all', () => {
    // `config.get` returns '' and `ssl` stays undefined, so an empty value is a
    // plaintext boot that LOOKS configured. Reject it with the absent case.
    expect(() => validateConfig({ ...prod, PGSSLROOTCERT: '' })).toThrowError(/PGSSLROOTCERT/);
  });

  it('leaves development alone, where the target is a local postgres', () => {
    expect(() => validateConfig({ ...base, NODE_ENV: 'development' })).not.toThrow();
  });

  it('leaves test alone, so the integration harness needs no certificate', () => {
    expect(() => validateConfig({ ...base, NODE_ENV: 'test' })).not.toThrow();
  });
});
