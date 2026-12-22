const headers = {
  'Content-Type': 'text/javascript; charset=utf-8',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-cache',
};

// Fetch-only dependencies may use the static asset service. Worker entrypoints
// and all their module dependencies must retain this application's headers.
const dependencies = new Set([
  'bridge.py',
  'pob.py',
  'polarization.py',
  'coatings.py',
  'coating_responses.py',
  'grin9.py',
  'extended_geometry.py',
  'nsc-properties.py',
  'beam-width.py',
  'nsc-bridge.py',
  'nsc-export.py',
  'live-placement.py',
  'numba-0.61.2-py3-none-any.whl',
  'vtk-9.4.2-py3-none-any.whl',
  'optiland-0.6.2-py3-none-any.whl',
  'nsc-browser-overlay.zip',
  'compiled/optical-compiled.wasm',
]);

export function runtimeResponse(asset: string, modules: Readonly<Record<string, string>>) {
  if (Object.hasOwn(modules, asset)) return new Response(modules[asset], {headers});
  if (dependencies.has(asset)) {
    return new Response(null, {
      status: 307,
      headers: {
        ...headers,
        Location: `/engine/${asset}`,
      },
    });
  }
  return new Response('Optical runtime asset not found.', {
    status: 404,
    headers: {
      ...headers,
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
}
