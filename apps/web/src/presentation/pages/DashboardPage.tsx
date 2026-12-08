import { lazy, Suspense, useCallback, useMemo } from 'react';
import { useCollectionStatus } from '../../application/queries/useCollectionStatus';
import { useAccident } from '../../application/queries/useAccident';
import { useMarkers } from '../../application/queries/useMarkers';
import { useStats } from '../../application/queries/useStats';
import { useDashboardState } from '../../application/useDashboardState';
import { useSearch } from '../../application/useSearch';
import type { Filter } from '../../domain/filter';
import { siteLinks } from '../../config/siteLinks';
import { useI18n } from '../../i18n/I18nContext';
import { MapCaption } from '../components/molecules/MapCaption';
import { AccidentPanel } from '../components/organisms/AccidentPanel';
import { AppHeader } from '../components/organisms/AppHeader';
import { ProjectSidebar } from '../components/organisms/ProjectSidebar';
import { CountersPanel } from '../components/organisms/CountersPanel';
import { SearchPanel } from '../components/organisms/SearchPanel';
import { DashboardTemplate } from '../components/templates/DashboardTemplate';
import { Alert, AlertDescription } from '../components/ui/alert';

// Leaflet is only downloaded when the map mounts (separate chunk).
const CrashMap = lazy(() => import('../components/organisms/CrashMap'));

/** The site's only page: wires state and queries to the visual components. */
export function DashboardPage() {
  const { t, describeFilter } = useI18n();
  const { now, filter, year, selectedId, changeFilter, changeYear, selectAccident, clearSelection } = useDashboardState();
  const stats = useStats(year);
  const markers = useMarkers(filter);
  const accident = useAccident(selectedId);
  const status = useCollectionStatus();
  const search = useSearch();
  // A supported search replaces the period filter on the map until it is closed.
  const searchResult = search.current?.result.supported ? search.current : null;
  const shownMarkers = searchResult ? searchResult.result.markers : (markers.data?.markers ?? []);
  const area = searchResult?.result.plan.area;
  // West > east crosses the antimeridian: Leaflet wants the east edge past 180 then.
  const focus = useMemo<[[number, number], [number, number]] | null>(
    () => (area ? [[area.south, area.west], [area.north, area.east < area.west ? area.east + 360 : area.east]] : null),
    [area],
  );

  const { reset: resetSearch, ask } = search;
  const onFilter = useCallback((f: Filter) => {
    resetSearch();
    changeFilter(f);
  }, [resetSearch, changeFilter]);
  const onYear = useCallback((y: number) => {
    resetSearch();
    changeYear(y);
  }, [resetSearch, changeYear]);
  const onAsk = useCallback((question: string) => {
    clearSelection();
    ask(question);
  }, [clearSelection, ask]);
  const reportTarget = useMemo(
    () => (selectedId === null ? null : { id: selectedId, location: accident.data?.location ?? null }),
    [selectedId, accident.data?.location],
  );

  return (
    <DashboardTemplate
      header={<AppHeader />}
      nav={<ProjectSidebar links={siteLinks} status={status.data} reportTarget={reportTarget} />}
      mapBusy={markers.isFetching || search.pending !== null}
      map={
        <>
          {searchResult ? (
            <MapCaption title={searchResult.question} detail={t.searchFound(searchResult.result.total)} />
          ) : (
            <MapCaption title={describeFilter(filter)} detail={markers.data ? t.onMap(markers.data.total) : t.loading} />
          )}
          <Suspense fallback={<div className="grid size-full place-items-center text-muted-foreground">{t.loadingMap}</div>}>
            <CrashMap markers={shownMarkers} focus={focus} selected={selectedId} onSelect={selectAccident} />
          </Suspense>
          {markers.isError && !searchResult && (
            <Alert variant="destructive" className="absolute bottom-4 left-1/2 z-[500] w-auto -translate-x-1/2 shadow-sm">
              <AlertDescription>{t.loadError}</AlertDescription>
            </Alert>
          )}
        </>
      }
      sidebar={
        <>
          <SearchPanel
            exchanges={search.exchanges}
            pending={search.pending ?? null}
            error={search.error}
            onAsk={onAsk}
            onReset={resetSearch}
            onSelect={selectAccident}
          />
          <CountersPanel stats={stats.data} filter={filter} highlight={!searchResult} year={year} now={now} onFilter={onFilter} onYear={onYear} />
          {selectedId !== null && (
            <AccidentPanel
              accident={accident.data}
              isLoading={accident.isLoading}
              isError={accident.isError}
              onClose={clearSelection}
            />
          )}
        </>
      }
    />
  );
}
