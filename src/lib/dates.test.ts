import { describe, expect, it } from 'vitest';
import { calendarDay, day, dayIsOver, startOfDay, ymd } from './dates.js';

describe('dates in Jamaica', () => {
  const elevenPm = new Date('2026-12-25T04:00:00Z'); // 24 December, 11 pm in Jamaica

  it('shows a moment as the day it is in Jamaica, and a picked date as it was picked', () => {
    expect(day(elevenPm)).toBe('December 24, 2026');
    expect(ymd(elevenPm)).toBe('2026-12-24');
    expect(ymd(null)).toBe('');
    expect(calendarDay(new Date('2026-12-25'))).toBe('December 25, 2026');
  });

  it('a due day lasts until midnight in Jamaica', () => {
    const due = new Date('2026-12-24T15:00:00Z'); // due on the 24th, set at 10 am
    expect(startOfDay(elevenPm).toISOString()).toBe('2026-12-24T05:00:00.000Z');
    expect(dayIsOver(due, elevenPm)).toBe(false);
    expect(dayIsOver(due, new Date('2026-12-25T04:59:59Z'))).toBe(false);
    expect(dayIsOver(due, new Date('2026-12-25T05:00:00Z'))).toBe(true);
  });
});
