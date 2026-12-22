export interface PlacementPosition { object: number; xyz: [number, number, number]; }
export function translationPositions(previousDesign: unknown, nextDesign: unknown): PlacementPosition[] | null;
export function applyPlacementPositions<Design>(design: Design, positions: unknown): Design;
export function translateObjectPosition<Design>(design: Design, objectId: number, xyz: readonly number[]): Design;
export function translateObjectPositions<Design>(design: Design, positions: unknown): Design;
