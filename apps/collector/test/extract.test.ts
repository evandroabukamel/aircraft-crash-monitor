import { describe, expect, it } from 'vitest';
import {
  analyzeItem, cleanTitle, extractAircraft, extractFatalities, extractLocations, extractOccurredAt, isMannedCrash, mentionsEarlierYear,
} from '../src/extract.js';

describe('relevance filter', () => {
  it.each([
    'Small plane crashes near Austin, killing 2',
    'Helicopter crashed off the coast of Norway',
    'Avião de pequeno porte cai em Ubatuba e deixa dois mortos',
    'Queda de helicóptero em Minas Gerais',
    "Un avion de tourisme s'est écrasé près de Lyon",
    'Kleinflugzeug bei Stuttgart abgestürzt',
  ])('accepts a manned aircraft crash: %s', (t) => expect(isMannedCrash(t)).toBe(true));

  it.each([
    'Drone crashes into stadium during match',
    'Military drone crashed near the border',
    'Stock market crash hits airline shares',
    'Boeing reports quarterly earnings',
    'Missile shot down plane over sea',
    'Aeromodelo cai em praça de São Paulo',
  ])('rejects: %s', (t) => expect(isMannedCrash(t)).toBe(false));
});

describe('extraction', () => {
  it('finds the location', () => {
    expect(extractLocations('Small plane crashes near Austin, Texas, killing 2')[0]).toBe('Austin, Texas');
    expect(extractLocations('Avião de pequeno porte cai em Ubatuba e deixa dois mortos')[0]).toBe('Ubatuba');
    expect(extractLocations('Helicopter crashed on Monday in Rio de Janeiro')[0]).toBe('Rio de Janeiro');
    expect(extractLocations("Un avion s'est écrasé près de Lyon")[0]).toBe('Lyon');
  });

  it('ignores words that are not places', () => {
    expect(extractLocations('Plane crashed in March, NTSB says')).toEqual([]);
  });

  it('does not read injured counts as deaths (issue #15)', () => {
    expect(extractFatalities('Tragédia! Helicóptero cai em estrada no interior de São Paulo e deixa 3 feridos - Terra')).toBe(0);
    expect(extractFatalities('Helicóptero cai e pega fogo em rodovia no interior de São Paulo; três pessoas ficam feridas')).toBe(0);
    expect(extractFatalities('Plane crash leaves 3 injured')).toBe(0);
    expect(extractFatalities('Avião cai e deixa dois mortos')).toBe(2);
  });

  it('extracts fatalities', () => {
    expect(extractFatalities('Small plane crashes, killing 2')).toBe(2);
    expect(extractFatalities('Crash leaves three dead')).toBe(3);
    expect(extractFatalities('Avião cai e deixa dois mortos')).toBe(2);
    expect(extractFatalities('Queda de avião mata 4')).toBe(4);
    expect(extractFatalities('Pilot survives crash')).toBe(0);
    expect(extractFatalities('Plane crashes in field')).toBeUndefined();
  });

  it('extracts the aircraft model', () => {
    expect(extractAircraft('A Cessna 172 crashed near Ocala')).toBe('Cessna 172');
    expect(extractAircraft('Robinson R44 helicopter went down')).toBe('Robinson R44');
  });

  it('strips the Google News suffix', () => {
    expect(cleanTitle('Small plane crashes near Austin - Reuters')).toBe('Small plane crashes near Austin');
  });

  it('shifts the date for "ontem" (yesterday)', () => {
    const pub = new Date('2026-11-05T10:00:00Z');
    expect(extractOccurredAt('Plane crashed yesterday', pub, new Date('2026-11-05T12:00:00Z')).toISOString()).toBe(
      '2026-11-04T10:00:00.000Z',
    );
  });
});

describe('state codes and no-survivor fatalities', () => {
  it('expands state codes according to the language', () => {
    expect(extractLocations('Helicóptero dos bombeiros caiu em MG')[0]).toBe('Minas Gerais, Brasil');
    expect(extractLocations('Queda de helicóptero em SC')[0]).toBe('Santa Catarina, Brasil');
    expect(extractLocations('Plane crashes near SC highway')[0]).toBe('South Carolina, USA');
    expect(extractLocations('Avião cai em Ubatuba, SP')[0]).toBe('Ubatuba, São Paulo, Brasil');
    expect(extractLocations('Plane crashed at LGA')).toEqual([]);
    expect(extractLocations('3 dead in news helicopter crash in LA')[0]).toBe('Los Angeles, California, USA');
    expect(extractLocations('Plane crashes in Lafayette, La.')[0]).toBe('Lafayette, Louisiana, USA');
  });

  it('uses the number aboard when there are no survivors', () => {
    expect(extractFatalities('Plane crashes with 6 aboard, no survivors')).toBe(6);
    expect(extractFatalities('Avião com quatro pessoas a bordo cai; não houve sobreviventes')).toBe(4);
    expect(extractFatalities('Queda de helicóptero: foram 6 mortes')).toBe(6);
    expect(extractFatalities('No one survived the crash')).toBeUndefined();
    expect(extractFatalities('Helicóptero que caiu e matou piloto em SC')).toBe(1);
    expect(extractFatalities('Queda de helicóptero que matou cantor Rick e outros 4 em SC')).toBe(5);
    expect(extractFatalities('Crash killed the pilot and 3 others')).toBe(4);
  });

  it('rejects safety flaws, lawsuits and old accidents', () => {
    expect(isMannedCrash('Boeing 737 MAX Seats Risk Detaching in Crash: FAA Mandates 453-Jet Inspection')).toBe(false);
    expect(isMannedCrash('Spouse of pilot killed in UPS plane crash sues Boeing')).toBe(false);
    expect(isMannedCrash('No closure for pilots one year after fatal UPS plane crash')).toBe(false);
    expect(mentionsEarlierYear('Final NTSB report on 2024 jet crash', new Date('2026-05-01'))).toBe(true);
    expect(mentionsEarlierYear('Plane crashes in 2026 airshow', new Date('2026-05-01'))).toBe(false);
  });
});

describe('Scandinavian news (NRK, SVT)', () => {
  it.each([
    'Helikopterulykke i Abisko nasjonalpark i Sverige',
    'Passasjerfly styrtet i India',
    'Småfly havarerte ved Kjeller',
    'Sex döda i flygolycka i Ohio',
    'Flygplan nödlandade på åker utanför Västerås',
    'Helikopter störtade i fjällen',
  ])('accepts: %s', (t) => expect(isMannedCrash(t)).toBe(true));

  it.each([
    'Slik gikk det da Emilie Voe Nereng styrtet vin på trening',
    'Drönare störtade vid flygplatsen',
    'Ukraina: F-16-plan sköts ned under natten',
    'Børsen styrtet etter rentehopp',
  ])('rejects: %s', (t) => expect(isMannedCrash(t)).toBe(false));

  it('finds the location after i / ved / utanför', () => {
    expect(extractLocations('Helikopterulykke i Abisko nasjonalpark i Sverige')[0]).toBe('Abisko');
    expect(extractLocations('Småfly havarerte ved Kjeller')[0]).toBe('Kjeller');
    expect(extractLocations('Flygplan nödlandade på åker utanför Västerås')[0]).toBe('Västerås');
  });

  it('extracts fatalities', () => {
    expect(extractFatalities('Sex döda i flygolycka i Ohio')).toBe(6);
    expect(extractFatalities('To omkom i flyulykke')).toBe(2);
    expect(extractFatalities('3 personer døde da småfly styrtet')).toBe(3);
    expect(extractFatalities('The plane was left to rot')).toBeUndefined();
  });

  it('shifts the date for "i går"', () => {
    const pub = new Date('2026-11-05T10:00:00Z');
    expect(extractOccurredAt('Småfly styrtet i går', pub, pub).toISOString()).toBe('2026-11-04T10:00:00.000Z');
  });
});

// Real titles from evals/accidents.json, validated by hand (December 2026).
describe('validated titles (evals)', () => {
  it.each([
    ['NTSB releases preliminary report on deadly plane crash near Emmett that killed two men', new Date('2026-09-01')],
    ['NTSB releases first report into deadly Amazon plane crash at Miami airport', new Date('2026-10-01')],
    ['Pilot body writes to DGCA, PMO objecting to possible interim report into Ahmedabad plane crash', new Date('2026-06-05')],
    ['Queda de avião da Voepass em Vinhedo: Cenipa aponta distração de pilotos, segurança frágil e falha da Anac; entenda', new Date('2026-07-08')],
    ['Engine shutdown caused fatal Army helicopter crash in Feb.: military', new Date('2026-09-10')],
    ['Philippines Says Reported Plane Crash Was a False Alarm; Aircraft N882TP Landed Safely at Butuan', new Date('2026-11-11')],
    ['Corpos de vítimas de queda de helicóptero em SC são liberados; Corpo do cantor Rick será velado em Sorocaba', new Date('2026-11-11')],
  ])('drops follow-ups and false alarms: %s', (title, publishedAt) => {
    expect(analyzeItem({ title, publishedAt }).relevant).toBe(false);
  });

  it('still accepts the crash news itself', () => {
    expect(analyzeItem({ title: 'Plane crash in Colombia kills 15, including politician', publishedAt: new Date('2026-01-28') }).relevant).toBe(true);
    expect(analyzeItem({ title: 'Helicopter crashed in March near Denver', publishedAt: new Date('2026-03-20') }).relevant).toBe(true);
  });

  it('reads zero deaths when the title only reports survivors or injuries', () => {
    expect(extractFatalities('Queda de avião com piloto sobrevivente no interior de SP')).toBe(0);
    expect(extractFatalities('Small plane strikes homes in Phoenix and crashes nose-down next to backyard pool, injuring 3')).toBe(0);
    expect(extractFatalities('Training aircraft crashes in Baramati months after plane accident; no casualties')).toBe(0);
    expect(extractFatalities('Glimpflich ausgegangen: Was war die Ursache für den Flugzeug-Absturz in Föhren?')).toBe(0);
    expect(extractFatalities('Crash kills 2, injuring 3')).toBe(2);
  });

  it('reads deaths in Nordic and French titles', () => {
    expect(extractFatalities('En död efter flygolyckan i Karlstad')).toBe(1);
    expect(extractFatalities('To piloter døde da kampfly styrtet under flyshow i Aten')).toBe(2);
    expect(extractFatalities("Ce que l'on sait du crash d'avion en Charente-Maritime qui a causé la mort des deux pilotes")).toBe(2);
    expect(extractFatalities('Crash en Savoie: trois morts')).toBe(3);
  });

  it('finds the city after "northeast of"', () => {
    expect(extractLocations('Light plane crashes with car near Lilydale Airport, northeast of Melbourne')).toContain('Melbourne');
    expect(extractLocations('Engine shutdown caused fatal Army helicopter crash in Feb.: military')).toEqual([]);
  });
});
