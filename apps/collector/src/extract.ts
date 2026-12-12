/**
 * Rule-based extraction (no LLM, zero token cost): decides whether a news item is about
 * a manned aircraft crash and tries to pull out location, fatalities, model and date.
 * The keyword lists are multilingual on purpose: they match news in PT, EN, FR, DE and the
 * Scandinavian languages (NO, SV, DA).
 */

import type { RawItem } from './parsers/types.js';

const AIRCRAFT =
  /\b(planes?|airplanes?|aircraft|airliner|jet|helicopters?|chopper|seaplane|glider|gyrocopter|ultralight|hot[- ]air balloon|cessna|piper|beechcraft|embraer|boeing|airbus|bombardier|cirrus|robinson|avi[aã]o|avi[oõ]es|aeronaves?|helic[oó]ptero|monomotor|bimotor|planador|ultraleve|avion|h[ée]licopt[èe]re|appareil|flugzeug|hubschrauber|kleinflugzeug|maschine)\b/i;

const CRASH =
  /\b(crash(?:es|ed|-lands?|-landed)?|went down|plunged|caiu|cai\b|queda|acidente a[ée]reo|desastre a[ée]reo|se acidentou|s'est [ée]cras[ée]|[ée]crasement|accident d'avion|abgest[üu]rzt|absturz|st[üu]rzt[e]? ab)/i;

/**
 * Norwegian, Swedish and Danish (NRK, SVT). Kept apart because these words are compounds
 * ("passasjerfly", "flygolycka") and carry letters outside ASCII, where \b does not work.
 */
const NORDIC_LETTER = 'a-zæøåäö';
const NORDIC_AIRCRAFT = new RegExp(
  `(?<![${NORDIC_LETTER}])(?:[${NORDIC_LETTER}]*fly(?:et|ene)?|flygplan\\w*|plan(?:et|en)?|helikopter\\w*|seilfly\\w*|segelflyg\\w*|fly(?:styrt|ulykk|golyck|ghaveri)\\w*)(?![${NORDIC_LETTER}])`,
  'i',
);
const NORDIC_CRASH = new RegExp(
  `(?<![${NORDIC_LETTER}])(?:[${NORDIC_LETTER}]*(?:styrt(?:et|ede|er)?|ulykken?|olycka|olyckan|haveri(?:et)?)|havarer(?:te|t)|störta(?:de|t|r)?|krascha(?:de|t|r)?|n[öø]dland\\w*)(?![${NORDIC_LETTER}])`,
  'i',
);

/**
 * Terms that point to an unmanned aircraft or an off-topic story: safety flaws,
 * inspections and lawsuits are not crashes.
 */
const EXCLUDE =
  /\b(drones?|uavs?|unmanned|remotely piloted|model (?:aircraft|plane)|aeromodel\w*|vant|missiles?|rockets?|satellites?|foguete|m[íi]sseis?|m[íi]ssil|simulator|simulador|flight sim|stock|market crash|shot down|abatid[oa]s?|abgeschossen|drohnen?|mandates?|inspections?|airworthiness|recalls?|lawsuits?|sues|wrongful death|anniversary|years? after|anos? (?:ap[óo]s|depois)|risks? (?:of|detach\w*)|could|dr[öo]nare\w*|skutt ned|skj[øo]t ned|sk[öo]ts ned|nedskj?ut\w*|b[øo]rsen|(?:preliminary|final|first|interim) report|report (?:into|on)|relat[óo]rio|(?:cenipa|investiga[çc][ãa]o|per[íi]cia|laudo) aponta|false alarm|landed safely|alarme falso|velad[oa]s?|vel[óo]rio|sepultad[oa]s?|enterrad[oa]s?|funerals?)\b/i;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const IN_MONTH = /\bin (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?:uary|ruary|ch|il|e|y|ust|t|tember|ober|ember)?\b\.?/i;

/**
 * News placing the crash in an earlier month of the same year ("crash in Feb.", published in
 * September): a follow-up, which would be stored with the publication date.
 */
export function mentionsEarlierMonth(text: string, publishedAt: Date | undefined): boolean {
  const m = publishedAt && text.match(IN_MONTH);
  return Boolean(m && MONTHS.indexOf(m[1]!.toLowerCase()) < publishedAt!.getUTCMonth());
}

/**
 * News citing a year before its publication ("Final report on 2024 jet crash"):
 * a follow-up on an old accident, which would be stored with the wrong date.
 */
export function mentionsEarlierYear(text: string, publishedAt: Date | undefined): boolean {
  if (!publishedAt) return false;
  const year = publishedAt.getUTCFullYear();
  return [...text.matchAll(/\b(19[5-9]\d|20\d\d)\b/g)].some((m) => Number(m[1]) < year);
}

/** Off-topic subject (drone, inspection, lawsuit...), even when it mentions a crash. */
export function isOffTopic(text: string): boolean {
  return EXCLUDE.test(text);
}

export function isMannedCrash(text: string): boolean {
  return (
    (AIRCRAFT.test(text) || NORDIC_AIRCRAFT.test(text)) &&
    (CRASH.test(text) || NORDIC_CRASH.test(text)) &&
    !EXCLUDE.test(text)
  );
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  um: 1, uma: 1, dois: 2, duas: 2, 'três': 3, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10,
};

const NORDIC_NUMBER_WORDS: Record<string, number> = {
  en: 1, ett: 1, ei: 1, to: 2, 'två': 2, tre: 3, fire: 4, fyra: 4, fem: 5, seks: 6, sex: 6,
  sju: 7, syv: 7, 'åtte': 8, 'åtta': 8, otte: 8, ni: 9, nio: 9, ti: 10, tio: 10,
};

const FRENCH_NUMBER_WORDS: Record<string, number> = {
  un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, six: 6, sept: 7, huit: 8, neuf: 9, dix: 10,
};

// "deixa 3 feridos" / "leaves 3 injured": the number counts injuries, not deaths.
const NOT_INJURED = '(?!\\s+(?:people\\s+|persons\\s+|pessoas\\s+)?(?:injured|hurt|wounded|ferid[oa]s?))';

export function extractFatalities(text: string): number | undefined {
  const num = '(\\d{1,4}|' + Object.keys(NUMBER_WORDS).join('|') + ')';
  const value = (v: string) => NUMBER_WORDS[v.toLowerCase()] ?? Number(v);
  const patterns = [
    new RegExp(`\\b(?:kill(?:s|ed|ing)?|leaves?|left)\\s+(?:all\\s+)?${num}\\b${NOT_INJURED}`, 'i'),
    new RegExp(`\\b${num}\\s+(?:people\\s+|persons\\s+|passengers\\s+|pessoas\\s+)?(?:killed|dead|die[sd]?|fatalities|mortos?|mortas?|mortes|morrem|morreram|v[íi]timas fatais|morts?|tote?)\\b`, 'i'),
    new RegExp(`\\b(?:mata|matou|deixa|deixou)\\s+${num}\\b${NOT_INJURED}`, 'i'),
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m?.[1]) return value(m[1]);
  }
  // "la mort des deux pilotes" / "trois morts". French words stay apart ("six", "une" elsewhere).
  const frNum = '(\\d{1,4}|' + Object.keys(FRENCH_NUMBER_WORDS).join('|') + ')';
  const french = text.match(new RegExp(`\\bmort\\s+(?:de|des|d')\\s*${frNum}\\b|\\b${frNum}\\s+(?:morts?|tués?)\\b`, 'i'));
  const frValue = french?.[1] ?? french?.[2];
  if (frValue) return FRENCH_NUMBER_WORDS[frValue.toLowerCase()] ?? Number(frValue);
  // "Sex döda i flygolycka" / "To omkom" / "3 personer døde". Nordic number words stay apart:
  // "to" or "sex" read as numbers would break English text ("left to rot").
  const nordicNum = '(\\d{1,4}|' + Object.keys(NORDIC_NUMBER_WORDS).join('|') + ')';
  const nordic = text.match(
    new RegExp(`(?<![\\p{L}\\d])${nordicNum}\\s+(?:personer\\s+|mennesker\\s+|människor\\s+|piloter\\s+|pilotene\\s+|piloterna\\s+)?(?:döda|död|dödade|døde|omkom\\w*|omkomne|drept|dræbt|dræbte)(?!\\p{L})`, 'iu'),
  );
  if (nordic?.[1]) return NORDIC_NUMBER_WORDS[nordic[1].toLowerCase()] ?? Number(nordic[1]);
  // "matou cantor Rick e outros 4" / "killed the pilot and 3 others"
  const others = text.match(new RegExp(`\\b(?:matou|mata|kill(?:s|ed|ing)?)\\b[^.;]{0,60}?\\b(?:e outr[oa]s|and)\\s+${num}\\s*(?:others|outr|$|\\b)`, 'i'));
  if (others?.[1] && /\b(outr[oa]s|others)\b/i.test(others[0])) return value(others[1]) + 1;
  if (/\b(?:matou|mata|kill(?:s|ed|ing)?)\s+(?:o\s+|the\s+|its\s+)?(?:piloto|pilot)\b|\bpilot (?:was )?killed\b|\bpiloto morre\b/i.test(text)) return 1;
  // "with 6 aboard, no survivors" / "com 4 pessoas a bordo; não houve sobreviventes"
  const noSurvivors = /\b(no survivors|none survived|no one survived|nobody survived|all (?:were )?killed|sem sobreviventes|n[ãa]o houve sobreviventes|ningu[ée]m sobreviveu|todos morreram)\b/i;
  if (noSurvivors.test(text)) {
    const aboard = text.match(new RegExp(`\\b${num}\\s+(?:people\\s+|persons\\s+|passengers\\s+|pessoas\\s+|ocupantes\\s+)?(?:aboard|on board|a bordo)\\b`, 'i'));
    return aboard?.[1] ? value(aboard[1]) : undefined;
  }
  // Only survivors or injuries reported ("injuring 3", "no casualties", "piloto sobrevivente"): no deaths.
  if (/\b(no (?:one )?(?:injuries|hurt|injured)|no (?:casualties|fatalities|deaths)|injuring \d+|\d+ (?:people )?injured|sem feridos|sem mortos|(?:\d+|dois|duas|tr[êe]s|quatro|cinco) (?:pessoas )?ferid[oa]s|pessoas ficam feridas|ficam feridos|ficaram feridos|leaves? \d+ injured|ningu[ée]m (?:morreu|se feriu)|survive[ds]|sobrevive(?:u|ram|m)?|sobreviventes?|glimpflich|keine toten|aucune victime|sans faire de victimes?)\b/i.test(text)) return 0;
  return undefined;
}

const AIRCRAFT_MODEL =
  /\b((?:Cessna|Piper|Beechcraft|Beech|Embraer|Boeing|Airbus(?: Helicopters)?|Bombardier|Cirrus|Robinson|Bell|Sikorsky|Eurocopter|Diamond|Mooney|Pilatus|ATR|Antonov|Learjet|Gulfstream|Dassault|Textron|Tecnam|Let|De Havilland(?: Canada)?)[\s-]+[A-Z0-9][\w-]*(?:\s[A-Z0-9][\w-]*)?)/;

export function extractAircraft(text: string): string | undefined {
  return text.match(AIRCRAFT_MODEL)?.[1]?.trim();
}

const NAME_WORD = "[A-ZÀ-Ý][\\p{L}'’.-]*";
const CONNECTOR = '(?:\\s(?:de|do|da|dos|das|del|la|le|les|sur|am|im|upon|of)\\s|[\\s-])';
const PLACE = `${NAME_WORD}(?:${CONNECTOR}${NAME_WORD}){0,4}(?:,\\s*${NAME_WORD}(?:\\s${NAME_WORD}){0,3})?`;
const PREPOSITIONS = [
  'in', 'near', 'off', 'outside', 'over', 'into', 'at',
  'em', 'perto de', 'próximo a', 'próximo de', 'proximo a', 'no interior de', 'no', 'na',
  'à', 'près de', 'en', 'bei', 'nahe', 'nahe von',
  'i', 'ved', 'nær', 'vid', 'nära', 'utanför', 'utenfor', 'på',
  '(?:north|south|east|west|northeast|northwest|southeast|southwest|north-east|north-west|south-east|south-west) of',
];
const LOCATION_RE = new RegExp(`\\b(?:${PREPOSITIONS.join('|')})\\s+(?:the\\s+)?(${PLACE})`, 'gu');

const NOT_PLACES = new Set([
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'jan', 'feb', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  'janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro',
  'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado', 'domingo',
  'the', 'a', 'an', 'o', 'os', 'as', 'um', 'uma', 'ntsb', 'faa', 'cenipa', 'bea', 'aaib', 'atsb', 'tsb', 'bfu',
  'reuters', 'ap', 'bbc', 'cessna', 'piper', 'boeing', 'airbus', 'embraer', 'beechcraft', 'robinson', 'bell',
  'brasil', 'brazil', 'day', 'dia', 'video', 'vídeo', 'photos', 'fotos', 'live', 'update',
  'mandag', 'tirsdag', 'onsdag', 'torsdag', 'fredag', 'lørdag', 'søndag', 'måndag', 'tisdag', 'lördag', 'söndag',
  'nrk', 'svt', 'tass', 'xinhua', 'yonhap', 'kyodo', 'nhk', 'dgca', 'aaib', 'caac', 'araib', 'jtsb', 'nsia', 'shk',
]);

/** Removes the " - Outlet" suffix Google News appends to the title. */
export function cleanTitle(title: string): string {
  return title.replace(/\s+[-–|]\s+[^-–|]{2,40}$/, '').trim();
}

const BR_STATES: Record<string, string> = {
  AC: 'Acre', AL: 'Alagoas', AP: 'Amapá', AM: 'Amazonas', BA: 'Bahia', CE: 'Ceará', DF: 'Distrito Federal',
  ES: 'Espírito Santo', GO: 'Goiás', MA: 'Maranhão', MT: 'Mato Grosso', MS: 'Mato Grosso do Sul', MG: 'Minas Gerais',
  PA: 'Pará', PB: 'Paraíba', PR: 'Paraná', PE: 'Pernambuco', PI: 'Piauí', RJ: 'Rio de Janeiro', RN: 'Rio Grande do Norte',
  RS: 'Rio Grande do Sul', RO: 'Rondônia', RR: 'Roraima', SC: 'Santa Catarina', SP: 'São Paulo', SE: 'Sergipe', TO: 'Tocantins',
};
const US_STATES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut',
  DE: 'Delaware', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa',
  KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan',
  MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire',
  NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma',
  OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee',
  TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming',
  NSW: 'New South Wales, Australia', QLD: 'Queensland, Australia', NWT: 'Northwest Territories, Canada',
  'B.C': 'British Columbia, Canada', BC: 'British Columbia, Canada', QUE: 'Quebec, Canada', ONT: 'Ontario, Canada', ALTA: 'Alberta, Canada',
};
const PORTUGUESE = /\b(avi[aã]o|helic[oó]ptero|aeronave|queda|caiu|cai|mortos?|monomotor|ultraleve)\b/i;

/**
 * State codes (MG, SC, NSW...) become full names with the country, so the geocoder does not
 * mistake "MG" for Madagascar or "SC" for the Seychelles. Unknown codes (airports such as
 * LGA) are dropped.
 */
const CITY_CODES: Record<string, string> = {
  LA: 'Los Angeles, California, USA', NYC: 'New York City, USA', DC: 'Washington, D.C., USA', MIA: 'Miami, Florida, USA',
  BH: 'Belo Horizonte, Brasil', POA: 'Porto Alegre, Brasil',
};

/** AP-style state abbreviations ("Lafayette, La."), only used after a comma. */
const AP_STATES: Record<string, string> = {
  Ala: 'Alabama', Ariz: 'Arizona', Ark: 'Arkansas', Calif: 'California', Colo: 'Colorado', Conn: 'Connecticut',
  Del: 'Delaware', Fla: 'Florida', Ga: 'Georgia', Ill: 'Illinois', Ind: 'Indiana', Kan: 'Kansas', Ky: 'Kentucky',
  La: 'Louisiana', Md: 'Maryland', Mass: 'Massachusetts', Mich: 'Michigan', Minn: 'Minnesota', Miss: 'Mississippi',
  Mo: 'Missouri', Mont: 'Montana', Neb: 'Nebraska', Nev: 'Nevada', Okla: 'Oklahoma', Ore: 'Oregon', Pa: 'Pennsylvania',
  Tenn: 'Tennessee', Tex: 'Texas', Va: 'Virginia', Vt: 'Vermont', Wash: 'Washington', Wis: 'Wisconsin', Wyo: 'Wyoming',
};

function expandAbbreviations(place: string, portuguese: boolean): string | null {
  const expand = (code: string) => {
    const key = code.replace(/\.$/, '').toUpperCase();
    if (portuguese && BR_STATES[key]) return `${BR_STATES[key]}, Brasil`;
    if (US_STATES[key]) return US_STATES[key]!.includes(',') ? US_STATES[key]! : `${US_STATES[key]}, USA`;
    return null;
  };
  const isCode = (s: string) => /^[A-Z][A-Za-z.]{0,3}$/.test(s) && s.replace(/\./g, '').length <= 4 && s === s.toUpperCase()
    || /^(Que|Ont|Alta)\.?$/.test(s);
  // On their own these codes are usually cities ("crash in LA" = Los Angeles), not states.
  if (CITY_CODES[place]) return CITY_CODES[place]!;
  if (isCode(place)) return expand(place);
  const m = place.match(/^(.+),\s*([A-Za-z.]{2,5})$/);
  const ap = m && AP_STATES[m[2]!.replace(/\.$/, '')];
  if (m && ap) return `${m[1]}, ${ap}, USA`;
  if (m && isCode(m[2]!)) {
    const region = expand(m[2]!);
    return region ? `${m[1]}, ${region}` : m[1]!;
  }
  return place;
}

/** Location candidates, from most to least likely. */
export function extractLocations(text: string): string[] {
  const out: string[] = [];
  const portuguese = PORTUGUESE.test(text);
  for (const m of text.matchAll(LOCATION_RE)) {
    const raw = m[1]!.replace(/[.,;:]+$/, '').trim();
    const place = expandAbbreviations(raw, portuguese);
    if (!place) continue;
    const first = place.split(/[\s,]/)[0]!.toLowerCase();
    if (NOT_PLACES.has(first) || NOT_PLACES.has(place.toLowerCase())) continue;
    if (!out.includes(place)) out.push(place);
  }
  return out;
}

/** Shifts the date when the text says "yesterday" / "ontem". */
export function extractOccurredAt(text: string, publishedAt: Date | undefined, now: Date): Date {
  const base = publishedAt && publishedAt.getTime() <= now.getTime() ? publishedAt : now;
  if (/\b(yesterday|ontem|hier|gestern|i går|igår)(?![a-zæøåäö])/i.test(text)) return new Date(base.getTime() - 24 * 3600_000);
  return base;
}

/** Why an item was kept or dropped: low-cardinality labels for traces and evals. */
export type Verdict = 'relevant' | 'structured' | 'not_aircraft_crash' | 'off_topic' | 'earlier_year' | 'earlier_month';

export interface Analysis {
  relevant: boolean;
  verdict: Verdict;
  /** Location candidates, from most to least likely (before geocoding). */
  locations: string[];
  fatalities?: number;
  aircraft?: string;
}

/**
 * The whole rule-based decision for one news item, without I/O. The scanner and the
 * evals call this same function, so an eval measures exactly what production does.
 */
export function analyzeItem(item: Pick<RawItem, 'title' | 'summary' | 'publishedAt' | 'structured' | 'location' | 'aircraft' | 'fatalities'>): Analysis {
  const title = cleanTitle(item.title);
  const text = `${title}. ${item.summary ?? ''}`;
  let verdict: Verdict;
  if (item.structured) verdict = 'structured';
  else if (!isMannedCrash(text)) verdict = isOffTopic(text) ? 'off_topic' : 'not_aircraft_crash';
  else if (mentionsEarlierYear(title, item.publishedAt)) verdict = 'earlier_year';
  else if (mentionsEarlierMonth(title, item.publishedAt)) verdict = 'earlier_month';
  else verdict = 'relevant';
  const relevant = verdict === 'relevant' || verdict === 'structured';
  if (!relevant) return { relevant, verdict, locations: [] };
  return {
    relevant,
    verdict,
    locations: item.location ? [item.location, ...extractLocations(item.location)] : extractLocations(text),
    fatalities: item.fatalities ?? extractFatalities(text),
    aircraft: item.aircraft ?? extractAircraft(text),
  };
}
