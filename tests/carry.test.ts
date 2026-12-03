import { describe, expect, it } from 'vitest';
import { carrySide, crossSwapPips, rateAt, swapPips, weekStartOf, type RateBook } from '../src/lib/carry.js';

const t = (iso: string) => Date.parse(iso);

const book: RateBook = {
  USD: { monthly: [{ date: '2026-01-01', value: 4.0 }, { date: '2026-02-01', value: 3.9 }], daily: [] },
  JPY: { monthly: [{ date: '2026-01-01', value: 0.5 }], daily: [] },
  EUR: { monthly: [{ date: '2025-06-01', value: 2.0 }], daily: [{ date: '2026-03-02', value: 3.95 }] },
};

describe('carry rules', () => {
  it('counts a monthly rate only once it is published (about two months later)', () => {
    expect(rateAt(book, 'USD', t('2026-03-01'))).toBeNull(); // January's average not out yet
    expect(rateAt(book, 'USD', t('2026-03-04'))).toBe(4.0);
    expect(rateAt(book, 'USD', t('2026-04-04'))).toBe(3.9);
  });

  it('falls back to the daily series when the monthly one has stopped', () => {
    expect(rateAt(book, 'EUR', t('2026-03-04'))).toBe(3.95);
  });

  it('sides with the higher-rate currency, mapped onto the pair', () => {
    // USD 4.0 vs JPY 0.5: long USD = long USD/JPY.
    expect(carrySide(book, 'USD/JPY', t('2026-03-04'))).toBe(1);
    // EUR 3.95 vs USD 4.0: a 0.05 pp gap is below the minimum.
    expect(carrySide(book, 'EUR/USD', t('2026-03-04'))).toBe(0);
  });

  it('earns the gap minus the markup on the carry side, and pays on the other', () => {
    // Long USD/JPY at 150, gap 3.5 pp − 1 pp markup = 2.5 %/yr for a week.
    const earn = swapPips('USD/JPY', 1, 150, 0.5, 4.0);
    expect(earn).toBeCloseTo((0.025 * (7 / 365) * 150) / 0.01, 6);
    expect(swapPips('USD/JPY', -1, 150, 0.5, 4.0)).toBeLessThan(0);
  });

  it('works on crosses: long the base when it pays more than the quote', () => {
    // EUR 3.95 vs JPY 0.5 → long EUR/JPY.
    expect(carrySide(book, 'EUR/JPY' as never, t('2026-03-04'))).toBe(1);
    // Same swap as the USD-pair formula when one leg is USD.
    expect(crossSwapPips('USD/JPY', 1, 150, 4.0, 0.5)).toBeCloseTo(swapPips('USD/JPY', 1, 150, 0.5, 4.0), 9);
    expect(crossSwapPips('USD/JPY', -1, 150, 4.0, 0.5)).toBeCloseTo(swapPips('USD/JPY', -1, 150, 0.5, 4.0), 9);
  });

  it('starts the week on Monday 00:00 UTC', () => {
    expect(weekStartOf(t('2026-12-03T15:00:00Z')).toISOString()).toBe('2026-11-30T00:00:00.000Z');
    expect(weekStartOf(t('2026-12-06T23:00:00Z')).toISOString()).toBe('2026-11-30T00:00:00.000Z');
    expect(weekStartOf(t('2026-11-30T00:00:00Z')).toISOString()).toBe('2026-11-30T00:00:00.000Z');
  });
});
