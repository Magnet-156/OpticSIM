import {layoutGraphByPosition} from './optical-graph-layout.ts';
import type {Design} from './model.ts';
import {recognizeImportedComponents} from './recognize-imported-components.ts';
import {suggestOpticalConnections} from './optical-graph-infer.ts';

/** Run after optical data hydration, once per newly opened prescription.
 * Native projects with an existing diagram retain deliberate edits/deletions.
 */
export function initializeImportedConnections(design: Design): Design {
  if (design.mode !== 'NSC' || !design.objects?.length || design.opticalGraph) return design;
  const grouped = recognizeImportedComponents(design);
  return {...grouped, opticalGraph: layoutGraphByPosition(grouped, suggestOpticalConnections(grouped).graph)};
}
