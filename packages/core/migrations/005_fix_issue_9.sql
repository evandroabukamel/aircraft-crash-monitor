-- Issue #9: accident #1234 (11 May 2022) is the Cessna 208 Caravan skydiving plane crash in Boituva, SP, Brazil
-- (2 dead). Sources: ASN https://asn.flightsafety.org/wikibase/318816,
-- Metropoles https://www.metropoles.com/brasil/boituva-paraquedista-e-funcionario-da-globo-morreram-apos-aviao-cair.
-- Coordinates: Nominatim "Boituva, São Paulo, Região Sudeste, Brasil" (-23.2838893, -47.6738231).
UPDATE accidents SET location_name = 'Boituva, São Paulo, Brasil', lat = -23.2838893, lng = -47.6738231, corrected_by_issue = 9 WHERE id = 1234;
