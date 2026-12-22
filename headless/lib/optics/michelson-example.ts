import {graphForDesign} from './optical-graph-model.ts';
import {parseZmx} from './files.ts';
import {newNscObjectRecords} from './nsc-edit.ts';
import type {Design} from './model.ts';

export function michelsonExample(): Design {
  const records = (type: string, id: number, name: string, pose: number[], params: Record<number, number>) =>
    newNscObjectRecords(type, id).map(line =>
      line.startsWith(' NSOH')
        ? ` NSOH ${type} 0 0 ${name}`
        : line.startsWith(' NSOP')
          ? ` NSOP ${pose.join(' ')}${type === 'NSC_RBLK' ? ' MIRROR' : ''}`
          : line.startsWith(' NSOD')
            ? line.replace(
                /^( NSOD )(\d+)( )\S+/,
                (_all, a, n, b) =>
                  `${a}${n}${b}${
                    params[Number(n)] ??
                    newNscObjectRecords(type, id)
                      .find(l => l.startsWith(` NSOD ${n} `))!
                      .trim()
                      .split(/\s+/)[2]
                  }`,
              )
            : line,
    );
  const text = [
    'VERS 150205 1',
    'MODE NSC',
    'NAME Michelson interferometer',
    'UNIT MM',
    'ENVD 20 1',
    'FTYP 0 0 1 1',
    'WAVM 1 .785 1',
    'PWAV 1',
    'POLS 0 0 1 0 0 1 0',
    'SURF 0',
    ' TYPE STANDARD',
    ' DISZ 0',
    'SURF 1',
    ' TYPE NONSEQCO',
    ' PARM 0 0',
    ...records('NSC_SR2A', 1, 'Coherent plane wave', [0, 0, -50, 0, 0, 0], {
      3: 1,
      6: 2,
      7: 2,
      8: 0,
      9: 0,
      10: 0,
    }),
    ...records('NSC_RBLK', 2, 'Ideal 50/50 splitter', [0, 0, 0, 0, 45, 0], {1: 6, 2: 6, 3: 0, 4: 6, 5: 6}),
    ...records('NSC_RBLK', 3, 'Mirror A', [0, 0, 50, 0, 0.02, 0], {1: 6, 2: 6, 3: 0, 4: 6, 5: 6}),
    ...records('NSC_RBLK', 4, 'Mirror B', [-50, 0, 0, 0, 90, 0], {1: 6, 2: 6, 3: 0, 4: 6, 5: 6}),
    ...records('NSC_DETE', 5, 'Interference output', [30, 0, 0, 0, 90, 0], {
      1: 4,
      2: 4,
      3: 256,
      4: 256,
      10: 1,
    }),
    ...records('NSC_DETE', 6, 'Return-port monitor', [0, 0, -30, 0, 180, 0], {
      1: 4,
      2: 4,
      3: 256,
      4: 256,
      10: 1,
    }),
    ' DISZ 0',
    ' DIAM 0',
    '',
  ].join('\r\n');
  const d = parseZmx(text, 'Michelson interferometer.zmx');
  const next: Design = {
    ...d,
    coherent: {
      version: 1,
      mode: 'ideal-michelson',
      source: 1,
      splitter: 2,
      mirrors: [3, 4],
      detectors: [5, 6],
      edgeSamples: 4,
    },
    motion: {
      version: 1,
      objects: [3],
      anchor: 3,
      kind: 'translate',
      space: 'local',
      axis: 'z',
      from: 0,
      to: 0.0003925,
      duration: 4,
      fps: 25,
      curve: 'linear',
      loop: true,
      detectorObject: 5,
    },
  };
  return {...next, opticalGraph: graphForDesign(next)};
}
