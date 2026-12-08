import { describe, expect, it } from 'vitest';
import { LOCALES } from '../src/i18n/locales';

describe('search messages', () => {
  it.each(LOCALES.map((l) => [l.tag, l.messages] as const))('%s shows the number of accidents found', (_tag, t) => {
    expect(t.searchFound(1234)).toContain('1234');
    expect(t.searchTitle.length).toBeGreaterThan(0);
  });
});
