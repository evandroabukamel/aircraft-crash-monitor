import { SearchIcon, SparklesIcon, XIcon } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import type { SearchExchange } from '../../../domain/search';
import { useI18n } from '../../../i18n/I18nContext';
import type { Messages } from '../../../i18n/messages';
import { Alert, AlertDescription } from '../ui/alert';
import { Button } from '../ui/button';
import { Input } from '../ui/input';

const MAX_QUESTION = 300;

interface Props {
  exchanges: SearchExchange[];
  /** Question being searched, or null. */
  pending: string | null;
  error: unknown;
  onAsk: (question: string) => void;
  onReset: () => void;
  onSelect: (id: number) => void;
}

/** HTTP status of a failed search, when the error carries one (no dependency on the HTTP layer). */
function errorMessage(t: Messages, error: unknown): string {
  const status = typeof error === 'object' && error !== null && 'status' in error ? (error as { status: unknown }).status : null;
  if (status === 429) return t.searchTooMany;
  if (status === 503) return t.searchUnavailable;
  if (status === 422) return t.searchUnsupported;
  return t.searchError;
}

/** Question box, conversation and the AI answer of the latest question. */
export function SearchPanel({ exchanges, pending, error, onAsk, onReset, onSelect }: Props) {
  const { t, fmt } = useI18n();
  const [draft, setDraft] = useState('');
  const current = exchanges.at(-1);
  const active = exchanges.length > 0 || pending !== null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const question = draft.trim();
    if (question.length < 3 || pending !== null) return;
    onAsk(question);
    setDraft('');
  };

  const dateOf = (id: number) => {
    const marker = current?.result.markers.find(([mid]) => mid === id);
    return marker ? fmt.date(marker[4]) : `#${id}`;
  };

  return (
    <section className="grid gap-3" aria-label={t.searchTitle} aria-busy={pending !== null}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          <SparklesIcon className="size-4 text-muted-foreground" aria-hidden />
          {t.searchTitle}
        </h2>
        {active && (
          <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={onReset}>
            <XIcon aria-hidden />
            {t.newSearch}
          </Button>
        )}
      </div>

      {exchanges.length > 1 && (
        <ol className="grid gap-1 text-xs text-muted-foreground">
          {exchanges.slice(0, -1).map((e, i) => (
            <li key={i} className="truncate">
              {e.question}
            </li>
          ))}
        </ol>
      )}

      {current && (
        <div className="grid gap-2 rounded-md border bg-muted/40 p-3 text-sm" aria-live="polite">
          <p className="font-medium">{current.question}</p>
          {!current.result.supported ? (
            <p className="text-muted-foreground">{t.searchUnsupported}</p>
          ) : (
            <>
              <p>{current.result.answer ?? t.searchFound(current.result.total)}</p>
              {current.result.citedIds.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">{t.searchCited}:</span>
                  {current.result.citedIds.map((id) => (
                    <Button key={id} variant="outline" size="xs" onClick={() => onSelect(id)}>
                      {dateOf(id)}
                    </Button>
                  ))}
                </div>
              )}
              {current.result.answer && <p className="text-xs text-muted-foreground">{t.searchAiNote}</p>}
            </>
          )}
        </div>
      )}

      {pending !== null && (
        <p className="text-sm text-muted-foreground" role="status">
          {t.searching} <span className="italic">{pending}</span>
        </p>
      )}
      {error !== null && error !== undefined && pending === null && (
        <Alert variant="destructive">
          <AlertDescription>{errorMessage(t, error)}</AlertDescription>
        </Alert>
      )}

      <form className="flex gap-2" onSubmit={submit} role="search">
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={MAX_QUESTION}
          placeholder={exchanges.length > 0 ? t.searchFollowUpPlaceholder : t.searchPlaceholder}
          aria-label={t.searchTitle}
        />
        <Button type="submit" size="icon" disabled={pending !== null || draft.trim().length < 3} aria-label={t.searchSubmit}>
          <SearchIcon />
        </Button>
      </form>
    </section>
  );
}
