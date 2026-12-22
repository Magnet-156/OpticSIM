// The same choices drive the Raman panel, optimisation and tolerancing.
// Multiple inputs require a decision, even if a previously selected ID disappeared.
export function ramanInputs(description, preferences = {}) {
  const sources = description.ramanSetup?.sources ?? description.objects.filter(o => o.type === 'NSC_SR2A');
  const receivers =
    description.ramanSetup?.detectors ?? description.objects.filter(o => o.type === 'NSC_DETE');
  const pick = (items, id) => (items.length === 1 ? items[0].id : items.find(o => o.id === id)?.id);
  const source = pick(sources, preferences.source);
  const all = receivers.length > 1 && preferences.detector === 'all';
  const detector = all ? 'all' : pick(receivers, preferences.detector);
  const detectors = all ? receivers.map(o => o.id) : detector ? [detector] : [];
  const menu = (items, name) => [
    ...(items.length === 1 ? [] : [['', items.length ? 'Choose ' + name + '…' : 'No ' + name]]),
    ...items.map(o => [o.id, o.id + ' ' + (o.name || name)]),
  ];
  const problem = !sources.length
    ? 'Add a monochromatic source.'
    : !source
      ? 'Choose a laser.'
      : !receivers.length
        ? 'Add a detector or collector fiber core.'
        : !detector
          ? 'Choose a receiver or select All receivers.'
          : sources.find(o => o.id === source)?.issue;
  return {
    source,
    detector,
    detectors,
    problem,
    sourceMenu: menu(sources, 'laser'),
    receiverMenu: [
      ...menu(receivers, 'receiver'),
      ...(receivers.length > 1 ? [['all', 'All receivers']] : []),
    ],
  };
}

// A settings file is the same JSON accepted by owb_raman and CLI --spec.
// Keep explicit choices for ambiguous designs and leave unique IDs portable.
export function ramanSpec(description, options) {
  const {paths, maps, ...settings} = options;
  if (description.ramanSetup?.sources.length === 1) delete settings.source;
  if (description.ramanSetup?.detectors.length === 1) delete settings.detectors;
  return {sample: description.raman, options: settings, summary: true};
}
