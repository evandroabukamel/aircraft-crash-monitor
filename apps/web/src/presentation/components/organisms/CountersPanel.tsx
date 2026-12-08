import { memo } from 'react';
import type { AccidentStats } from '../../../domain/accident';
import { currentYearMonth, isFutureMonth } from '../../../domain/calendar';
import { Filters, isSameFilter, type Filter } from '../../../domain/filter';
import { useI18n } from '../../../i18n/I18nContext';
import { MonthBar } from '../molecules/MonthBar';
import { StatCard } from '../molecules/StatCard';
import { YearSelect } from '../molecules/YearSelect';
import { Toggle } from '../ui/toggle';

interface Props {
  stats: AccidentStats | undefined;
  filter: Filter;
  /** false while a search replaces the filter on the map: no counter shows as active. */
  highlight?: boolean;
  year: number;
  now: Date;
  onFilter: (f: Filter) => void;
  onYear: (y: number) => void;
}

/** Counters next to the map: each one also works as a filter. */
export const CountersPanel = memo(function CountersPanel({ stats, filter, highlight = true, year, now, onFilter, onYear }: Props) {
  const { t, fmt } = useI18n();
  const cur = currentYearMonth(now);
  const max = Math.max(1, ...(stats?.months ?? []));
  const currentMonth = Filters.month(cur.year, cur.month);
  const wholeYear = Filters.year(year);
  const isActive = (f: Filter) => highlight && isSameFilter(filter, f);

  return (
    <section className="grid gap-4" aria-label={t.counters}>
      <div className="grid grid-cols-2 gap-2">
        <StatCard
          value={stats?.last24h}
          label={t.last24h}
          active={isActive(Filters.last24h())}
          onClick={() => onFilter(Filters.last24h())}
        />
        <StatCard
          value={stats?.currentMonth}
          label={t.inMonth(fmt.monthsLong[cur.month - 1]!)}
          active={isActive(currentMonth)}
          onClick={() => onFilter(currentMonth)}
        />
      </div>

      <div className="flex items-center gap-2">
        <YearSelect years={stats?.years ?? [cur.year]} value={year} onChange={onYear} label={t.year} />
        <Toggle
          variant="filter"
          size="sm"
          pressed={isActive(wholeYear)}
          onClick={() => onFilter(wholeYear)}
          className="ml-auto rounded-full border-border bg-background px-3 font-normal"
        >
          {t.wholeYear}: <strong>{fmt.count(stats?.yearTotal)}</strong>
        </Toggle>
      </div>

      <ol className="grid gap-0.5" aria-label={t.accidentsPerMonth(year)}>
        {fmt.monthsShort.map((label, i) => {
          const month = i + 1;
          const count = stats?.months[i] ?? 0;
          const target = Filters.month(year, month);
          return (
            <li key={month}>
              <MonthBar
                label={label}
                ariaLabel={t.monthCount(fmt.monthsLong[i]!, count)}
                count={count}
                ratio={count / max}
                disabled={isFutureMonth(year, month, now)}
                active={isActive(target)}
                onClick={() => onFilter(target)}
              />
            </li>
          );
        })}
      </ol>
    </section>
  );
});
