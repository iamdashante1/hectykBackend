import { describe, expect, it } from 'vitest';
import { profileOf } from './identity.js';

describe('profileOf (Settings → Profile fields shown to staff)', () => {
  it('reads the saved fields, trimmed', () => {
    expect(profileOf({ profile: { phone: ' +1 876 555 0123 ', jobTitle: 'Owner', company: 'Coastline' } }))
      .toEqual({ phone: '+1 876 555 0123', jobTitle: 'Owner', company: 'Coastline' });
  });
  it('drops anything missing, empty or not text, and caps the length', () => {
    expect(profileOf(null)).toEqual({ phone: undefined, jobTitle: undefined, company: undefined });
    expect(profileOf({ profile: { phone: 42, jobTitle: '  ', company: { x: 1 } } })).toEqual({ phone: undefined, jobTitle: undefined, company: undefined });
    expect(profileOf({ profile: { phone: '1'.repeat(50) } }).phone).toHaveLength(20);
  });
});
