// Synthetic vendor-style .zmx files for component tests. They imitate the
// layout of stock-lens downloads (vendor system records, POPS/COAT/display
// records on every surface, UTF-16 encoding) but describe made-up parts:
// they are NOT vendor data and carry no real part numbers.
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const zeros = n => Array(n).fill(0).join(' ');

/** ZMX-style prescription text. surfaces: [{radius, thickness, glass, semi, conic, type, params, comment, stop, extra}] */
export function vendorZmx({name, units = 'MM', enpd, surfaces, gcat = 'SCHOTT', backFocus}) {
  const lines = [
    'VERS 140124 258 36214',
    'MODE SEQ',
    `NAME ${name}`,
    'NOTE 0 SYNTHETIC TEST PART - NOT VENDOR DATA',
    'PFIL 0 0 0',
    `UNIT ${units} X W X CM MR CPMM`,
    `ENPD ${enpd}`,
    'ENVD 2.0E+1 1 0',
    'GFAC 0 0',
    `GCAT ${gcat}`,
    'RAIM 0 0 1 1 0 0 0 0 0',
    'PUSH 0 0 0 0 0 0',
    'SDMA 0 1 0',
    'FTYP 0 0 1 1 0 0 0',
    'ROPD 2',
    'PICB 1',
    `XFLN ${zeros(12)}`,
    `YFLN ${zeros(12)}`,
    `FWGN 1 ${zeros(11)}`,
    'WAVM 1 5.875618E-1 1',
    'PWAV 1',
    'POLS 1 0 1 0 0 1 0',
    'GLRS 1 0',
    'SURF 0',
    '  TYPE STANDARD',
    '  CURV 0.0 0 0 0 0 ""',
    `  HIDE ${zeros(10)}`,
    '  MIRR 2 0',
    '  DISZ INFINITY',
    '  DIAM 0 0 0 0 1 ""',
  ];
  surfaces.forEach((s, i) => {
    lines.push(`SURF ${i + 1}`);
    if (s.comment) lines.push(`  COMM ${s.comment}`);
    if (s.stop) lines.push('  STOP');
    lines.push(
      `  TYPE ${s.type ?? 'STANDARD'}`,
      `  CURV ${s.radius ? (1 / s.radius).toExponential(15) : '0.0'} 0 0 0 0 ""`,
      `  HIDE ${zeros(10)}`,
      '  MIRR 2 0',
      `  SLAB ${i + 1}`,
    );
    (s.params ?? []).forEach((a, j) => lines.push(`  PARM ${j + 1} ${a}`));
    lines.push(`  DISZ ${s.thickness}`);
    if (s.glass) lines.push(`  GLAS ${s.glass} 0 0 1.5 5.0E+1 0 0 0 0 0 0`);
    if (s.conic) lines.push(`  CONI ${s.conic}`);
    lines.push(`  DIAM ${s.semi} 0 0 0 1 ""`, `  POPS 0 0 0 0 0 0 0 0 1 1 1 1 0 0 0 0`);
    if (s.coat) lines.push(`  COAT ${s.coat}`);
    for (const record of s.extra ?? []) lines.push(`  ${record}`);
  });
  lines.push(
    `SURF ${surfaces.length + 1}`,
    '  TYPE STANDARD',
    '  CURV 0.0 0 0 0 0 ""',
    '  DISZ 0',
    `  DIAM ${backFocus ?? 0} 0 0 0 1 ""`,
    'BLNK',
    'TOL TOFF 0 0 0 0 0 0 0',
    'MNUM 1 1',
    'MOFF 0 1 "" 0 0 0 1 1 0 0.0 ""',
  );
  return lines.join('\r\n') + '\r\n';
}

/** UTF-16LE with BOM, as many vendor downloads are. */
export const utf16 = text => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);

// A made-up Sellmeier (AGF formula 2) glass that no built-in catalogue has.
export const SYN_GLASS = {name: 'SYN-TESTGLASS', K: [1.4, 0.2, 1.0], L: [0.008, 0.04, 100]};
export const synIndex = w =>
  Math.sqrt(1 + SYN_GLASS.K.reduce((sum, k, i) => sum + (k * w * w) / (w * w - SYN_GLASS.L[i]), 0));
export const SYN_AGF =
  [
    'CC Synthetic test catalogue - not vendor data',
    `NM ${SYN_GLASS.name} 2 0 ${synIndex(0.5875618).toFixed(6)} 45.0 0 0`,
    `CD ${SYN_GLASS.K.map((k, i) => `${k} ${SYN_GLASS.L[i]}`).join(' ')} 0 0 0 0`,
    'LD 0.35 2.5',
  ].join('\r\n') + '\r\n';

const pcx = (f, t, label) => ({
  name: `${label} synthetic plano-convex f=${f}`,
  enpd: 20,
  backFocus: 0.01,
  surfaces: [
    {
      comment: label,
      stop: true,
      radius: f * 0.5168,
      thickness: t,
      glass: 'N-BK7',
      semi: 12.7,
      coat: 'SYN-AR',
    },
    {radius: 0, thickness: f - t / 1.5168, semi: 12.7, coat: 'SYN-AR'},
  ],
});

/** The synthetic parts, by file name. */
export const PARTS = {
  'SYN-PCX-50.zmx': pcx(50, 5.3, 'SYN-PCX-50'),
  'SYN-PCX-100.zmx': pcx(100, 3.6, 'SYN-PCX-100'),
  'SYN-PCV-50.zmx': {
    name: 'SYN-PCV-50 synthetic plano-concave f=-50',
    enpd: 10,
    surfaces: [
      {comment: 'SYN-PCV-50', stop: true, radius: -25.84, thickness: 3, glass: 'N-BK7', semi: 12.7},
      {radius: 0, thickness: 10, semi: 12.7},
    ],
  },
  'SYN-ACH-50.zmx': {
    name: 'SYN-ACH-50 synthetic achromatic doublet f=50',
    enpd: 20,
    surfaces: [
      {
        comment: 'SYN-ACH-50',
        stop: true,
        radius: 28.59,
        thickness: 9,
        glass: 'N-BAF10',
        semi: 12.7,
        coat: 'SYN-AR',
      },
      {radius: -19.1, thickness: 2.5, glass: 'N-SF6HT', semi: 12.7},
      {radius: -249.56, thickness: 42.5, semi: 12.7, coat: 'SYN-AR'},
    ],
  },
  // The same plano-convex lens as SYN-PCX-50, in inches.
  'SYN-PCX-50-IN.zmx': {
    name: 'SYN-PCX-50-IN synthetic plano-convex f=50 (inch units)',
    units: 'IN',
    enpd: 20 / 25.4,
    surfaces: [
      {
        comment: 'SYN-PCX-50-IN',
        stop: true,
        radius: 25.84 / 25.4,
        thickness: 5.3 / 25.4,
        glass: 'N-BK7',
        semi: 0.5,
      },
      {radius: 0, thickness: (50 - 5.3 / 1.5168) / 25.4, semi: 0.5},
    ],
  },
  // Even asphere in the synthetic AGF glass (needs SYNTHETIC-TEST.AGF).
  'SYN-ASPH-8.zmx': {
    name: 'SYN-ASPH-8 synthetic asphere',
    enpd: 6,
    surfaces: [
      {
        comment: 'SYN-ASPH-8',
        stop: true,
        type: 'EVENASPH',
        radius: 4.5,
        conic: -0.6,
        params: [0, -1e-4, 2e-6, 0, 0, 0, 0, 0],
        thickness: 3,
        glass: SYN_GLASS.name,
        semi: 3.5,
      },
      {radius: -40, thickness: 6, semi: 3.5},
    ],
  },
  // A scattering surface changes the optics: extraction must be blocked.
  'SYN-SCATTER.zmx': {
    name: 'SYN-SCATTER synthetic lens with a scattering surface',
    enpd: 10,
    surfaces: [
      {
        comment: 'SYN-SCATTER',
        stop: true,
        radius: 25.84,
        thickness: 5.3,
        glass: 'N-BK7',
        semi: 12.7,
        extra: ['SCAT 1 0.5 0 0 0 0'],
      },
      {radius: 0, thickness: 46.5, semi: 12.7},
    ],
  },
};

/** Write the synthetic library: SYN-PCX-50 in UTF-16LE like a vendor download, the rest UTF-8. */
export async function writeVendorLibrary(directory, {agf = true} = {}) {
  await mkdir(directory, {recursive: true});
  for (const [file, part] of Object.entries(PARTS)) {
    const text = vendorZmx(part);
    await writeFile(join(directory, file), file === 'SYN-PCX-50.zmx' ? utf16(text) : text);
  }
  if (agf) await writeFile(join(directory, 'SYNTHETIC-TEST.AGF'), SYN_AGF);
  return directory;
}

/** Independent paraxial (y-nu) trace: EFL and BFL of [{radius, thickness, n}] where n is the index after the surface. */
export function paraxial(surfaces, n0 = 1) {
  let y = 1,
    nu = 0,
    n = n0;
  surfaces.forEach((s, i) => {
    const c = s.radius ? 1 / s.radius : 0;
    nu = nu - y * (s.n - n) * c;
    n = s.n;
    if (i < surfaces.length - 1) y += (s.thickness * nu) / n;
  });
  return {efl: -1 / nu, bfl: -y / nu};
}

/** A ZMX-style stock catalogue (.zmf, version 1001) holding the given
 * parts [{name, text, efl, enp, elements}]. The obfuscation is a keyed XOR,
 * so the same key stream encodes and decodes. For tests only. */
export function encodeZmf(parts) {
  const chunks = [Buffer.alloc(4)];
  chunks[0].writeUInt32LE(1001, 0);
  for (const part of parts) {
    const text = Buffer.from(part.text, 'latin1'),
      header = Buffer.alloc(144);
    header.write(part.name, 0, 100, 'latin1');
    [230607, part.elements ?? 1, 0, 0, 0, 0, text.length].forEach((v, i) =>
      header.writeUInt32LE(v, 100 + 4 * i),
    );
    header.writeDoubleLE(part.efl, 128);
    header.writeDoubleLE(part.enp ?? 10, 136);
    let iv = Math.cos(6 * part.efl + 3 * (part.enp ?? 10));
    iv = Math.cos(655 * (Math.PI / 180) * iv) + iv;
    const body = Buffer.alloc(text.length);
    for (let p = 0; p < text.length; p++)
      body[p] =
        text[p] ^
        (Number((13.2 * (iv + Math.sin(17 * (p + 3))) * (p + 1)).toExponential(8).slice(4, 7)) & 0xff);
    chunks.push(header, body);
  }
  return Buffer.concat(chunks);
}
