// Test-only configuration (never used in production).
export const TEST_ENV = {
  SESSION_SECRET: "test-secret-".padEnd(48, "x"),
  ADMIN_PASSWORD: "AdminPass123",
  ADMIN_EMAIL: "admin@test.local",
  ADMIN_NAME: "מנהל בדיקות",
  RESEND_API_KEY: "re_test_key",
  RESEND_API_URL: "https://resend.test/emails",
  MAIL_FROM: "ITCB Test <noreply@test.local>",
};
globalThis.Netlify = { env: { get: (k) => TEST_ENV[k] } };

// Fake mail service: the function's call to RESEND_API_URL is captured here instead of sending.
export const OUTBOX = [];
export const MAIL = { fail: false };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  if (String(url) === TEST_ENV.RESEND_API_URL) {
    if (MAIL.fail) return new Response(JSON.stringify({ message: "boom" }), { status: 500 });
    OUTBOX.push({ auth: opts.headers?.authorization, ...JSON.parse(opts.body) });
    return new Response(JSON.stringify({ id: "test-" + OUTBOX.length }), { status: 200 });
  }
  return realFetch(url, opts);
};
