import type { DesignPage, DesignSystem } from './design-director';

export type VisualShot = { route: string; viewport: 'desktop' | 'mobile'; overflow: boolean; spacingPx: number[]; contrastRatio: number; layout: string; components: string[] };
export type VisualFinding = { severity: 'high' | 'medium'; route: string; viewport: VisualShot['viewport']; evidence: string; rule: string; expected: string; owner: 'frontend' };

const banned = /floating card grid|generic dashboard|three stat cards/i;

export function reviewVisual(input: { system: DesignSystem; pages: DesignPage[]; shots: VisualShot[]; redesignRequested?: boolean }) {
  const findings: VisualFinding[] = [];
  const scale = Number(/^(\d+)px/.exec(input.system.spacing)?.[1] ?? 0);
  for (const shot of input.shots) {
    const page = input.pages.find(item => item.route === shot.route);
    if (shot.overflow) findings.push(finding('high', shot, `Content overflows the ${shot.viewport} viewport`, input.system.responsive, page?.mobile ?? 'Keep the primary content inside the viewport'));
    if (scale && shot.spacingPx.some(value => value % scale !== 0)) findings.push(finding('medium', shot, `Spacing ${shot.spacingPx.join(', ')} px leaves the ${input.system.spacing}`, input.system.spacing, `Use multiples of ${scale}px`));
    if (shot.contrastRatio < 4.5) findings.push(finding('high', shot, `Contrast ratio ${shot.contrastRatio} is below 4.5`, input.system.accessibility, 'Text and its background meet 4.5:1'));
    if (shot.viewport === 'mobile' && shot.layout !== input.system.layout) findings.push(finding('high', shot, `Mobile layout is ${shot.layout}`, input.system.responsive, input.system.layout));
    const cards = shot.components.filter(component => component === 'stat-card').length;
    if (cards >= 3 || banned.test(shot.layout) || shot.components.some(component => !input.system.components.includes(component) && component === 'stat-card')) findings.push(finding('medium', shot, `Components ${shot.components.join(', ')} repeat a generic card`, input.system.layout, input.system.components.join(', ')));
  }
  return { findings, proposal: input.redesignRequested === true ? { mode: 'redesign-review' as const, replacesSystem: false } : null };
}

function finding(severity: VisualFinding['severity'], shot: VisualShot, evidence: string, rule: string, expected: string): VisualFinding {
  return { severity, route: shot.route, viewport: shot.viewport, evidence, rule, expected, owner: 'frontend' };
}
