/** Pure parser for the six-logical-line Gradient 9 catalogue format.
 * Blank lines and full-line ! comments are skipped; coefficient text is retained.
 * No coefficient substitution, wavelength extrapolation or unit conversion occurs.
 */
export type Gradient9Coefficients = readonly [number, number, number, number, number];
export type Gradient9NumericRows = readonly [string, string, string, string, string];
export type Gradient9ErrorCode =
  | 'invalid-input'
  | 'malformed-record'
  | 'invalid-coefficient'
  | 'duplicate-name'
  | 'missing-material'
  | 'ambiguous-material'
  | 'invalid-alias';
export class Gradient9DataError extends Error {
  readonly code: Gradient9ErrorCode;
  readonly source?: string;
  readonly line?: number;
  readonly material?: string;
  readonly candidates?: readonly string[];
  constructor(
    code: Gradient9ErrorCode,
    message: string,
    details: {source?: string; line?: number; material?: string; candidates?: readonly string[]} = {},
  ) {
    super(message);
    this.name = 'Gradient9DataError';
    this.code = code;
    this.source = details.source;
    this.line = details.line;
    this.material = details.material;
    this.candidates = details.candidates;
  }
}
export type Gradient9Record = {
  readonly name: string;
  readonly source?: string;
  readonly line: number;
  readonly nameRow: string;
  readonly numericRows: Gradient9NumericRows;
  readonly coefficients: Gradient9Coefficients;
  /** Exact parsed binary64 coefficient identity; numeric spelling and signed zero do not distinguish laws. */
  readonly identity: string;
  /** Six logical rows, retaining original row text, with LF line endings and one final LF. */
  readonly block: string;
};
export type Gradient9Candidate = {text: string; source?: string};
export type Gradient9Selection = {record: Gradient9Record; matches: readonly Gradient9Record[]};
const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eEdD][+-]?\d+)?$/;
const normalizeName = (name: string) => name.trim().toUpperCase();
const location = (source: string | undefined, line: number) => `${source ?? 'Gradient 9 data'}, line ${line}`;

export function parseGradient9(text: string, source?: string): readonly Gradient9Record[] {
  if (typeof text !== 'string')
    throw new Gradient9DataError('invalid-input', 'Gradient 9 data must be text.', {source});
  const rows = text
    .replace(/^\uFEFF+/, '')
    .split(/\r\n|\r|\n/)
    .map((raw, index) => ({raw, text: raw.trim(), line: index + 1}))
    .filter(row => row.text && !row.text.startsWith('!'));
  if (rows.length % 6) {
    const start = rows[Math.floor(rows.length / 6) * 6];
    throw new Gradient9DataError(
      'malformed-record',
      `${location(source, start.line)}: expected a material name and five coefficient rows; this record has ${rows.length % 6} logical rows.`,
      {source, line: start.line, material: normalizeName(start.text)},
    );
  }
  const records: Gradient9Record[] = [],
    names = new Set<string>();
  for (let i = 0; i < rows.length; i += 6) {
    const header = rows[i],
      name = normalizeName(header.text);
    if (/[\x00-\x1f\x7f]/.test(name))
      throw new Gradient9DataError(
        'malformed-record',
        `${location(source, header.line)}: invalid material name.`,
        {source, line: header.line},
      );
    if (names.has(name))
      throw new Gradient9DataError(
        'duplicate-name',
        `${location(source, header.line)}: duplicate Gradient 9 material ${name}.`,
        {source, line: header.line, material: name},
      );
    names.add(name);
    const values = rows.slice(i + 1, i + 6).map(row => {
      const value = numeric.test(row.text) ? Number(row.text.replace(/[dD]/, 'e')) : NaN;
      if (!Number.isFinite(value))
        throw new Gradient9DataError(
          'invalid-coefficient',
          `${location(source, row.line)}: ${name} requires one finite decimal coefficient per row.`,
          {source, line: row.line, material: name},
        );
      return value;
    });
    const numericRows = Object.freeze(
      rows.slice(i + 1, i + 6).map(row => row.raw),
    ) as unknown as Gradient9NumericRows;
    const coefficients = Object.freeze(values) as unknown as Gradient9Coefficients;
    records.push(
      Object.freeze({
        name,
        source,
        line: header.line,
        nameRow: header.raw,
        numericRows,
        coefficients,
        identity: JSON.stringify(values.map(value => (value === 0 ? 0 : value))),
        block: [header.raw, ...numericRows].join('\n') + '\n',
      }),
    );
  }
  return Object.freeze(records);
}

export function extractGradient9(text: string, name: string, source?: string): Gradient9Record {
  const normalized = normalizeName(name),
    record = parseGradient9(text, source).find(record => record.name === normalized);
  if (!record)
    throw new Gradient9DataError(
      'missing-material',
      `${source ?? 'Gradient 9 data'}: no definition of ${normalized}.`,
      {source, material: normalized},
    );
  return record;
}

/** All supplied candidate catalogues are validated. Equivalent definitions keep all provenance. */
export function selectGradient9(candidates: readonly Gradient9Candidate[], name: string): Gradient9Selection {
  const normalized = normalizeName(name),
    matches = candidates.flatMap((candidate, index) =>
      parseGradient9(candidate.text, candidate.source ?? `Candidate ${index + 1}`).filter(
        record => record.name === normalized,
      ),
    );
  if (!matches.length)
    throw new Gradient9DataError(
      'missing-material',
      `No supplied Gradient 9 catalogue defines ${normalized}.`,
      {
        material: normalized,
        candidates: candidates.map((candidate, index) => candidate.source ?? `Candidate ${index + 1}`),
      },
    );
  if (matches.some(record => record.identity !== matches[0].identity))
    throw new Gradient9DataError(
      'ambiguous-material',
      `${normalized} has conflicting Gradient 9 coefficient definitions in ${matches.map(record => record.source).join(', ')}.`,
      {material: normalized, candidates: matches.map(record => record.source!)},
    );
  return Object.freeze({record: matches[0], matches: Object.freeze(matches)});
}

/** Rename only the logical name row. The five original numeric rows remain unchanged. */
export function renameGradient9(record: Gradient9Record, alias: string): string {
  if (typeof alias !== 'string' || !alias.trim() || /[\s"\x00-\x1f\x7f]/.test(alias))
    throw new Gradient9DataError(
      'invalid-alias',
      'An active Gradient 9 alias must be a nonempty single token without quotes or control characters.',
      {material: record.name},
    );
  return [alias.toUpperCase(), ...record.numericRows].join('\n') + '\n';
}
