import type {ReactNode} from 'react';
export type Section = {id: string; order: number; panel: string; label: string; content: ReactNode};
type Snapshot = {sections: Section[]; active: string};
const empty: Snapshot = {sections: [], active: ''};
// Only the control-panel subscribers update. Publishing a view's controls must
// never rerender its owner, the dock tree, or the simulation controller.
export class ViewSettingsRegistry {
  private snapshot: Snapshot = empty;
  private listeners = new Set<() => void>();
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getSnapshot = () => this.snapshot;
  getServerSnapshot = () => empty;
  private emit(next: Snapshot) {
    this.snapshot = next;
    this.listeners.forEach(fn => fn());
  }
  set(section: Section) {
    const sections = this.snapshot.sections.some(s => s.id === section.id)
      ? this.snapshot.sections.map(s => (s.id === section.id ? section : s))
      : [...this.snapshot.sections, section];
    this.emit({sections, active: this.snapshot.active || section.panel});
  }
  remove(id: string) {
    const sections = this.snapshot.sections.filter(s => s.id !== id);
    this.emit({
      sections,
      active: sections.some(s => s.panel === this.snapshot.active)
        ? this.snapshot.active
        : (sections[0]?.panel ?? ''),
    });
  }
  activate(panel: string) {
    if (panel !== this.snapshot.active && this.snapshot.sections.some(s => s.panel === panel))
      this.emit({...this.snapshot, active: panel});
  }
}
