import { describe, expect, it } from 'vitest';
import { EmailDataError, renderEmail, requiredVariables, templateIds } from './templates.js';

// Minimal valid data for any template: every required variable filled, URLs valid.
const dataFor = (id: string) =>
  Object.fromEntries(requiredVariables(id).map((k) => [k, k.endsWith('_url') ? 'https://example.com/x' : `value-${k}`]));

describe('email templates', () => {
  it('renders every production template with only its required variables', () => {
    for (const id of templateIds()) {
      const r = renderEmail(id, dataFor(id));
      expect(r.html, id).toContain('<!DOCTYPE html>');
      expect(r.html, id).not.toMatch(/\{\{\w+\}\}/);
      expect(r.text, id).not.toMatch(/\{\{\w+\}\}/);
      expect(r.subject, id).not.toMatch(/\{\{|\n/);
    }
  });

  it('gives every footer link its own address, and leaves out a link with no address', () => {
    const footer = { support_url: 'https://h.test/portal/support', settings_url: 'https://h.test/portal/settings', privacy_url: 'https://h.test/legal/privacy', terms_url: 'https://h.test/legal/terms' };
    const { html } = renderEmail('invoice', dataFor('invoice'), { defaults: footer });
    const link = (label: string) => new RegExp(`href="([^"]+)"[^>]*>${label}</a>`).exec(html)?.[1];
    expect(link('Help &amp; support') ?? link('Help & support')).toBe(footer.support_url);
    expect(link('Notification preferences')).toBe(footer.settings_url);
    expect(link('Privacy')).toBe(footer.privacy_url);
    expect(link('Terms')).toBe(footer.terms_url);
    const noTerms = renderEmail('invoice', dataFor('invoice'), { defaults: { ...footer, terms_url: '' } }).html;
    expect(noTerms).not.toMatch(/>Terms<\/a>/);
  });

  it('rejects missing required variables', () => {
    expect(() => renderEmail('welcome', { client_name: 'Ada' })).toThrow(EmailDataError);
  });

  it('rejects unknown and unused templates', () => {
    expect(() => renderEmail('nope', {})).toThrow(EmailDataError);
    expect(() => renderEmail('message', {})).toThrow(EmailDataError); // "Not used": no in-portal messaging
  });

  it('escapes HTML in user-provided values', () => {
    const r = renderEmail('inquiry-internal', { ...dataFor('inquiry-internal'), message: '<script>alert(1)</script> hi' });
    expect(r.html).not.toContain('<script>alert(1)</script>');
    expect(r.html).toContain('&lt;script&gt;');
  });

  it('blocks header injection in subjects', () => {
    const r = renderEmail('inquiry-internal', { ...dataFor('inquiry-internal'), client_full_name: 'Ada\r\nBcc: evil@example.com' });
    expect(r.subject).not.toMatch(/[\r\n]/);
  });

  it('rejects unsafe links', () => {
    expect(() => renderEmail('welcome', { client_name: 'Ada', dashboard_url: 'javascript:alert(1)' })).toThrow(EmailDataError);
    expect(() => renderEmail('welcome', { client_name: 'Ada', dashboard_url: 'http://example.com' })).toThrow(EmailDataError);
    expect(() => renderEmail('welcome', { client_name: 'Ada', dashboard_url: 'http://localhost:5173' }, { allowHttp: true })).not.toThrow();
  });

  it('drops rows for empty optional values instead of rendering blanks', () => {
    const base = dataFor('inquiry-internal');
    const without = renderEmail('inquiry-internal', base);
    const withBudget = renderEmail('inquiry-internal', { ...base, budget: '$5,000' });
    expect(without.html).not.toContain('Budget');
    expect(without.text).not.toMatch(/Budget/);
    expect(withBudget.html).toContain('Budget');
    expect(withBudget.text).toContain('Budget: $5,000');
  });

  it('does not leak data between renders', () => {
    renderEmail('welcome', { client_name: 'First', dashboard_url: 'https://a.example' });
    const second = renderEmail('welcome', { client_name: 'Second', dashboard_url: 'https://b.example' });
    expect(second.html).toContain('Second');
    expect(second.html).not.toContain('First');
  });
});
