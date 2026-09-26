import type { BuildSpec } from './build-spec';
import { reviewProduct, reviewStructure, reviewVisualQuality } from './quality-review';

export type VisualReport = {
  pass: boolean;
  productMismatch: boolean;
  issues: string[];
};

const filler = /transform your workflow|powerful solutions for modern teams|everything you need to succeed/i;

export function reviewMarkup(spec: BuildSpec, preview: string, css = ''): VisualReport {
  const structure = reviewStructure(spec, preview);
  const product = reviewProduct(spec, preview);
  const visual = reviewVisualQuality(spec, preview, css);
  const issues = [...structure.issues, ...product.issues, ...visual.issues];
  if (filler.test(`${preview}\n${css}`)) issues.push('Copy uses generic filler instead of the requested domain.');
  return { pass: issues.length === 0, productMismatch: structure.productMismatch || product.productMismatch, issues };
}

export function stampIdentity(preview: string, spec: BuildSpec, executionId: string, conversationId: string) {
  const meta = `<meta name="deplai-conversation" content="${escapeAttr(conversationId)}"><meta name="deplai-build-spec" content="${escapeAttr(`${spec.id}@${spec.version}`)}"><meta name="deplai-execution" content="${escapeAttr(executionId)}">`;
  let html = preview;
  if (!html.includes('name="deplai-build-spec"')) {
    html = html.includes('<head>') ? html.replace('<head>', `<head>${meta}`) : `<!doctype html><html><head>${meta}</head><body>${html}</body></html>`;
  }
  if (!html.includes('buildReady')) {
    const ready = `<script>document.documentElement.dataset.buildReady='true'</script>`;
    html = html.includes('</body>') ? html.replace('</body>', `${ready}</body>`) : `${html}${ready}`;
  }
  return html;
}

function escapeAttr(value: string) {
  return value.replace(/[&"<>]/g, char => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[char] ?? char);
}
