import {createInterface} from 'node:readline';
import {describeDesign} from './design.mjs';
import {errorObject, provenance, guide} from './api.mjs';
import {operations, schemaDocument} from './schema.mjs';
import {exportDesign} from './design.mjs';
import {OwbError} from './errors.mjs';

const reference = {
  designId: {
    type: 'string',
    description:
      'Handle returned by create/import/edit/insert/replace/glass/evaluate/sweep/optimize in this running session.',
  },
  design: {type: 'object', description: 'Alternatively, a complete Optical Workbench native design.'},
};
const exposed = [
  'guide',
  'catalog',
  'status',
  'create',
  'import',
  'load',
  'describe',
  'report',
  'edit',
  'validate',
  'inspect',
  'trace',
  'raman',
  'layout',
  'wavefront',
  'mtf',
  'transmission',
  'geometry',
  'material',
  'diffraction',
  'library',
  'component',
  'insert',
  'replace',
  'evaluate',
  'sweep',
  'optimize',
  'verify',
  'tolerance',
  'glass',
  'export',
];
const retains = {
  create: 'result',
  import: 'result',
  edit: 'result',
  evaluate: 'bestDesign',
  sweep: 'bestDesign',
  optimize: 'bestDesign',
  glass: 'design',
  insert: 'design',
  replace: 'design',
  load: 'design',
  component: 'component',
};
const LIMIT = 128;
// How often a running tool call reports progress to a client that asked for it.
const PROGRESS_MS = 1000;
// Operations that use the engine are the ones that take a time limit.
const usesEngine = operation =>
  Object.hasOwn(operations, operation) && Object.hasOwn(operations[operation].input.properties, 'timeoutMs');

function tool(name) {
  const {description, input} = operations[name];
  const properties = {...input.properties};
  let required = [...input.required];
  if (Object.hasOwn(properties, 'design')) {
    delete properties.design;
    Object.assign(properties, reference);
    required = required.filter(key => key !== 'design');
  }
  if (Object.hasOwn(properties, 'component')) {
    properties.componentId = {type: 'string', description: 'Handle returned by owb_component.'};
    required = required.filter(key => key !== 'component');
  }
  const note =
    retains[name] === 'result'
      ? ' Returns a new designId; earlier handles stay available.'
      : retains[name] === 'design'
        ? ' Returns a new designId for the resulting design.'
        : retains[name] === 'component'
          ? ' Returns a componentId (a design handle) for insert/replace.'
          : retains[name]
            ? ' A feasible best design is retained as a new designId.'
            : '';
  return {
    name: `owb_${name}`,
    description:
      description +
      note +
      (Object.hasOwn(reference, 'designId') && Object.hasOwn(properties, 'designId')
        ? ' Give designId or design.'
        : ''),
    inputSchema: {type: 'object', properties, required, additionalProperties: false},
    annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false},
  };
}
export const tools = [
  ...exposed.map(tool),
  {
    name: 'owb_list',
    description: 'List the design handles held by this session.',
    inputSchema: {type: 'object', properties: {}, required: [], additionalProperties: false},
    annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false},
  },
  {
    name: 'owb_release',
    description: 'Release one in-memory design handle; exported files remain with the caller.',
    inputSchema: {
      type: 'object',
      properties: {designId: {type: 'string'}},
      required: ['designId'],
      additionalProperties: false,
    },
    annotations: {readOnlyHint: true, destructiveHint: false, openWorldHint: false},
  },
];

const instructions =
  'Code-first local optical toolkit based on Optical Workbench v48 (not synchronised with the hosted v56 site). Read owb_guide (or the owb://guide resources) once. Your own ZMX designs: owb_load (records you review in allowRecords; glasses from the GCAT catalogues of the file in OWB_CATALOG_DIR/Glasscat). Typical loop: owb_create/owb_load -> owb_report (first-order data, per-field RMS, geometry problems, focus check, suggestions) -> owb_edit, or stock parts via owb_library (vendor .zmx files, or the Stockcat catalogues of OWB_CATALOG_DIR) -> owb_component -> owb_insert/owb_replace -> owb_optimize (objective.fields "all", pupilSampling "gaussian", algorithm "dls", geometry constraints; solves hold the focal length/f-number and focus exactly; objective.metric "wavefront" near the diffraction limit) -> owb_verify -> owb_wavefront/owb_mtf (owb_transmission for Fresnel, coating and glass losses) -> owb_tolerance -> owb_export. Handles are session-local (max 128): export before stopping and release unused ones. Geometry uses design units, wavelengths micrometres, engine results mm and W. Glass data is never substituted: unresolved vendor glasses need their AGF catalogue. NSC: build with owb_edit (objects with every field and coatings, fibre bundles, catalogue parts as lens objects; see owb_guide nsc), check owb_inspect envelope/boxOverlaps and look at owb_layout (an SVG picture of parts and rays), and use objective.metric "fiberPower" for fibre coupling; reuse one session, since prepared scenes are kept across seeds and ray counts. For Raman use owb_guide topic "raman", owb_describe → ramanSetup, and owb_raman with summary true. NSC detector RMS is pixel-grid based (check rmsInPixels). Errors carry code/retryable/hint. Long calls (optimize, tolerance) do not block ping or other calls and report progress when the request carries a progress token (the engine requests of the session since the call began; the message says when other calls are counted too); a cancelled call keeps no design; reports list candidates the engine could not evaluate under engineFailures. MCP reads local files you name (import by text, component/library by path) but never writes to disk.';

const GUIDE_TOPICS = operations.guide.input.properties.topic.enum;
const text = value => ({type: 'text', text: value});
/** Workflow prompts: a complete, checkable procedure the agent can follow. */
const prompts = {
  improve_design: {
    description:
      'Improve a sequential design end to end: report, optimise with constraints, verify, tolerance, and say what is proven.',
    arguments: [
      {name: 'designId', description: 'Design handle (create/import first).', required: true},
      {
        name: 'goal',
        description: 'What to improve, e.g. "all-field RMS at f/4 with total track <= 60 mm".',
        required: false,
      },
    ],
    render: ({designId, goal}) => `Improve design ${designId}${goal ? ` with this goal: ${goal}` : ''}.
1. owb_report {designId}. Note first-order data, per-field gaussianRms, geometry problems, the focus check and the suggestions.
2. Choose variables: radii (or curvature for surfaces that may go flat), thicknesses and air gaps, plus the image distance. Give bounds that are physically sensible and add constraints: minCenterThickness, minEdgeThickness, minEdgeAirGap, maxTotalTrack as the goal requires. Hold the focal length or f-number exactly with a solve ({type:"efl"|"fNumber", surface, value} on a curvature that is not a variable) and, if wanted, the paraxial focus ({type:"focus", surface}); or bound them with constraints efl/bfl/fNumber [min, max].
3. owb_optimize {designId, variables, solves, objective:{fields:"all"}, options:{pupilSampling:"gaussian"}, algorithm:"dls", constraints, verify:true}. If the report shows the system near the diffraction limit (RMS spot within two Airy radii), optimise objective.metric "wavefront" instead and judge with owb_wavefront and owb_mtf. If the result reports variables on bounds or active constraints, say so; try starts:4 only if the problem looks multimodal.
4. owb_verify the bestDesignId (denser sampling, all fields). Compare with the baseline report; a result that loses rays is not an improvement.
5. owb_tolerance with realistic radius/thickness, element decentre/tilt and glass index/abbe deviations and a focus compensator; report percentiles and yield.
6. owb_report the final design and owb_export it. Summarise verified numbers, assumptions and what remains unproven.`,
  },
  swap_vendor_part: {
    description:
      'Replace (or add) an element with a stock part from a local folder of vendor .zmx files, refocus, and compare with the original.',
    arguments: [
      {name: 'designId', description: 'Design handle.', required: true},
      {
        name: 'directory',
        description: 'Folder with vendor .zmx files (and any .agf catalogues they need).',
        required: true,
      },
      {
        name: 'element',
        description: 'Surface range to replace, e.g. "s1..s3" (omit to add a part).',
        required: false,
      },
      {
        name: 'requirement',
        description: 'What the part must provide, e.g. "f 45-55 mm, diameter <= 25.4 mm, achromat".',
        required: false,
      },
    ],
    render: ({
      designId,
      directory,
      element,
      requirement,
    }) => `Find a stock part in ${directory} for design ${designId}${element ? ` to replace ${element}` : ''}${requirement ? ` (${requirement})` : ''}.
1. owb_report {designId}: note the element's paraxial role (EFL, clear diameter, glasses) and the per-field RMS to beat.
2. owb_library {directory, efl:[min,max], diameter:[min,max], type} (without directory: the Stockcat folder of OWB_CATALOG_DIR, thousands of stock parts from many vendors). Entries list paraxial EFL/BFL in mm, type, glasses and status. Parts with status glass-missing need the vendor AGF catalogue in the folder; never substitute a glass.
3. owb_component {file: <directory>/<entry.file>} (stock catalogues: add part: entry.part). Read audit.dropped (vendor records not carried over), audit.glassSources and properties; for catalogue parts properties.catalogueCheck must agree.
4. owb_replace {designId, componentId, from, to} (or owb_insert {designId, componentId, before, gapBefore, gapAfter}). Try flip:true as well: stock lenses are usually best with the more curved side towards the collimated beam.
5. Refocus: owb_optimize with the gaps before/after the part and the image distance as variables (vendor radii stay fixed), objective fields "all", pupilSampling "gaussian", algorithm "dls", minEdgeAirGap constraints.
6. owb_verify both the original and the new design; compare per-field RMS, total track and vignetting. Recommend a part only on verified numbers and list the alternatives you tried.`,
  },
  tolerance_review: {
    description:
      'Tolerance a finished sequential design with manufacturing, alignment and glass deviations and a focus compensator.',
    arguments: [{name: 'designId', description: 'Design handle.', required: true}],
    render: ({designId}) => `Tolerance design ${designId}.
1. owb_report {designId} to get the elements (surface ranges) and glasses.
2. owb_tolerance {designId, objective:{fields:"all"}, options:{pupilSampling:"gaussian"}, tolerances, compensators, trials, seed, spec} with tolerances such as:
   {target:"surface", id, property:"radius", relative:0.002} and {target:"surface", id, property:"thickness", delta:0.05} for every optical surface;
   {target:"element", from, to, property:"decenter.y", delta:0.05} and {target:"element", from, to, property:"tilt.x", delta:0.05} (degrees) for each element;
   {target:"glass", name, property:"index", delta:0.0005} and {target:"glass", name, property:"abbe", delta:<0.5% of Vd>} for each glass;
   compensators: the image distance as a bounded thickness variable. Use a fixed seed and at least 100 trials.
3. Report the nominal value, the sensitivity ranking (largest first), the RSS estimate, Monte Carlo percentiles and yield against spec, and the warnings (for example paraxial aiming with a decentred stop).
4. To set the tolerances themselves, run owb_tolerance with trials:0 and budget:{relative:0.02}: inverse.rows give the largest deviation per tolerance within that loss, tightest first.`,
  },
};

export class McpSession {
  /** progressMs: how often a running call reports progress (tests shorten it). */
  constructor(workbench, {progressMs = PROGRESS_MS} = {}) {
    this.workbench = workbench;
    this.designs = new Map();
    this.nextId = 1;
    this.initialized = false;
    this.progressMs = progressMs;
    // Tool calls in flight (see handle) and the handle slots held by those
    // that will retain a design when they finish.
    this.calls = new Set();
    this.reserved = 0;
  }
  /** Refuse a new handle when held designs and reserved slots fill the table. */
  checkRoom() {
    if (this.designs.size + this.reserved < LIMIT) return;
    throw new OwbError(
      'RESOURCE_LIMIT',
      this.reserved
        ? `Session holds ${this.designs.size} designs and ${this.reserved === 1 ? 'a running call will add one' : `${this.reserved} running calls will each add one`} (limit ${LIMIT}). Export and release unused handles, or wait for the running calls.`
        : `Session holds ${LIMIT} designs. Export and release unused handles before creating another.`,
    );
  }
  retain(design, origin) {
    this.checkRoom();
    const designId = `design_${this.nextId++}`;
    this.designs.set(designId, {design, origin, created: new Date().toISOString()});
    return {designId, description: describeDesign(design)};
  }
  resolve(args) {
    if (args.designId !== undefined && args.design !== undefined)
      throw new OwbError('INVALID_REQUEST', 'Provide exactly one of designId or design.');
    if (args.design !== undefined) return args.design;
    if (typeof args.designId !== 'string' || !this.designs.has(args.designId))
      throw new OwbError(
        'UNKNOWN_HANDLE',
        'Unknown designId. Create/import a design in this session, or supply design.',
        {details: {held: [...this.designs.keys()]}},
      );
    return this.designs.get(args.designId).design;
  }
  /** Guide sections, the operation schema and every held design (native JSON). */
  resources() {
    return [
      {
        uri: 'owb://guide',
        name: 'Agent guide',
        description: 'How to use Optical Workbench in a design loop (all sections).',
        mimeType: 'text/markdown',
      },
      ...GUIDE_TOPICS.map(topic => ({
        uri: `owb://guide/${topic}`,
        name: `Agent guide: ${topic}`,
        mimeType: 'text/markdown',
      })),
      {
        uri: 'owb://schema',
        name: 'Operation schema',
        description: 'JSON Schemas of every operation.',
        mimeType: 'application/json',
      },
      ...[...this.designs].map(([designId, entry]) => ({
        uri: `owb://design/${designId}`,
        name: `${designId}: ${entry.design.name}`,
        description: `${entry.origin}, ${entry.created}`,
        mimeType: 'application/json',
      })),
    ];
  }
  async readResource(uri) {
    if (typeof uri !== 'string') throw new OwbError('INVALID_REQUEST', 'uri is required.');
    if (uri === 'owb://guide') return {uri, mimeType: 'text/markdown', text: (await guide()).text};
    let m = uri.match(/^owb:\/\/guide\/(\w+)$/);
    if (m && GUIDE_TOPICS.includes(m[1]))
      return {uri, mimeType: 'text/markdown', text: (await guide(m[1])).text};
    if (uri === 'owb://schema')
      return {uri, mimeType: 'application/json', text: JSON.stringify(schemaDocument())};
    m = uri.match(/^owb:\/\/design\/(design_\d+)$/);
    if (m && this.designs.has(m[1]))
      return {uri, mimeType: 'application/json', text: exportDesign(this.designs.get(m[1]).design, 'native')};
    throw new OwbError('UNKNOWN_HANDLE', `Resource not found: ${uri}.`);
  }
  /** The client cancelled a running tool call (notifications/cancelled): from
   * now on it reports no progress and its result designs are not retained.
   * The calculation itself cannot be interrupted. True when such a call runs. */
  cancel(id) {
    let found = false;
    for (const state of this.calls)
      if (state.id === id) {
        state.cancelled = true;
        clearInterval(state.timer);
        // It will keep nothing, so its handle slot is free from now on.
        state.giveBack?.();
        found = true;
      }
    return found;
  }
  /** state: the entry of this call in this.calls when it came through handle(). */
  async call(name, args = {}, state = {}) {
    const definition = tools.find(t => t.name === name);
    if (!definition) throw new OwbError('INVALID_REQUEST', `Unknown tool ${name}.`);
    if (!args || typeof args !== 'object' || Array.isArray(args))
      throw new OwbError('INVALID_REQUEST', 'Tool arguments must be an object.');
    for (const key of Object.keys(args))
      if (!Object.hasOwn(definition.inputSchema.properties, key))
        throw new OwbError('INVALID_REQUEST', `Unknown argument ${key}.`, {
          details: {allowed: Object.keys(definition.inputSchema.properties)},
        });
    for (const key of definition.inputSchema.required ?? [])
      if (!Object.hasOwn(args, key)) throw new OwbError('INVALID_REQUEST', `Missing argument ${key}.`);
    const operation = name.slice(4);
    if (operation === 'release') {
      if (!this.designs.delete(args.designId)) throw new OwbError('UNKNOWN_HANDLE', 'Unknown designId.');
      return {released: args.designId, held: this.designs.size};
    }
    if (operation === 'list')
      return {
        designs: [...this.designs].map(([designId, entry]) => ({
          designId,
          name: entry.design.name,
          mode: entry.design.mode ?? 'SEQ',
          origin: entry.origin,
          created: entry.created,
        })),
        limit: LIMIT,
      };
    // A call that will retain a design holds a handle slot from before its
    // calculation starts, so calls that run at the same time cannot overfill
    // the table: the one without a slot is refused here, before any work,
    // instead of losing a finished result.
    let reserved = false;
    const giveBack = () => {
      if (reserved) this.reserved--;
      reserved = false;
    };
    if (retains[operation]) {
      this.checkRoom();
      this.reserved++;
      reserved = true;
      state.giveBack = giveBack;
    }
    try {
      const request = {...args, operation};
      delete request.designId;
      delete request.componentId;
      if (args.componentId !== undefined && args.component !== undefined)
        throw new OwbError('INVALID_REQUEST', 'Provide exactly one of componentId or component.');
      if (args.componentId !== undefined) {
        if (!this.designs.has(args.componentId)) throw new OwbError('UNKNOWN_HANDLE', 'Unknown componentId.');
        request.component = this.designs.get(args.componentId).design;
      }
      if (
        Object.hasOwn(operations[operation].input.properties, 'component') &&
        request.component === undefined
      )
        throw new OwbError('INVALID_REQUEST', 'Missing component or componentId.');
      if (
        Object.hasOwn(operations[operation].input.properties, 'design') &&
        (args.designId !== undefined ||
          args.design !== undefined ||
          operations[operation].input.required.includes('design'))
      )
        request.design = this.resolve(args);
      const result = await this.workbench.execute(request);
      // The slot now goes to the result: nothing is awaited from here to retain().
      giveBack();
      if (state.cancelled)
        throw new OwbError('REQUEST_FAILED', 'The call was cancelled; its result was not kept.');
      const origin = args.designId ? `${operation} of ${args.designId}` : operation;
      if (retains[operation] === 'result') return this.retain(result, origin);
      if (retains[operation] === 'component') {
        const {component, ...report} = result;
        const {designId, description} = this.retain(component, `component ${report.provenance?.file ?? ''}`);
        return {...report, componentId: designId, designId, description};
      }
      if (retains[operation] === 'design') {
        const {design, ...report} = result;
        const {designId, description} = this.retain(design, origin);
        return {...report, designId, description};
      }
      if (retains[operation] && result.bestDesign) {
        const {bestDesign, ...report} = result;
        const {designId, description} = this.retain(bestDesign, `best of ${origin}`);
        return {...report, designId, bestDesignId: designId, description};
      }
      if (retains[operation]) {
        const {bestDesign, ...report} = result;
        return report;
      }
      return result;
    } finally {
      giveBack();
    }
  }
  /** notify(message): sends a notification to the client (progress of a tool
   * call whose request carried params._meta.progressToken). */
  async handle(message, {notify} = {}) {
    const candidateId = message?.id;
    const validId =
      candidateId === null ||
      typeof candidateId === 'string' ||
      (typeof candidateId === 'number' && Number.isFinite(candidateId));
    const id = validId ? candidateId : null;
    const fail = (code, message) => ({jsonrpc: '2.0', id, error: {code, message}});
    if (
      !message ||
      typeof message !== 'object' ||
      Array.isArray(message) ||
      message.jsonrpc !== '2.0' ||
      typeof message.method !== 'string'
    )
      return fail(-32600, 'Invalid JSON-RPC request.');
    if (!Object.hasOwn(message, 'id')) return null;
    if (!validId) return fail(-32600, 'JSON-RPC id must be a string, number or null.');
    if (message.method === 'initialize') {
      this.initialized = true;
      const versions = ['2025-06-18', '2025-03-26', '2024-11-05'];
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: versions.includes(message.params?.protocolVersion)
            ? message.params.protocolVersion
            : versions[0],
          serverInfo: {name: 'optical-workbench-headless', version: provenance.headlessVersion},
          capabilities: {tools: {}, resources: {}, prompts: {}},
          instructions,
        },
      };
    }
    if (message.method === 'server/discover') {
      this.initialized = true;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          supportedVersions: ['2026-07-28'],
          capabilities: {tools: {}, resources: {}, prompts: {}},
          serverInfo: {name: 'optical-workbench-headless', version: provenance.headlessVersion},
          provenance,
        },
      };
    }
    if (message.method === 'ping') return {jsonrpc: '2.0', id, result: {}};
    if (!this.initialized) return fail(-32002, 'Initialize this session first.');
    if (message.method === 'tools/list') return {jsonrpc: '2.0', id, result: {tools}};
    if (message.method === 'resources/list')
      return {jsonrpc: '2.0', id, result: {resources: this.resources()}};
    if (message.method === 'resources/read') {
      try {
        return {jsonrpc: '2.0', id, result: {contents: [await this.readResource(message.params?.uri)]}};
      } catch (e) {
        return fail(-32002, e.message);
      }
    }
    if (message.method === 'prompts/list')
      return {
        jsonrpc: '2.0',
        id,
        result: {
          prompts: Object.entries(prompts).map(([name, {description, arguments: args}]) => ({
            name,
            description,
            arguments: args,
          })),
        },
      };
    if (message.method === 'prompts/get') {
      const name = message.params?.name,
        args = message.params?.arguments ?? {};
      if (!Object.hasOwn(prompts, name))
        return fail(-32602, `Unknown prompt ${name}. Prompts: ${Object.keys(prompts).join(', ')}.`);
      if (
        !args ||
        typeof args !== 'object' ||
        Array.isArray(args) ||
        Object.values(args).some(v => typeof v !== 'string')
      )
        return fail(-32602, 'Prompt arguments must be strings.');
      const missing = prompts[name].arguments.filter(a => a.required && !args[a.name]).map(a => a.name);
      if (missing.length) return fail(-32602, `Missing prompt arguments: ${missing.join(', ')}.`);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          description: prompts[name].description,
          messages: [{role: 'user', content: text(prompts[name].render(args))}],
        },
      };
    }
    if (message.method !== 'tools/call') return fail(-32601, 'Method not found.');
    if (!tools.some(t => t.name === message.params?.name)) return fail(-32602, 'Unknown tool name.');
    // This call's entry among the running ones. shared: another call that
    // uses the engine ran during this one, so the session's request counter
    // no longer counts this call's work alone.
    const state = {
      id,
      engine: usesEngine(message.params.name.slice(4)),
      shared: false,
      cancelled: false,
      timer: undefined,
    };
    if (state.engine) for (const other of this.calls) if (other.engine) other.shared = state.shared = true;
    this.calls.add(state);
    // Progress: the engine requests started in this session since this call
    // began (a real count of work, sent only when it has grown). The counter
    // is the engine's, so the message says when other calls are in it too.
    const token = message.params?._meta?.progressToken,
      counter = () => this.workbench.engine?.counters?.requests ?? 0;
    if (notify && (typeof token === 'string' || typeof token === 'number')) {
      const from = counter();
      let sent = 0;
      state.timer = setInterval(() => {
        const done = counter() - from;
        if (state.cancelled || done <= sent) return;
        sent = done;
        notify({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: {
            progressToken: token,
            progress: done,
            message:
              `${done} engine request${done === 1 ? '' : 's'}` +
              (state.shared ? ' in this session since this call began, other calls included' : ''),
          },
        });
      }, this.progressMs);
      state.timer.unref?.();
    }
    try {
      const value = await this.call(message.params.name, message.params.arguments ?? {}, state);
      return {
        jsonrpc: '2.0',
        id,
        result: {content: [{type: 'text', text: JSON.stringify(value)}], isError: false},
      };
    } catch (e) {
      return {
        jsonrpc: '2.0',
        id,
        result: {content: [{type: 'text', text: JSON.stringify({error: errorObject(e)})}], isError: true},
      };
    } finally {
      clearInterval(state.timer);
      this.calls.delete(state);
    }
  }
}

/** Serve MCP on stdio. Requests are dispatched as they arrive and answered as
 * they finish, so a long tool call does not hold up ping, status or other
 * calls (the engine queues its own work). A call whose request carried a
 * progress token reports progress while it runs. notifications/cancelled
 * suppresses the response of a request that is still running, stops its
 * progress reports and keeps its result designs out of the session; the
 * calculation itself cannot be interrupted and runs to its end. When the
 * client closes its reading end the server stops quietly: nothing can be
 * answered any more. */
export async function serveMcp(workbench, {input = process.stdin, output = process.stdout, progressMs} = {}) {
  const session = new McpSession(workbench, {progressMs}),
    lines = createInterface({input, crlfDelay: Infinity});
  // The output closed under us (EPIPE: the client went away): stop reading
  // and end without a trace. Any other output error ends the session with it.
  let gone = false,
    failure = null;
  const lost = error => {
    if (!['EPIPE', 'ERR_STREAM_DESTROYED', 'ERR_STREAM_WRITE_AFTER_END', 'ECONNRESET'].includes(error?.code))
      failure = error;
    gone = true;
    lines.close();
  };
  output.on('error', lost);
  const send = message => {
    if (!gone) output.write(JSON.stringify(message) + '\n');
  };
  const running = new Map(),
    cancelled = new Set();
  let serial = 0;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      if (Buffer.byteLength(line) > 32 * 1024 * 1024) throw new Error('Message too large.');
      message = JSON.parse(line);
    } catch (e) {
      send({jsonrpc: '2.0', id: null, error: {code: -32700, message: e.message}});
      continue;
    }
    if (message?.method === 'notifications/cancelled' && !Object.hasOwn(message, 'id')) {
      const id = message.params?.requestId;
      if ([...running.values()].some(entry => entry.id === id)) {
        cancelled.add(id);
        session.cancel(id);
      }
      continue;
    }
    const key = ++serial,
      id = message?.id;
    const task = session
      .handle(message, {notify: send})
      .then(
        reply => reply,
        e => ({jsonrpc: '2.0', id: null, error: {code: -32603, message: e.message}}),
      )
      .then(reply => {
        running.delete(key);
        if (cancelled.delete(id)) return;
        if (reply) send(reply);
      });
    running.set(key, {id, task});
  }
  // The client closed its input side: finish what is running before the
  // session ends. Without an output there is nobody to finish it for.
  if (!gone) await Promise.allSettled([...running.values()].map(entry => entry.task));
  output.off('error', lost);
  if (failure) throw failure;
}
