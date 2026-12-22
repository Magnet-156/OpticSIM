/** Selection order retains a primary component for the property inspector. */
export function selectComponentIds(current: number[], id: number, additive = false) {
  if (!additive) return [id];
  if (!current.includes(id)) return [...current, id];
  // Keep one primary component so the inspector and move tool remain usable.
  return current.length === 1 ? current : current.filter(value => value !== id);
}
