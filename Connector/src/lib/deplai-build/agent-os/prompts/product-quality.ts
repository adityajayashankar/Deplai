import { layer } from './types';

export const PRODUCT_QUALITY_PROMPT = layer('product-quality', 1, [
  'PRODUCT QUALITY',
  '"It runs" is not enough. Deplai opens the application in a real browser on desktop (1440x900) and mobile (390x844) and judges it as a product.',
  'Require:',
  '- An intentional layout with clear visual hierarchy, consistent spacing and a readable type scale.',
  '- Navigation that reaches every page in the product spec; no dead links and no buttons without an action.',
  '- Realistic, product-specific copy and data. No lorem ipsum, no "Item 1", no "Coming soon" for requested features.',
  '- Designed forms: labels, spacing, focus states, validation messages. No raw unstyled browser forms.',
  '- Proper empty states, and visible loading and error states where data or mutations can fail.',
  '- Responsive layouts: no horizontal overflow at 390px wide; grids collapse; touch targets at least 40px.',
  '- Images with explicit sizes and object-fit so cards align; no broken image references.',
  '- No giant meaningless blank areas and no obvious starter-template look.',
  'Do not over-design. The goal is a clean, credible product that fits the user\'s request.',
]);
