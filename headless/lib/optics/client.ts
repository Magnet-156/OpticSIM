export type TraceProgressEvent = {
  type: 'progress';
  id: number;
  phase: 'queued' | 'preparing' | 'tracing' | 'finalizing';
  completed?: number;
  total?: number;
  unit?: 'rays' | 'sources';
};
import {materializeFrame} from './compiled-frame.mjs';
import {translationPositions} from './placement-request.mjs';
import {coherentAudit, prepareCoherentScene} from './coherent-model.ts';
import type {Design} from './model';

export class OpticalEngine {
  worker: Worker;
  pending = new Map<
    number,
    {resolve: (v: any) => void; reject: (e: Error) => void; progress?: (event: TraceProgressEvent) => void}
  >();
  serial = 0;
  stopped = false;
  private compiledAuditRevision: number | undefined;
  private compiledAudit: any;
  private nonSequential = false;
  private design: unknown;
  private designRevision = 0;
  private coherentWorker?: Worker;
  constructor(onState: (state: string, message: string) => void, nonSequential = false) {
    this.nonSequential = nonSequential;
    this.worker = new Worker(
      nonSequential ? '/optical-runtime/nsc-worker.mjs' : '/optical-runtime/worker.mjs',
      {type: 'module'},
    );
    this.worker.onmessage = ({data}) => {
      if (data.type === 'status') onState('loading', data.message);
      else if (data.type === 'ready') onState('ready', 'Ready');
      else if (data.type === 'fatal') {
        onState('error', data.message);
        this.fail(data.message);
      } else if (data.type === 'progress') {
        this.report(this.pending.get(data.id)?.progress, data);
      } else if (data.id) {
        const call = this.pending.get(data.id);
        this.pending.delete(data.id);
        if (call) {
          if (data.type === 'error') call.reject(new Error(data.message));
          else {
            try {
              if (data.type === 'compiled-result') {
                if (data.audit !== undefined) {
                  this.compiledAudit = data.audit;
                  this.compiledAuditRevision = data.auditRevision;
                }
                if (this.compiledAuditRevision !== data.auditRevision || !this.compiledAudit)
                  throw new Error('The calculation reference is unavailable. Restart the engine.');
                const result = materializeFrame(data.packet, this.compiledAudit, {lazy: true});
                Object.assign(result, {executionEngine: 'compiled'});
                Object.defineProperty(result, 'audit', {value: this.compiledAudit});
                call.resolve(result);
              } else call.resolve(data.result);
            } catch (e) {
              call.reject(e instanceof Error ? e : new Error(String(e)));
            }
          }
        }
      }
    };
    this.worker.onerror = e => {
      onState(
        'error',
        e.message || 'The browser could not start the optical engine. Check the connection and retry.',
      );
      this.fail(
        e.message || 'The browser could not start the optical engine. Check the connection and retry.',
      );
    };
  }
  request(payload: object, onProgress?: (event: TraceProgressEvent) => void): Promise<any> {
    if (this.stopped) return Promise.reject(new Error('Engine stopped.'));
    if ('design' in payload && (payload.design as Design)?.coherent)
      return this.requestCoherent(payload as {design: Design; action: string; options?: any});
    const id = ++this.serial;
    let message: any = {id, payload},
      nextDesign = this.design,
      nextRevision = this.designRevision;
    // Immutable editor revisions are sent once. Repeated physical calculations
    // do not clone the complete material/coating library on every frame.
    if (this.nonSequential && 'design' in payload) {
      const {design, ...rest} = payload;
      if (design !== this.design) {
        nextDesign = design;
        nextRevision++;
        const positions = translationPositions(this.design, design);
        if (positions) message.placementPositions = positions;
        else message.design = design;
      }
      message.payload = rest;
      message.designRevision = nextRevision;
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject, progress: onProgress});
      try {
        if (onProgress) {
          message.reportProgress = true;
          this.report(onProgress, {type: 'progress', id, phase: 'queued'});
        }
        this.worker.postMessage(message);
        this.design = nextDesign;
        this.designRevision = nextRevision;
      } catch (e) {
        this.pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }
  private requestCoherent(payload: {design: Design; action: string; options?: any}): Promise<any> {
    try {
      const audit = coherentAudit(payload.design, payload.options);
      if (payload.action === 'inspect') return Promise.resolve(audit);
      if (payload.action !== 'trace')
        throw new Error('This analysis is unavailable in coherent Michelson mode.');
      if (audit.issues.length) throw new Error(audit.issues[0].message);
      const scene = prepareCoherentScene(payload.design, payload.options),
        id = ++this.serial;
      if (!this.coherentWorker) {
        this.coherentWorker = new Worker('/optical-runtime/coherent-worker.mjs', {type: 'module'});
        this.coherentWorker.onmessage = ({data}) => {
          const p = this.pending.get(data.id);
          if (!p) return;
          this.pending.delete(data.id);
          if (data.error) p.reject(new Error(data.error));
          else p.resolve(data);
        };
        this.coherentWorker.onerror = e => {
          this.coherentWorker?.terminate();
          this.coherentWorker = undefined;
          this.rejectAll(
            e.message || 'The coherent field worker could not start. Try the calculation again.',
          );
        };
      }
      return new Promise<any>((resolve, reject) => {
        this.pending.set(id, {resolve, reject});
        try {
          this.coherentWorker!.postMessage({id, scene});
        } catch (e) {
          this.pending.delete(id);
          reject(e);
        }
      }).then(data => {
        const field = data.result;
        return {
          executionEngine: 'coherent',
          coherent: field.metadata,
          elapsedMs: data.elapsedMs,
          audit,
          geometry: audit.geometry,
          detectors: field.detectors.map((d: any) => ({...d, coherent: true, hits: 0})),
          sources: audit.sources,
          paths: field.branches
            .filter((b: any) => b.centralRayPassedApertures)
            .map((b: any, i: number) => ({
              source: payload.design.coherent!.source,
              rayId: i,
              wavelength: scene.source.wavelengthMm * 1000,
              points: b.points,
            })),
          beam: null,
          metrics: {
            launched: 0,
            inputPower: scene.source.power,
            absorbedPower: 0,
            detectedPower: field.detectors.reduce((sum: number, d: any) => sum + d.power, 0),
          },
        };
      });
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }
  private report(callback: ((event: TraceProgressEvent) => void) | undefined, event: TraceProgressEvent) {
    try {
      callback?.(event);
    } catch {
      /* Display reporting cannot change the calculation. */
    }
  }
  private fail(message: string) {
    this.stopped = true;
    this.worker.terminate();
    this.coherentWorker?.terminate();
    this.rejectAll(message);
  }
  rejectAll(message: string) {
    for (const p of this.pending.values()) p.reject(new Error(message));
    this.pending.clear();
  }
  stop() {
    this.stopped = true;
    this.worker.terminate();
    this.coherentWorker?.terminate();
    this.rejectAll('Calculation cancelled.');
  }
}
