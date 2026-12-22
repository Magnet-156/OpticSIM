import type {Design} from './model.ts';

export function editCoatingData(design: Design, name: string, text: string): Design {
  const index = design.dependencies?.findIndex(d => d.name === name) ?? -1;
  if (index < 0) throw new Error('Select an imported coating file.');
  const source = design.dependencies![index];
  if (source.kind !== 'coatings') throw new Error('Only readable coating definitions can be edited.');
  if (text.includes('\0') || new TextEncoder().encode(text).length > 25 * 1024 * 1024)
    throw new Error('Use a text coating file smaller than 25 MB.');
  const dependencies = [...design.dependencies!];
  dependencies[index] = {...source, originalText: source.originalText ?? source.text, text};
  return {...design, dependencies};
}

export function restoreCoatingData(design: Design, name: string): Design {
  const source = design.dependencies?.find(d => d.name === name);
  if (!source || source.originalText === undefined)
    throw new Error('This coating file has no saved edit to restore.');
  return editCoatingData(design, name, source.originalText);
}
