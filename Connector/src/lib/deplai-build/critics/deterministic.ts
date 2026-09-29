import type { BrowserSnapshot } from '../browser/runtime';
import { makeFinding, type Finding } from './findings';

/** Findings that need no model: HTTP failures, uncaught errors and measured layout defects. */
export function snapshotFindings(snapshot: BrowserSnapshot): Finding[] {
  const page = snapshot.route;
  const viewport = snapshot.viewport;
  const findings: Finding[] = [];
  if (snapshot.status === null || snapshot.status >= 500) {
    findings.push(makeFinding('runtime', { severity: 'BLOCKING', category: 'server-error', page, viewport, evidence: `GET ${page} -> ${snapshot.status ?? 'no response'}`, description: `${page} does not load (server error).`, suggestedOutcome: 'The page renders with HTTP 200.' }));
  } else if (snapshot.status === 404) {
    findings.push(makeFinding('runtime', { severity: 'BLOCKING', category: 'missing-page', page, viewport, evidence: `GET ${page} -> 404`, description: `${page} is a required page but returns 404.`, suggestedOutcome: 'The page exists and renders.' }));
  }
  if (snapshot.pageErrors.length) {
    findings.push(makeFinding('runtime', { severity: 'MAJOR', category: 'client-error', page, viewport, evidence: snapshot.pageErrors.slice(0, 3).join(' | '), description: `Uncaught client-side error on ${page}.`, suggestedOutcome: 'The page runs without uncaught exceptions.' }));
  }
  const serverFailures = snapshot.failedRequests.filter(item => item.status !== null && item.status >= 500);
  if (serverFailures.length) {
    findings.push(makeFinding('runtime', { severity: 'MAJOR', category: 'request-failure', page, viewport, evidence: serverFailures.slice(0, 4).map(item => `${item.method} ${item.url} -> ${item.status}`).join(' | '), description: `Requests made by ${page} fail with server errors.`, suggestedOutcome: 'Every request the page makes succeeds.' }));
  }
  const missingAssets = snapshot.failedRequests.filter(item => item.status === 404 && /\.(png|jpe?g|webp|svg|gif|css|js)(\?|$)/i.test(item.url));
  if (missingAssets.length) {
    findings.push(makeFinding('runtime', { severity: 'MINOR', category: 'missing-asset', page, viewport, evidence: missingAssets.slice(0, 4).map(item => item.url).join(' | '), description: `${page} references assets that do not exist.`, suggestedOutcome: 'Every referenced asset loads.' }));
  }
  const layout = snapshot.layout;
  if (layout.horizontalOverflowPx > 8) {
    const offenders = layout.issues.filter(item => item.kind === 'offscreen-element').slice(0, 3).map(item => item.selector).join('; ');
    findings.push(makeFinding('layout', {
      severity: 'MAJOR',
      category: 'horizontal-overflow',
      page,
      viewport,
      evidence: `Document ${layout.documentWidth}px wide at ${layout.viewportWidth}px viewport (${layout.horizontalOverflowPx}px overflow).${offenders ? ` Overflowing: ${offenders}` : ''}`,
      description: `${page} scrolls horizontally at ${viewport} width.`,
      suggestedOutcome: 'Content fits the viewport width with no horizontal scrolling.',
    }));
  }
  const covered = layout.issues.filter(item => item.kind === 'covered-control');
  if (covered.length >= 2) {
    findings.push(makeFinding('layout', { severity: 'MAJOR', category: 'overlap', page, viewport, evidence: covered.slice(0, 3).map(item => `${item.selector}: ${item.detail}`).join(' | '), description: `Controls on ${page} are covered by other elements.`, suggestedOutcome: 'Every visible control can be clicked.' }));
  }
  const broken = layout.issues.filter(item => item.kind === 'broken-image');
  if (broken.length) {
    findings.push(makeFinding('layout', { severity: broken.length >= 3 ? 'MAJOR' : 'MINOR', category: 'broken-image', page, viewport, evidence: broken.slice(0, 3).map(item => item.detail).join(' | '), description: `${broken.length} image(s) on ${page} fail to load.`, suggestedOutcome: 'Images load or use a designed placeholder.' }));
  }
  if (layout.issues.some(item => item.kind === 'empty-page') && (snapshot.status ?? 0) < 400) {
    findings.push(makeFinding('layout', { severity: 'BLOCKING', category: 'empty-page', page, viewport, evidence: `Visible text: "${snapshot.text.slice(0, 80)}"`, description: `${page} renders almost nothing.`, suggestedOutcome: 'The page shows its intended content.' }));
  }
  const clipped = layout.issues.filter(item => item.kind === 'clipped-text');
  if (clipped.length >= 2) {
    findings.push(makeFinding('layout', { severity: 'MINOR', category: 'clipped-text', page, viewport, evidence: clipped.slice(0, 3).map(item => item.selector).join(' | '), description: `Text is cut off on ${page}.`, suggestedOutcome: 'Text wraps or truncates with an ellipsis.' }));
  }
  const small = layout.issues.filter(item => item.kind === 'small-tap-target');
  if (viewport === 'mobile' && small.length >= 3) {
    findings.push(makeFinding('layout', { severity: 'MINOR', category: 'tap-target', page, viewport, evidence: small.slice(0, 3).map(item => `${item.selector} ${item.detail}`).join(' | '), description: `Mobile tap targets on ${page} are too small.`, suggestedOutcome: 'Controls are at least 32px on mobile.' }));
  }
  return findings;
}
