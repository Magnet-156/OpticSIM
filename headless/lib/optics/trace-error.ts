/** Keep the final Python exception visible; retain its traceback for diagnostics. */
export function traceErrorSummary(message: string) {
  const lines = message.trim().split('\n');
  let last = -1;
  for (let i = 0; i < lines.length; i++)
    if (/^(?:[A-Za-z_][\w.]*(?:Error|Exception)|Error|Exception):(?:\s|$)/.test(lines[i])) last = i;
  const summary = (last >= 0 ? lines.slice(last).join('\n') : message)
    .replace(/^(?:Error:\s*)?(?:PythonError:\s*)?(?:ValueError:\s*)?/, '')
    .trim();
  return {summary, tableTir: /TABLE[\s\S]*\bTIR\b/.test(summary)};
}
