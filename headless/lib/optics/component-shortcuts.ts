/** Restrict deletion to a focused viewport or deliberately selected part row. */
export function isComponentDeleteKey(
  e: {
    key: string;
    defaultPrevented: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    repeat: boolean;
    isComposing?: boolean;
  },
  target: {closest: (selector: string) => unknown; isContentEditable?: boolean} | null,
) {
  if (
    e.defaultPrevented ||
    e.ctrlKey ||
    e.metaKey ||
    e.altKey ||
    e.repeat ||
    e.isComposing ||
    !['Delete', 'Backspace'].includes(e.key) ||
    !target ||
    target.isContentEditable
  )
    return false;
  if (
    target.closest(
      'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role=combobox],[role=slider],[role=menu],[role=dialog],a',
    )
  )
    return false;
  return !target.closest('button') || !!target.closest('[data-component-row]');
}
