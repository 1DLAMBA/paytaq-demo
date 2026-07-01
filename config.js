// All config comes from the environment with sensible local-dev defaults.
// Defaults model "Viitpay" (institution code 00) running a "Sterling Mart" POS terminal,
// which is the identity used by the Paytaq POS prototype on paytaq.lovable.app.

export const config = {
  port: Number(process.env.PORT ?? 4000),

  // Where the PayTaq Laravel backend lives (php artisan serve default).
  paytaqBaseUrl: (process.env.PAYTAQ_BASE_URL ?? 'http://localhost:8000/api').replace(/\/$/, ''),

  // Where PayTaq's own web docs live (Swagger at /docs, integration guide at /integration).
  // Defaults to the PayTaq host from PAYTAQ_BASE_URL minus the trailing /api; override on deploy.
  paytaqDocsUrl: (process.env.PAYTAQ_DOCS_URL
    ?? (process.env.PAYTAQ_BASE_URL ?? 'http://localhost:8000/api').replace(/\/api\/?$/, '')).replace(/\/$/, ''),

  // Institution identity this demo authenticates as (server-to-server provisioning).
  // Secrets are seeded by PaytaqInstitutionSeeder from env: institution 00 uses
  // PAYTAQ_VIITPAY_SECRET (viitpay-dev-secret only as the fresh-install default);
  // 99/mock-dev-secret is the fixed, public-by-design mock pair.
  institutionCode: process.env.INSTITUTION_CODE ?? '00',
  institutionSecret: process.env.INSTITUTION_SECRET ?? 'viitpay-dev-secret',

  // Merchant / terminal identity (the POS "home" data).
  merchantName: process.env.MERCHANT_NAME ?? 'Sterling Mart Ltd.',
  terminalId: process.env.TERMINAL_ID ?? 'A12',
  cashier: process.env.CASHIER ?? 'Tola Adeyemi',
};
