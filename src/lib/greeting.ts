/**
 * What to call someone: their first name, or the whole name when it is plainly a business ("Harbour Bakery Ltd"), since people can
 * sign up with a company name. A company name with none of these words can't be told apart, so it is shortened like a person's.
 * Keep the same words as Frontend/src/lib/greeting.ts.
 */
const BUSINESS = /(^|\s)(ltd|limited|inc|incorporated|llc|plc|co|company|corp|corporation|enterprises?|group|services?|solutions|studios?|agency|associates|holdings|consulting|industries|restaurant|bakery|salon|school|foundation|the|and|&)\.?(?=\s|,|$)/i;
export const greetingName = (name: string) => { const n = name.trim(); return BUSINESS.test(n) ? n : n.split(/\s+/)[0] ?? ''; };
