import { contradictsCategory, type BuildComplexity, type BuildSpec, type ProductCategory } from './build-spec';

export type SemanticReport = {
  pass: boolean;
  intentAlignment: boolean;
  requirementCoverage: boolean;
  productConsistency: boolean;
  productMismatch: boolean;
  reasons: string[];
};

const requiredTerms: Partial<Record<ProductCategory, string[]>> = {
  hosting: ['hosting', 'plan'],
  crm: ['client'],
  booking: ['book', 'time'],
};

export function validateSemantics(spec: BuildSpec, files: Record<string, string>): SemanticReport {
  const corpus = Object.values(files).join('\n').toLowerCase();
  const reasons: string[] = [];
  const terms = requiredTerms[spec.product.category] ?? [];
  const present = terms.filter(term => corpus.includes(term));
  const intentAlignment = terms.length === 0 || present.length >= Math.min(4, terms.length);
  if (!intentAlignment) reasons.push(`Missing ${spec.product.category} concepts. Found ${present.join(', ') || 'none'}.`);
  const uncovered = spec.requirements.functional.filter(requirement => !covered(requirement, corpus));
  const requirementCoverage = uncovered.length === 0;
  if (!requirementCoverage) reasons.push(`Uncovered requirements: ${uncovered.join('; ')}`);
  const forbiddenHit = forbiddenHitFor(spec.product.category, corpus);
  const productConsistency = !forbiddenHit;
  if (forbiddenHit) reasons.push(`Product inconsistency: ${forbiddenHit}`);
  const productMismatch = Boolean(forbiddenHit) || (!intentAlignment && spec.product.category !== 'general');
  return { pass: intentAlignment && requirementCoverage && productConsistency, intentAlignment, requirementCoverage, productConsistency, productMismatch, reasons };
}

export function executionAnomaly(spec: { complexity: BuildComplexity }, observed: { files: number; lines: number; visualReviews: number; modelCalls: number; stubFiles?: number; meaningfulLines?: number; critiques?: number }) {
  if (spec.complexity !== 'application' && spec.complexity !== 'complex-application' && spec.complexity !== 'large') return null;
  if ((observed.stubFiles ?? 0) >= 3) return `Application build is architecture theater: ${observed.stubFiles} stub components.`;
  if ((observed.critiques ?? 1) < 1) return 'Application build has no product, visual, or code critique.';
  const meaningful = observed.meaningfulLines ?? observed.lines;
  if (observed.visualReviews >= 1 && meaningful >= 40) return null;
  return `Application build is too shallow to review: ${observed.modelCalls} model calls, ${observed.files} files, ${meaningful} lines, ${observed.visualReviews} visual reviews.`;
}

export function measureImplementation(files: Record<string, string>) {
  const paths = Object.keys(files).filter(path => !path.startsWith('.deplai/'));
  const stubFiles = paths.filter(path => path.includes('/components/') && files[path].split('\n').filter(line => line.trim()).length <= 3);
  const meaningfulPaths = paths.filter(path => !stubFiles.includes(path));
  const lines = paths.reduce((sum, path) => sum + files[path].split('\n').length, 0);
  const meaningfulLines = meaningfulPaths.reduce((sum, path) => sum + files[path].split('\n').filter(line => line.trim()).length, 0);
  return { files: paths.length, lines, stubFiles: stubFiles.length, meaningfulLines };
}

function covered(requirement: string, corpus: string) {
  const words = requirement.toLowerCase().match(/[a-z]{5,}/g) ?? [];
  if (!words.length) return corpus.includes(requirement.toLowerCase());
  const hits = words.filter(word => corpus.includes(word));
  return hits.length >= Math.max(1, Math.ceil(words.length / 3));
}

function forbiddenHitFor(category: ProductCategory, corpus: string) {
  if (category === 'hosting') {
    if (/team crm/.test(corpus)) return 'Team CRM';
    if (/add client/.test(corpus)) return 'Add Client';
    if (/sales pipeline|client management/.test(corpus)) return 'client management';
    return null;
  }
  if (category !== 'crm' && category !== 'general' && contradictsCategory(category, corpus) && /team crm|add client/.test(corpus)) return 'unrelated CRM';
  return null;
}
