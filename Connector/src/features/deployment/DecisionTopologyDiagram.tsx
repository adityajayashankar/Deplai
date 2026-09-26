'use client';

import type {
  DecisionDiagramEdge,
  DecisionDiagramModel,
  DecisionDiagramNode,
  TopologyNodeCategory,
} from '@/features/deployment/decision-topology-diagram';
import {
  getTopologyNodeHeight,
  TOPOLOGY_NODE_WIDTH,
  TOPOLOGY_THEME,
  topologyEdgePath,
  topologyNodePositions,
} from '@/features/deployment/decision-topology-diagram';

const CATEGORY_META: Array<{ id: TopologyNodeCategory; label: string; color: string }> = [
  { id: 'networking', label: 'Networking', color: '#38bdf8' },
  { id: 'compute', label: 'Compute', color: '#fbbf24' },
  { id: 'data', label: 'Data', color: '#34d399' },
  { id: 'security', label: 'Security', color: '#fb7185' },
];

const FONT_DISPLAY = 'var(--font-display, "Space Grotesk", sans-serif)';
const FONT_MONO = 'var(--font-mono, "JetBrains Mono", monospace)';

function TopologyNodeCard({ node }: { node: DecisionDiagramNode }) {
  const height = getTopologyNodeHeight(node);
  const details = node.details.slice(0, 2);
  const isInternet = node.id === 'internet';
  const fill = isInternet ? TOPOLOGY_THEME.nodeFillInternet : TOPOLOGY_THEME.nodeFill;

  return (
    <g transform={`translate(${node.x},${node.y})`} className="topology-node">
      <rect
        x="4"
        y="4"
        width={TOPOLOGY_NODE_WIDTH}
        height={height}
        fill="#000000"
        opacity="0.35"
      />
      <rect
        width={TOPOLOGY_NODE_WIDTH}
        height={height}
        rx="0"
        fill={fill}
        stroke={TOPOLOGY_THEME.border}
        strokeWidth="2"
      />
      <rect width={TOPOLOGY_NODE_WIDTH} height="4" fill={node.color} />
      <circle cx="18" cy={details.length ? 24 : height / 2} r="4" fill={node.color} opacity="0.9" />
      <text
        x="30"
        y={details.length ? 28 : height / 2 + 5}
        fill={TOPOLOGY_THEME.fg}
        fontSize="12.5"
        fontWeight="650"
        style={{ fontFamily: FONT_DISPLAY }}
      >
        {node.label}
      </text>
      {details.map((line, index) => (
        <text
          key={`${node.id}-detail-${index}`}
          x="14"
          y={46 + index * 14}
          fill={TOPOLOGY_THEME.muted}
          fontSize="9.5"
          style={{ fontFamily: FONT_MONO }}
        >
          {line}
        </text>
      ))}
    </g>
  );
}

function TopologyEdge({
  edge,
  index,
  positions,
}: {
  edge: DecisionDiagramEdge;
  index: number;
  positions: ReturnType<typeof topologyNodePositions>;
}) {
  const from = positions.get(edge.from);
  const to = positions.get(edge.to);
  if (!from || !to) return null;

  const { path, labelX, labelY } = topologyEdgePath(from, to);
  const label = String(edge.label || '').trim();
  const pathId = `topology-flow-${edge.from}-${edge.to}-${index}`;

  return (
    <g key={pathId}>
      <path
        d={path}
        fill="none"
        stroke={TOPOLOGY_THEME.accentSoft}
        strokeWidth="6"
        strokeLinecap="square"
      />
      <path
        id={pathId}
        d={path}
        fill="none"
        stroke={TOPOLOGY_THEME.accent}
        strokeWidth="2.25"
        strokeDasharray="7 8"
        markerEnd="url(#topology-flow-arrow)"
      >
        <animate attributeName="stroke-dashoffset" from="30" to="0" dur="1.6s" repeatCount="indefinite" />
      </path>
      {label ? (
        <g>
          <rect
            x={labelX - 34}
            y={labelY - 10}
            width={Math.max(68, label.length * 6.2)}
            height="18"
            fill={TOPOLOGY_THEME.canvas}
            stroke={TOPOLOGY_THEME.border}
            strokeWidth="1.5"
          />
          <text
            x={labelX + Math.max(0, (label.length * 6.2 - 68) / 2)}
            y={labelY + 3}
            textAnchor="middle"
            fill={TOPOLOGY_THEME.accent}
            fontSize="9"
            letterSpacing="0.04em"
            style={{ fontFamily: FONT_MONO }}
          >
            {label}
          </text>
        </g>
      ) : null}
    </g>
  );
}

export function DecisionTopologyDiagram({ model }: { model: DecisionDiagramModel }) {
  const positions = topologyNodePositions(model.nodes);
  const uniqueNodes = Array.from(new Map(model.nodes.map((node) => [node.id, node])).values());
  const canvasHeight = model.canvasHeight;
  const activeCategories = new Set(uniqueNodes.map((node) => node.category));
  const legend = CATEGORY_META.filter((item) => activeCategories.has(item.id));
  const region = String(model.awsRegion || '').toUpperCase();

  return (
    <svg
      viewBox={`0 0 980 ${canvasHeight}`}
      className="w-full"
      style={{ background: TOPOLOGY_THEME.canvas }}
      role="img"
      aria-label={`${model.planLabel || 'AWS'} deployment topology`}
    >
      <defs>
        <linearGradient id="topology-canvas-wash" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#0b1220" />
          <stop offset="55%" stopColor="#0f172a" />
          <stop offset="100%" stopColor="#082f49" stopOpacity="0.55" />
        </linearGradient>
        <radialGradient id="topology-glow" cx="70%" cy="20%" r="55%">
          <stop offset="0%" stopColor={TOPOLOGY_THEME.canvasGlow} />
          <stop offset="100%" stopColor="transparent" />
        </radialGradient>
        <marker id="topology-flow-arrow" markerWidth="9" markerHeight="7" refX="8" refY="3.5" orient="auto">
          <polygon points="0 0, 9 3.5, 0 7" fill={TOPOLOGY_THEME.accent} />
        </marker>
        <pattern id="topology-grid" width="28" height="28" patternUnits="userSpaceOnUse">
          <path d="M 28 0 L 0 0 0 28" fill="none" stroke={TOPOLOGY_THEME.grid} strokeWidth="1" />
        </pattern>
      </defs>

      <rect x="0" y="0" width="980" height={canvasHeight} fill="url(#topology-canvas-wash)" />
      <rect x="0" y="0" width="980" height={canvasHeight} fill="url(#topology-glow)" />
      <rect x="0" y="0" width="980" height={canvasHeight} fill="url(#topology-grid)" />

      <g transform="translate(28, 22)">
        <rect width="3" height="28" fill={TOPOLOGY_THEME.accent} />
        <text x="14" y="12" fill={TOPOLOGY_THEME.muted} fontSize="9" letterSpacing="0.18em" style={{ fontFamily: FONT_MONO }}>
          LIVE PLAN
        </text>
        <text x="14" y="30" fill={TOPOLOGY_THEME.fg} fontSize="16" fontWeight="650" style={{ fontFamily: FONT_DISPLAY }}>
          {model.title || model.planLabel || 'Architecture'}
        </text>
      </g>
      <text
        x="952"
        y="34"
        textAnchor="end"
        fill={TOPOLOGY_THEME.muted}
        fontSize="10"
        letterSpacing="0.12em"
        style={{ fontFamily: FONT_MONO }}
      >
        {region || 'REGION'}
      </text>

      {model.layout === 'edge' ? (
        <g>
          <rect
            x="300"
            y="96"
            width="520"
            height="180"
            fill={TOPOLOGY_THEME.edgeLane}
            stroke={TOPOLOGY_THEME.borderSoft}
            strokeWidth="1.5"
            strokeDasharray="5 4"
          />
          <text x="320" y="118" fill={TOPOLOGY_THEME.fgSoft} fontSize="10" letterSpacing="0.16em" style={{ fontFamily: FONT_MONO }}>
            EDGE DELIVERY
          </text>
          <text x="320" y="136" fill={TOPOLOGY_THEME.faint} fontSize="9" style={{ fontFamily: FONT_MONO }}>
            CloudFront in front of an S3 origin — no VPC compute
          </text>
        </g>
      ) : null}

      {model.hasVpcBoundary ? (
        <>
          <rect
            x="190"
            y="72"
            width="740"
            height={model.hasPrivateTier ? 430 : 270}
            fill={TOPOLOGY_THEME.vpcFill}
            stroke={TOPOLOGY_THEME.border}
            strokeWidth="2"
          />
          <text
            x="214"
            y="98"
            fill={TOPOLOGY_THEME.fgSoft}
            fontSize="11"
            letterSpacing="0.14em"
            style={{ fontFamily: FONT_MONO }}
          >
            VPC · {region}
          </text>
          <rect
            x="220"
            y="116"
            width="680"
            height={model.hasPrivateTier ? 168 : 190}
            fill={TOPOLOGY_THEME.publicFill}
            stroke={TOPOLOGY_THEME.borderSoft}
            strokeWidth="1.5"
            strokeDasharray="6 4"
          />
          <text x="240" y="138" fill={TOPOLOGY_THEME.fgSoft} fontSize="10" letterSpacing="0.16em" style={{ fontFamily: FONT_MONO }}>
            PUBLIC SUBNET
          </text>
          <text x="240" y="154" fill={TOPOLOGY_THEME.faint} fontSize="9" style={{ fontFamily: FONT_MONO }}>
            Internet-facing entry · load balancer or Elastic IP
          </text>
          {model.hasPrivateTier ? (
            <>
              <rect
                x="220"
                y="308"
                width="680"
                height="160"
                fill={TOPOLOGY_THEME.privateFill}
                stroke={TOPOLOGY_THEME.borderSoft}
                strokeWidth="1.5"
                strokeDasharray="6 4"
              />
              <text x="240" y="330" fill={TOPOLOGY_THEME.fgSoft} fontSize="10" letterSpacing="0.16em" style={{ fontFamily: FONT_MONO }}>
                PRIVATE SUBNET{model.hasMultiAz ? ' · MULTI-AZ' : ''}
              </text>
              <text x="240" y="346" fill={TOPOLOGY_THEME.faint} fontSize="9" style={{ fontFamily: FONT_MONO }}>
                Datastores stay internal · no direct inbound
              </text>
            </>
          ) : null}
        </>
      ) : null}

      {model.edges.map((edge, index) => (
        <TopologyEdge key={`edge-${edge.from}-${edge.to}-${index}`} edge={edge} index={index} positions={positions} />
      ))}

      {uniqueNodes.map((node) => (
        <TopologyNodeCard key={node.id} node={node} />
      ))}

      <g transform={`translate(28, ${canvasHeight - 36})`}>
        <text fill={TOPOLOGY_THEME.faint} fontSize="9" letterSpacing="0.14em" style={{ fontFamily: FONT_MONO }}>
          LEGEND
        </text>
        {legend.map((item, index) => {
          const x = 72 + index * 126;
          return (
            <g key={item.id} transform={`translate(${x}, 0)`}>
              <rect width="10" height="10" fill={item.color} stroke={TOPOLOGY_THEME.border} strokeWidth="1" />
              <text x="16" y="9" fill={TOPOLOGY_THEME.muted} fontSize="9.5" style={{ fontFamily: FONT_MONO }}>
                {item.label}
              </text>
            </g>
          );
        })}
      </g>
    </svg>
  );
}
