import { describe, test, expect } from '@jest/globals';
import { isWebhookSigningSecretUsable, assertWebhookSigningSecretConfigured } from '../../src/config/config';

describe('SB3-255 — webhook signing secret guard', () => {
  describe('isWebhookSigningSecretUsable', () => {
    test.each([
      ['', 'empty string'],
      ['   ', 'whitespace only'],
      [undefined as unknown as string, 'undefined'],
      [null as unknown as string, 'null'],
      ['whsec_*****', 'masked connect.yaml example'],
      ['whsec_...', 'ellipsis placeholder'],
      ['whsec_test', 'test placeholder'],
      ['whsec_xxx', 'xxx placeholder'],
      ['whsec_your_webhook_signing_secret', 'docs placeholder'],
      ['[Webhook-secret-key]', 'the value shipped in processor/.env.template (SB3-255 review)'],
      ['[your-webhook-secret]', 'any bracketed env-template placeholder'],
      ['whsec_…', 'whsec_ + Unicode ellipsis U+2026 published in adopter-guide.md (SB3-255 review)'],
    ])('rejects %j (%s)', (value) => {
      expect(isWebhookSigningSecretUsable(value)).toBe(false);
      expect(() => assertWebhookSigningSecretConfigured(value)).toThrow(/STRIPE_WEBHOOK_SIGNING_SECRET/);
    });

    test.each([
      ['whsec_1a2b3c4d5e6f7g8h9i0jQwErTyUiOp', 'a realistic secret'],
      ['whsec_abcdefghijklmnopqrstuvwxyz0123456789', 'a long secret'],
    ])('accepts %j (%s)', (value) => {
      expect(isWebhookSigningSecretUsable(value)).toBe(true);
      expect(() => assertWebhookSigningSecretConfigured(value)).not.toThrow();
    });
  });
});
