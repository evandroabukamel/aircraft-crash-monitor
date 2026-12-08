import { useMutation } from '@tanstack/react-query';
import { useCallback, useState } from 'react';
import { memoryOf, type SearchExchange } from '../domain/search';
import { useAccidentRepository } from './AccidentRepositoryContext';

/**
 * Search conversation. Each answered question is kept with its plan, and the last ones go back to
 * the API as memory, so "e no ano anterior?" builds on the previous question. Nothing is stored
 * on the server or in the browser: closing the search forgets the conversation.
 */
export function useSearch() {
  const repo = useAccidentRepository();
  const [exchanges, setExchanges] = useState<SearchExchange[]>([]);

  const mutation = useMutation({
    mutationFn: (question: string) => repo.search(question, memoryOf(exchanges)),
    onSuccess: (result, question) => setExchanges((list) => [...list, { question, result }]),
  });
  const { mutate, reset: resetMutation } = mutation;

  const ask = useCallback((question: string) => mutate(question.trim()), [mutate]);
  const reset = useCallback(() => {
    resetMutation();
    setExchanges([]);
  }, [resetMutation]);

  return {
    exchanges,
    /** The latest answered question, whose markers the map shows. */
    current: exchanges.at(-1) ?? null,
    pending: mutation.isPending ? mutation.variables : null,
    error: mutation.error,
    ask,
    reset,
  };
}
