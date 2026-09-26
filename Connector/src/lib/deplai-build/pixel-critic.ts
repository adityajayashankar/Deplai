import { crc32, deflateSync, inflateSync } from 'node:zlib';
import type { BuildSpec } from './build-spec';
import type { DesignDirection } from './design-direction';

export const REVIEW_VIEWPORTS = [
  { viewport: 'desktop' as const, width: 1440, height: 900 },
  { viewport: 'mobile' as const, width: 390, height: 844 },
];

export type PixelShot = {
  executionId: string;
  conversationId: string;
  buildSpecId: string;
  buildSpecVersion: number;
  previewId: string;
  viewport: 'desktop' | 'mobile';
  route: string;
  width: number;
  height: number;
  sha256: string;
  byteLength: number;
  overflow: boolean;
  png: Buffer;
};

export type PixelInspection = { width: number; height: number; variance: number };

export type VisualRepairPlan = { executionId: string; findings: string[]; actions: string[] };

export type PixelCriticPacket = {
  buildSpec: BuildSpec;
  assumptionLedger: BuildSpec['assumptions'];
  designDirection: DesignDirection;
  previousFindings: string[];
  desktopPng: Buffer;
  mobilePng: Buffer;
  routeShots: Array<{ route: string; viewport: 'desktop' | 'mobile'; png: Buffer }>;
};

export type PixelVerdict = { verdict: 'ACCEPT' | 'REJECT'; findings: string[] };

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function encodePng(width: number, height: number, paint: (x: number, y: number) => [number, number, number]): Buffer {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (stride + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const [red, green, blue] = paint(x, y);
      const offset = row + 1 + x * 3;
      raw[offset] = red;
      raw[offset + 1] = green;
      raw[offset + 2] = blue;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

export function inspectPng(png: Buffer): PixelInspection {
  const decoded = decodePng(png);
  let count = 0;
  let mean = 0;
  let squares = 0;
  const step = Math.max(1, Math.floor(Math.sqrt((decoded.width * decoded.height) / 4000)));
  for (let y = 0; y < decoded.height; y += step) {
    for (let x = 0; x < decoded.width; x += step) {
      const offset = (y * decoded.width + x) * decoded.channels;
      const luma = 0.2126 * decoded.pixels[offset] + 0.7152 * decoded.pixels[offset + 1] + 0.0722 * decoded.pixels[offset + 2];
      count += 1;
      mean += luma;
      squares += luma * luma;
    }
  }
  const average = mean / Math.max(1, count);
  const variance = squares / Math.max(1, count) - average * average;
  return { width: decoded.width, height: decoded.height, variance: Math.max(0, variance) };
}

export function scalePng(png: Buffer, maxWidth: number): Buffer {
  const decoded = decodePng(png);
  if (decoded.width <= maxWidth) return Buffer.from(png);
  const width = maxWidth;
  const height = Math.max(1, Math.round(decoded.height * (width / decoded.width)));
  return encodePng(width, height, (x, y) => {
    const sourceX = Math.min(decoded.width - 1, Math.floor(x * decoded.width / width));
    const sourceY = Math.min(decoded.height - 1, Math.floor(y * decoded.height / height));
    const offset = (sourceY * decoded.width + sourceX) * decoded.channels;
    return [decoded.pixels[offset], decoded.pixels[offset + 1], decoded.pixels[offset + 2]];
  });
}

export function shotsBelongToExecution(executionId: string, shots: Array<{ executionId: string }>): boolean {
  return Boolean(executionId) && shots.length > 0 && shots.every(shot => shot.executionId === executionId);
}

export function planVisualRepair(executionId: string, findings: string[]): VisualRepairPlan {
  return {
    executionId,
    findings: [...findings],
    actions: findings.map(finding => `Repair the rendered interface: ${finding}`),
  };
}

export function visualCriticPrompt(input: {
  spec: BuildSpec;
  assumptions: BuildSpec['assumptions'];
  direction: DesignDirection;
  previousFindings: string[];
  shots: PixelShot[];
}): string {
  return JSON.stringify({
    buildSpec: input.spec,
    assumptionLedger: input.assumptions,
    designDirection: input.direction,
    previousFindings: input.previousFindings,
    screenshots: input.shots.map(shot => {
      const pixels = inspectPng(shot.png);
      return {
        viewport: shot.viewport,
        route: shot.route,
        executionId: shot.executionId,
        width: pixels.width,
        height: pixels.height,
        variance: Math.round(pixels.variance),
        overflow: shot.overflow,
      };
    }),
  });
}

export function parseVisualVerdict(output: string): PixelVerdict | null {
  const text = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const parsed = JSON.parse(text) as { verdict?: unknown; findings?: unknown };
    if (parsed.verdict !== 'ACCEPT' && parsed.verdict !== 'REJECT') return null;
    const findings = Array.isArray(parsed.findings) ? parsed.findings.filter((item): item is string => typeof item === 'string') : [];
    return { verdict: parsed.verdict, findings };
  } catch {
    return null;
  }
}

/** Drop critic echoes of CSS/brand checks that deterministic review already settled. */
export function scrubVisualFindings(findings: string[], settled: { designPass: boolean; productPass: boolean }): string[] {
  return findings.filter(finding => {
    if (settled.designPass && /browser-default|corner treatment|Typography has no scale|content width|Responsive behavior is missing|Surfaces are unstyled|native (?:button|control)|designed controls/i.test(finding)) return false;
    if (settled.productPass && /brand name is still wrong|wrong brand|incorrect brand|brand is wrong/i.test(finding)) return false;
    return true;
  });
}

export async function critiqueRenderedPixels(input: {
  spec: BuildSpec;
  assumptions: BuildSpec['assumptions'];
  direction: DesignDirection;
  shots: PixelShot[];
  missingRoutes?: string[];
  previousFindings: string[];
  executionId: string;
  conversationId: string;
  model?: (packet: PixelCriticPacket) => Promise<PixelVerdict>;
}): Promise<{ pass: boolean; findings: string[] }> {
  const findings: string[] = [];
  if (!shotsBelongToExecution(input.executionId, input.shots)) {
    return { pass: false, findings: ['Screenshots from another execution cannot validate this build.'] };
  }
  const desktop = input.shots.find(shot => shot.viewport === 'desktop' && shot.route === '/');
  const mobile = input.shots.find(shot => shot.viewport === 'mobile' && shot.route === '/');
  if (!desktop || !mobile) findings.push('Desktop and mobile screenshots are both required.');
  for (const shot of input.shots) {
    if (shot.conversationId !== input.conversationId) findings.push(`${shot.viewport} screenshot is not tied to this conversation.`);
    if (shot.buildSpecId !== input.spec.id || shot.buildSpecVersion !== input.spec.version) findings.push(`${shot.viewport} screenshot is not tied to the active build spec.`);
    if (shot.executionId !== input.executionId) findings.push(`${shot.viewport} screenshot belongs to a different execution.`);
    const expected = REVIEW_VIEWPORTS.find(viewport => viewport.viewport === shot.viewport);
    if (!expected || shot.width !== expected.width || shot.height !== expected.height) findings.push(`${shot.viewport} screenshot is not ${expected?.width ?? 0}×${expected?.height ?? 0}.`);
    try {
      const pixels = inspectPng(shot.png);
      if (pixels.width !== shot.width || pixels.height !== shot.height) findings.push(`${shot.viewport} pixels do not match the captured viewport.`);
      if (shot.byteLength < 32 || pixels.variance < 5) findings.push(`${shot.viewport} screenshot has no rendered content.`);
    } catch {
      findings.push(`${shot.viewport} screenshot pixels could not be inspected.`);
    }
    if (shot.overflow) findings.push(`${shot.viewport} render overflows the viewport.`);
  }
  for (const route of input.missingRoutes ?? []) findings.push(`Nominated route ${route} is not in the rendered preview.`);
  if (!desktop || !mobile) return { pass: false, findings };
  if (input.model) {
    try {
      const verdict = await input.model({
        buildSpec: input.spec,
        assumptionLedger: input.assumptions,
        designDirection: input.direction,
        previousFindings: input.previousFindings,
        desktopPng: desktop.png,
        mobilePng: mobile.png,
        routeShots: input.shots.filter(shot => shot.route !== '/').map(shot => ({ route: shot.route, viewport: shot.viewport, png: shot.png })),
      });
      if (verdict.verdict === 'REJECT') findings.push(...(verdict.findings.length ? verdict.findings : ['The visual critic rejected the rendered preview.']));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The visual critic did not review the screenshots.';
      // Model/routing failures are infrastructure, not screenshot defects — do not mix into design findings.
      if (/No eligible model|MODEL_NOT_FOUND|could not be verified|requires GLM|GLM 5\.3 Flash/i.test(message)) throw error;
      findings.push(message);
    }
  }
  return { pass: findings.length === 0, findings };
}

function chunk(type: string, data: Buffer): Buffer {
  const name = Buffer.from(type);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])) >>> 0, 0);
  return Buffer.concat([length, name, data, checksum]);
}

function decodePng(png: Buffer): { width: number; height: number; channels: number; pixels: Buffer } {
  if (png.length < 8 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('Screenshot is not a PNG.');
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  const compressed: Buffer[] = [];
  while (offset + 8 <= png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (data.length !== length) throw new Error('Screenshot PNG is truncated.');
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('Screenshot PNG is not an 8-bit image.');
      colorType = data[9];
    } else if (type === 'IDAT') compressed.push(data);
    else if (type === 'IEND') break;
    offset += 12 + length;
  }
  const channels = colorType === 2 ? 3 : colorType === 6 ? 4 : 0;
  if (!width || !height || !channels || !compressed.length) throw new Error('Screenshot PNG has no pixels.');
  const raw = inflateSync(Buffer.concat(compressed));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  let source = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[source];
    source += 1;
    const row = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[source];
      source += 1;
      const left = x >= channels ? pixels[row + x - channels] : 0;
      const up = y > 0 ? pixels[row - stride + x] : 0;
      const upLeft = y > 0 && x >= channels ? pixels[row - stride + x - channels] : 0;
      let current = value;
      if (filter === 1) current = value + left;
      else if (filter === 2) current = value + up;
      else if (filter === 3) current = value + Math.floor((left + up) / 2);
      else if (filter === 4) current = value + paeth(left, up, upLeft);
      else if (filter !== 0) throw new Error('Screenshot PNG filter is unsupported.');
      pixels[row + x] = current & 255;
    }
  }
  return { width, height, channels, pixels };
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft;
  const leftDistance = Math.abs(estimate - left);
  const upDistance = Math.abs(estimate - up);
  const diagonal = Math.abs(estimate - upLeft);
  if (leftDistance <= upDistance && leftDistance <= diagonal) return left;
  if (upDistance <= diagonal) return up;
  return upLeft;
}
