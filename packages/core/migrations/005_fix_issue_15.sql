-- Issue #15: accident #2128 (helicopter fell on a highway in the interior of São Paulo).
-- Terra ("Helicóptero cai em estrada no interior de São Paulo e deixa 3 feridos") and
-- Diário de São Paulo ("três pessoas ficam feridas") report 3 injured and no deaths.
UPDATE accidents SET fatalities = 0, corrected_by_issue = 15 WHERE id = 2128;
