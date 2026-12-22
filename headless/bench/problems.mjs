// Real sequential problems shared by the optimiser benchmarks.
import {createDesign, patchDesign, validateDesignInput} from '../headless/index.mjs';

export function achromatPair() {
  const d = createDesign({preset: 'singlet'}),
    template = d.surfaces[1];
  const row = (id, radius, thickness, material, stop = false) => ({
    ...structuredClone(template),
    id,
    comment: '',
    radius,
    thickness,
    material,
    semiDiameter: 12.5,
    stop,
    raw: [],
  });
  d.name = 'Achromat pair (N-SF5/N-BK7)';
  d.surfaces = [
    d.surfaces[0],
    row('s1', 129.94, 2.5, 'N-SF5', true),
    row('s2', 44.64, 6, 'N-BK7'),
    row('s3', -61.47, 5.63, 'AIR'),
    row('s4', 61.47, 6, 'N-BK7'),
    row('s5', -44.64, 2.5, 'N-SF5'),
    row('s6', -129.94, 43.7077, 'AIR'),
    d.surfaces.at(-1),
  ];
  d.aperture = {type: 'EPD', value: 22};
  d.fields = [
    {x: 0, y: 0, weight: 1},
    {x: 0, y: 1.5, weight: 1},
    {x: 0, y: 3, weight: 1},
  ];
  return validateDesignInput(d);
}
export const v = (id, property, min, max, step) => ({
  target: 'surface',
  id,
  property,
  min,
  max,
  ...(step ? {step} : {}),
});
export const problems = [
  {
    name: 'singlet: bending + focus, 2 fields, 3 variables',
    design: createDesign({preset: 'singlet'}),
    variables: [
      v('s1', 'radius', 20, 200, 20),
      v('s2', 'radius', -200, -20, 20),
      v('s2', 'thickness', 30, 70, 4),
    ],
    constraints: {minEdgeThickness: 1},
  },
  {
    name: 'doublet: 3 radii + focus, 2 fields, 4 variables',
    design: patchDesign(
      createDesign({preset: 'doublet'}),
      ['s1', 's2', 's3'].map(id => ({target: 'surface', id, semiDiameter: 6})),
    ),
    variables: [
      v('s1', 'radius', 15, 80, 5),
      v('s2', 'radius', -60, -10, 5),
      v('s3', 'radius', -400, -30, 20),
      v('s3', 'thickness', 35, 65, 3),
    ],
    constraints: {minEdgeThickness: 1, minCenterThickness: 1},
  },
  {
    name: 'achromat pair: 2 radii + 2 spacings, 3 fields, 4 variables',
    design: achromatPair(),
    variables: [
      v('s6', 'thickness', 35, 50, 2),
      v('s3', 'thickness', 1, 12, 1),
      v('s2', 'radius', 30, 70, 4),
      v('s5', 'radius', -70, -30, 4),
    ],
    constraints: {minCenterThickness: 1, minEdgeThickness: 1, minEdgeAirGap: 0.5},
  },
  {
    name: 'achromat pair: 6 radii + 2 spacings, 3 fields, 8 variables',
    design: achromatPair(),
    variables: [
      v('s1', 'radius', 60, 400, 30),
      v('s2', 'radius', 30, 70, 4),
      v('s3', 'radius', -150, -40, 10),
      v('s4', 'radius', 40, 150, 10),
      v('s5', 'radius', -70, -30, 4),
      v('s6', 'radius', -400, -60, 30),
      v('s3', 'thickness', 1, 12, 1),
      v('s6', 'thickness', 35, 50, 2),
    ],
    constraints: {minCenterThickness: 1, minEdgeThickness: 1, minEdgeAirGap: 0.5},
  },
];
