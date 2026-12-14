'use client';

import { useEffect, useRef, useCallback } from 'react';
import {
  forceSimulation, forceLink, forceManyBody, forceCollide, forceX, forceY,
  type SimulationNodeDatum, type SimulationLinkDatum,
} from 'd3-force';
import { select } from 'd3-selection';
import { drag as d3Drag } from 'd3-drag';
import { zoom as d3Zoom, zoomIdentity, zoomTransform } from 'd3-zoom';
import { WIKI_TYPES, WikiTypeTag, wikiTypeVisual } from '@/components/wiki-marks';

interface GraphNode extends SimulationNodeDatum {
  id: string;
  slug: string;
  title: string;
  type: string;
  confidence: number;
  linkCount: number;
}

interface GraphEdge extends SimulationLinkDatum<GraphNode> {
  source: string | GraphNode;
  target: string | GraphNode;
  context: string | null;
}

/** The circle of a page grows with its links. */
const radius = (node: GraphNode) => 12 + node.linkCount * 4;
/** Half of the 44 px a finger needs. */
const PRESS = 22;

interface Props {
  nodes: { id: string; slug: string; title: string; type: string; confidence: number }[];
  edges: { source: string; target: string; context: string | null }[];
  onNodeClick: (slug: string) => void;
}

export default function KnowledgeGraph({ nodes, edges, onNodeClick }: Props) {
  const svgRef = useRef<SVGSVGElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const render = useCallback(() => {
    const svg = svgRef.current;
    const container = containerRef.current;
    if (!svg || !container || nodes.length === 0) return;

    const width = container.clientWidth;
    const height = container.clientHeight;

    // Clear previous
    select(svg).selectAll('*').remove();

    // Calculate link counts per node
    const linkCounts: Record<string, number> = {};
    edges.forEach(e => {
      linkCounts[e.source as string] = (linkCounts[e.source as string] || 0) + 1;
      linkCounts[e.target as string] = (linkCounts[e.target as string] || 0) + 1;
    });

    // Create simulation data
    const simNodes: GraphNode[] = nodes.map(n => ({
      ...n,
      linkCount: linkCounts[n.id] || 0,
    }));

    const simEdges: GraphEdge[] = edges.map(e => ({ ...e }));

    // Create SVG groups
    const svgEl = select(svg)
      .attr('width', width)
      .attr('height', height);

    const g = svgEl.append('g');

    // Zoom behavior
    const zoomBehavior = d3Zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.3, 3])
      .on('zoom', (event) => {
        g.attr('transform', event.transform);
        g.selectAll<SVGCircleElement, GraphNode>('[data-hit]').attr('r', d => Math.max(radius(d), PRESS / event.transform.k));
      });

    svgEl.call(zoomBehavior);

    // Draw edges
    const link = g.append('g')
      .selectAll('line')
      .data(simEdges)
      .enter()
      .append('line')
      .style('stroke', 'var(--input-border)')
      .attr('stroke-opacity', 1)
      .attr('stroke-width', 1.5);

    // Draw nodes
    const nodeGroup = g.append('g')
      .selectAll('g')
      .data(simNodes)
      .enter()
      .append('g')
      .attr('cursor', 'pointer')
      .attr('tabindex', 0)
      .attr('role', 'button')
      .attr('aria-label', d => `${d.title} (${wikiTypeVisual(d.type).label}, ${Math.round(d.confidence * 100)}% confidence)`)
      .style('outline', 'none')
      .on('click', (_event, d) => onNodeClick(d.slug))
      .on('keydown', (event: KeyboardEvent, d) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onNodeClick(d.slug);
      })
      .on('focus', function (_event, d) {
        const node = this as SVGGElement;
        if (!node.matches(':focus-visible')) return;
        select(node).select('[data-focus-ring]').attr('opacity', 1);
        // A page that was moved or zoomed out of the box comes back into it, or its ring is not seen.
        const view = zoomTransform(svg);
        const mark = node.getBBox();
        if (view.applyX(d.x! + mark.x) < 0 || view.applyX(d.x! + mark.x + mark.width) > width
          || view.applyY(d.y! + mark.y) < 0 || view.applyY(d.y! + mark.y + mark.height) > height) {
          svgEl.call(zoomBehavior.translateTo, d.x!, d.y!);
        }
      })
      .on('blur', function () {
        select(this).select('[data-focus-ring]').attr('opacity', 0);
      });

    // Node circles
    nodeGroup.append('circle')
      .attr('r', radius)
      .style('fill', d => wikiTypeVisual(d.type).bg)
      .attr('fill-opacity', d => 0.5 + d.confidence * 0.5)
      .style('stroke', d => wikiTypeVisual(d.type).fg)
      .attr('stroke-width', 2);

    // The kind and the trust in words, for a pointer resting on a node and for a screen reader.
    nodeGroup.append('title')
      .text(d => `${d.title} (${wikiTypeVisual(d.type).label}, ${Math.round(d.confidence * 100)}% confidence)`);

    nodeGroup.append('circle')
      .attr('data-focus-ring', '')
      .attr('r', d => radius(d) + 8)
      .attr('fill', 'none')
      .attr('opacity', 0)
      .style('stroke', 'var(--primary-container)')
      .attr('stroke-width', 2);

    // Dashed ring for low confidence
    nodeGroup.filter(d => d.confidence < 0.5)
      .append('circle')
      .attr('r', d => radius(d) + 4)
      .attr('fill', 'none')
      .style('stroke', d => wikiTypeVisual(d.type).fg)
      .attr('stroke-width', 1)
      .attr('stroke-dasharray', '3,3');

    // Node labels
    nodeGroup.append('text')
      .text(d => d.title.length > 20 ? d.title.slice(0, 18) + '...' : d.title)
      .attr('text-anchor', 'middle')
      .attr('dy', d => radius(d) + 14)
      .attr('font-size', '12px')
      .style('fill', 'var(--on-surface-variant)')
      .attr('font-family', 'inherit');

    // What is pressed: at least 44 px, unseen. It stays after the drawn circle, which the hover rules pick first.
    nodeGroup.append('circle')
      .attr('data-hit', '')
      .attr('r', d => Math.max(radius(d), PRESS))
      .attr('fill', 'transparent');

    // Hover effects
    nodeGroup
      .on('mouseenter', function (_event, d) {
        select(this).select('circle').attr('stroke-width', 3).attr('fill-opacity', 1);
        select(this).select('text').style('fill', 'var(--on-surface)').attr('font-weight', '600');
        // Highlight connected edges
        link.attr('stroke-opacity', l => {
          const src = typeof l.source === 'object' ? l.source.id : l.source;
          const tgt = typeof l.target === 'object' ? l.target.id : l.target;
          return (src === d.id || tgt === d.id) ? 0.9 : 0.1;
        }).attr('stroke-width', l => {
          const src = typeof l.source === 'object' ? l.source.id : l.source;
          const tgt = typeof l.target === 'object' ? l.target.id : l.target;
          return (src === d.id || tgt === d.id) ? 2.5 : 1;
        }).style('stroke', l => {
          const src = typeof l.source === 'object' ? l.source.id : l.source;
          const tgt = typeof l.target === 'object' ? l.target.id : l.target;
          return (src === d.id || tgt === d.id) ? wikiTypeVisual(d.type).fg : 'var(--ghost-border)';
        });
      })
      .on('mouseleave', function () {
        select(this).select('circle').attr('stroke-width', 2).attr('fill-opacity', (d: any) => 0.5 + d.confidence * 0.5);
        select(this).select('text').style('fill', 'var(--on-surface-variant)').attr('font-weight', 'normal');
        link.attr('stroke-opacity', 1).attr('stroke-width', 1.5).style('stroke', 'var(--input-border)');
      });

    // Drag behavior
    const dragBehavior = d3Drag<SVGGElement, GraphNode>()
      .on('start', (event, d) => {
        if (!event.active) simulation.alphaTarget(0.3).restart();
        d.fx = d.x;
        d.fy = d.y;
      })
      .on('drag', (event, d) => {
        d.fx = event.x;
        d.fy = event.y;
      })
      .on('end', (event, d) => {
        if (!event.active) simulation.alphaTarget(0);
        d.fx = null;
        d.fy = null;
      });

    nodeGroup.call(dragBehavior as any);

    const draw = () => {
      link
        .attr('x1', d => (d.source as GraphNode).x!)
        .attr('y1', d => (d.source as GraphNode).y!)
        .attr('x2', d => (d.target as GraphNode).x!)
        .attr('y2', d => (d.target as GraphNode).y!);

      nodeGroup.attr('transform', d => `translate(${d.x},${d.y})`);
    };

    // Force simulation. Each page is drawn towards the middle, so that pages with no links do not drift out of the box;
    // the pull is stronger across the box's short side.
    const simulation = forceSimulation(simNodes)
      .force('link', forceLink<GraphNode, GraphEdge>(simEdges)
        .id(d => d.id)
        .distance(100)
        .strength(0.5))
      .force('charge', forceManyBody().strength(-200))
      .force('x', forceX<GraphNode>(0).strength(0.1 * Math.max(1, height / width)))
      .force('y', forceY<GraphNode>(0).strength(0.1 * Math.max(1, width / height)))
      .force('collide', forceCollide<GraphNode>().radius(d => radius(d) + 36))
      .stop()
      .on('tick', draw);

    // The layout is worked out before it is shown, and the first view holds all of it, names included.
    simulation.tick(300);
    draw();
    const all = g.node()!.getBBox();
    const scale = Math.max(0.3, Math.min(1, (width - 16) / all.width, (height - 16) / all.height));
    svgEl.call(zoomBehavior.transform, zoomIdentity
      .translate(width / 2 - scale * (all.x + all.width / 2), height / 2 - scale * (all.y + all.height / 2))
      .scale(scale));

    return () => {
      simulation.stop();
    };
  }, [nodes, edges, onNodeClick]);

  useEffect(() => {
    const cleanup = render();
    const handleResize = () => render();
    window.addEventListener('resize', handleResize);
    return () => {
      cleanup?.();
      window.removeEventListener('resize', handleResize);
    };
  }, [render]);

  return (
    <>
      <div ref={containerRef} data-graph-drawing className="relative min-h-[200px] w-full flex-1 overflow-hidden">
        <svg ref={svgRef} className="absolute inset-0 h-full w-full" />
      </div>
      {/* Legend */}
      <div data-graph-legend className="flex flex-shrink-0 flex-wrap items-center gap-1.5 border-t border-[var(--ghost-border)] p-2">
        {WIKI_TYPES.map(type => <WikiTypeTag key={type} type={type} />)}
        <span className="deft-chip">Dashed ring: low confidence</span>
      </div>
    </>
  );
}
