import {createDesign, validateDesignInput} from '../../headless/design.mjs';

/** Two facing cemented doublets after the ray-optics 55278 fixture, with
 * current Schott glasses (N-SF5/N-BK7) and three fields. */
export function achromatPair() {
  const d = createDesign({preset: 'singlet'});
  const template = d.surfaces[1];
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
