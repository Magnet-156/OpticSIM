export const PYODIDE_VERSION = '0.29.3';
export const OPTILAND_VERSION = '0.6.2';
export async function prepareRuntime(py, assetRoot, progress = () => {}, nonSequential = false) {
  progress('Loading numerical libraries…');
  await py.loadPackage(['micropip', 'numpy', 'scipy', 'pandas', 'matplotlib', 'pyyaml', 'requests']);
  const files = [
    'numba-0.61.2-py3-none-any.whl',
    'vtk-9.4.2-py3-none-any.whl',
    'optiland-0.6.2-py3-none-any.whl',
  ];
  py.FS.mkdirTree('/wheels');
  progress('Loading the optical engine and material database…');
  for (const file of files) {
    const response = await fetch(`${assetRoot}/${file}`);
    if (!response.ok) throw new Error(`Cannot load optical engine component ${file} (${response.status}).`);
    py.FS.writeFile(`/wheels/${file}`, new Uint8Array(await response.arrayBuffer()));
  }
  if (nonSequential) {
    const response = await fetch(`${assetRoot}/nsc-browser-overlay.zip`);
    if (!response.ok) throw new Error('Cannot load the non-sequential engine.');
    const bytes = new Uint8Array(await response.arrayBuffer());
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
      .map(v => v.toString(16).padStart(2, '0'))
      .join('');
    if (digest !== '81532326e1153feaebd3a511098c16a6900aae32e28d3e3768b129eee706f95b')
      throw new Error('Non-sequential engine integrity check failed.');
    py.FS.writeFile('/wheels/nsc-browser-overlay.zip', bytes);
  }
  await py.runPythonAsync(`
import micropip
await micropip.install(['emfs:/wheels/numba-0.61.2-py3-none-any.whl','emfs:/wheels/vtk-9.4.2-py3-none-any.whl'])
await micropip.install('emfs:/wheels/optiland-0.6.2-py3-none-any.whl')
${
  nonSequential
    ? `import zipfile, sysconfig
zipfile.ZipFile('/wheels/nsc-browser-overlay.zip').extractall(sysconfig.get_paths()['purelib'])`
    : ''
}
import matplotlib
matplotlib.use('agg')
import optiland.backend as be
be.set_backend('numpy')
from optiland.optic import Optic
`);
  progress('Optical engine ready');
  return py;
}
