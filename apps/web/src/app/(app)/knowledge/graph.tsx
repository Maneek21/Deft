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
  /** The width of the drawn name, in px on screen. */
  wide?: number;
  /** Whether the name has room among the others at this zoom. */
  named?: boolean;
}

interface GraphEdge extends SimulationLinkDatum<GraphNode> {
  source: string | GraphNode;
  target: string | GraphNode;
  context: string | null;
}

/** A circle grows with its page's links, up to 64 px across. */
const radius = (node: GraphNode) => Math.min(32, 12 + node.linkCount * 4);
/** The circle's radius in px on screen at a zoom: never under 12 px across, never over 64. */
const onScreen = (node: GraphNode, zoom: number) => Math.max(6, Math.min(32, radius(node) * zoom));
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
  // Held in a ref: the page passes a new function each time it renders, and that must not draw the graph anew.
  const openRef = useRef(onNodeClick);
  openRef.current = onNodeClick;

  const render = useCallback(() => {
    const svg = svgRef.current;
    const container = containerRef.current;
    if (!svg || !container || nodes.length === 0) return;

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
    /** Names are given out in this order: the pages with the most links first. */
    const byLinks = [...simNodes].sort((a, b) => b.linkCount - a.linkCount);

    const simEdges: GraphEdge[] = edges.map(e => ({ ...e }));

    // Create SVG groups
    const svgEl = select(svg);
    const g = svgEl.append('g');

    // Draw edges
    const link = g.append('g')
      .selectAll('line')
      .data(simEdges)
      .enter()
      .append('line')
      .style('stroke', 'var(--input-border)')
      .attr('stroke-opacity', 1)
      .attr('stroke-width', 1.5)
      .attr('vector-effect', 'non-scaling-stroke');

    let pointed: GraphNode | null = null;
    let focused: GraphNode | null = null;
    let zoom = 1;

    // What is pressed, unseen and behind every drawn circle, so that a circle under the pointer always wins: each
    // page's 44 px circle, and over those the places of the names. Each is pressed, pointed at and dragged as its page is.
    const behind = g.append('g').attr('aria-hidden', 'true');
    const presses = behind.selectAll('circle').data(simNodes).enter().append('circle').attr('data-hit', '');
    const nameSpots = behind.selectAll('rect').data(simNodes).enter().append('rect').attr('data-name-spot', '');
    const spots = behind.selectAll<SVGElement, GraphNode>('circle, rect');
    spots
      .attr('fill', 'transparent')
      .attr('cursor', 'pointer')
      .on('click', (_event, d) => openRef.current(d.slug))
      .on('mouseenter', (_event, d) => { nodeGroup.filter(n => n === d).dispatch('mouseenter'); })
      .on('mouseleave', (_event, d) => { nodeGroup.filter(n => n === d).dispatch('mouseleave'); });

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
      .on('click', (_event, d) => openRef.current(d.slug))
      .on('keydown', (event: KeyboardEvent, d) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        openRef.current(d.slug);
      })
      .on('focus', function (_event, d) {
        const node = this as SVGGElement;
        if (!node.matches(':focus-visible')) return;
        focused = d;
        select(node).select('[data-focus-ring]').attr('opacity', 1);
        showNames();
        // A page that was moved or zoomed out of the box comes back into it, or its ring is not seen.
        const view = zoomTransform(svg);
        const x = view.applyX(d.x!);
        const y = view.applyY(d.y!);
        const r = onScreen(d, view.k);
        const half = Math.max(r, d.wide! / 2);
        if (x - half < 0 || x + half > container.clientWidth || y - r - 8 < 0 || y + r + 19 > container.clientHeight) {
          svgEl.call(zoomBehavior.translateTo, d.x!, d.y!);
        }
      })
      .on('blur', function () {
        focused = null;
        select(this).select('[data-focus-ring]').attr('opacity', 0);
        showNames();
      });

    // Node circles
    nodeGroup.append('circle')
      .attr('data-mark', '')
      .style('fill', d => wikiTypeVisual(d.type).bg)
      .attr('fill-opacity', d => 0.5 + d.confidence * 0.5)
      .style('stroke', d => wikiTypeVisual(d.type).fg)
      .attr('stroke-width', 2)
      .attr('vector-effect', 'non-scaling-stroke');

    // The kind and the trust in words, for a pointer resting on a node and for a screen reader.
    nodeGroup.append('title')
      .text(d => `${d.title} (${wikiTypeVisual(d.type).label}, ${Math.round(d.confidence * 100)}% confidence)`);

    nodeGroup.append('circle')
      .attr('data-focus-ring', '')
      .attr('pointer-events', 'none')
      .attr('fill', 'none')
      .attr('opacity', 0)
      .style('stroke', 'var(--primary-container)')
      .attr('stroke-width', 2)
      .attr('vector-effect', 'non-scaling-stroke');

    // Dashed ring for low confidence
    nodeGroup.filter(d => d.confidence < 0.5)
      .append('circle')
      .attr('data-low', '')
      .attr('pointer-events', 'none')
      .attr('fill', 'none')
      .style('stroke', d => wikiTypeVisual(d.type).fg)
      .attr('stroke-width', 1)
      .attr('stroke-dasharray', '3,3')
      .attr('vector-effect', 'non-scaling-stroke');

    // The names are drawn above every circle, so that no circle hides one; what is pressed for a name lies behind the
    // circles (above). The page's own element carries the name for a screen reader. Their size is set against the zoom,
    // so that on screen it is always 12 px; the edge in the card's colour keeps a name readable where it lies over a line.
    const names = g.append('g')
      .attr('aria-hidden', 'true')
      .selectAll('text')
      .data(simNodes)
      .enter()
      .append('text')
      .attr('data-name', '')
      .attr('pointer-events', 'none')
      .text(d => d.title.length > 20 ? d.title.slice(0, 18) + '...' : d.title)
      .attr('text-anchor', 'middle')
      .attr('font-size', 12)
      .style('fill', 'var(--on-surface-variant)')
      .style('stroke', 'var(--surface-container)')
      .style('paint-order', 'stroke')
      .attr('stroke-width', 3)
      .attr('vector-effect', 'non-scaling-stroke')
      .attr('font-family', 'inherit')
      .each(function (d) { d.wide = this.getComputedTextLength(); });

    /** Draws the names that have room, and the one that is pointed at or has the focus. */
    function showNames() {
      names.attr('display', d => (d.named || d === pointed || d === focused ? null : 'none'));
      // A name shown only while its page is pointed at or has the focus may lie over another page: it is not pressed.
      nameSpots.attr('display', d => (d.named ? null : 'none'));
    }

    /**
     * Gives a name to each page whose name would lie over no name given before it, nor over another page's circle. The
     * page with the most links keeps its name even over circles: in the middle of its pages there is no free room.
     */
    function giveNames() {
      type Box = { left: number; right: number; top: number; bottom: number };
      const over = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      const circles = simNodes.map((node) => {
        const r = onScreen(node, zoom);
        return { node, left: node.x! * zoom - r, right: node.x! * zoom + r, top: node.y! * zoom - r, bottom: node.y! * zoom + r };
      });
      const hub = byLinks[0]!.linkCount > 0 ? byLinks[0] : null;
      const taken: Box[] = [];
      for (const node of byLinks) {
        const x = node.x! * zoom;
        const base = node.y! * zoom + onScreen(node, zoom) + 14;
        const at = { left: x - node.wide! / 2 - 3, right: x + node.wide! / 2 + 3, top: base - 12, bottom: base + 5 };
        node.named = !taken.some(o => over(at, o)) && (node === hub || !circles.some(c => c.node !== node && over(at, c)));
        if (node.named) taken.push(at);
      }
      showNames();
    }

    /** Circles, rings and names keep their size on screen, within their limits, at any zoom. */
    function size() {
      nodeGroup.select('[data-mark]').attr('r', d => onScreen(d, zoom) / zoom);
      nodeGroup.select('[data-focus-ring]').attr('r', d => (onScreen(d, zoom) + 8) / zoom);
      nodeGroup.select('[data-low]').attr('r', d => (onScreen(d, zoom) + 4) / zoom);
      presses.attr('r', d => Math.max(onScreen(d, zoom), PRESS) / zoom);
      nameSpots
        .attr('x', d => -d.wide! / 2 / zoom)
        .attr('y', d => (onScreen(d, zoom) + 2) / zoom)
        .attr('width', d => d.wide! / zoom)
        .attr('height', 16 / zoom);
      names.attr('font-size', 12 / zoom).attr('dy', d => (onScreen(d, zoom) + 14) / zoom);
      giveNames();
    }

    // Zoom behavior. Moving the view alone changes neither a size nor which names have room.
    const zoomBehavior = d3Zoom<SVGSVGElement, unknown>()
      .on('zoom', (event) => {
        g.attr('transform', event.transform);
        if (event.transform.k === zoom) return;
        zoom = event.transform.k;
        size();
      });

    svgEl.call(zoomBehavior);

    // Hover effects
    nodeGroup
      .on('mouseenter', function (_event, d) {
        pointed = d;
        showNames();
        select(this).select('circle').attr('stroke-width', 3).attr('fill-opacity', 1);
        names.filter(n => n === d).style('fill', 'var(--on-surface)').attr('font-weight', '600');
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
        pointed = null;
        showNames();
        select(this).select('circle').attr('stroke-width', 2).attr('fill-opacity', (d: any) => 0.5 + d.confidence * 0.5);
        names.style('fill', 'var(--on-surface-variant)').attr('font-weight', 'normal');
        link.attr('stroke-opacity', 1).attr('stroke-width', 1.5).style('stroke', 'var(--input-border)');
      });

    // Drag behavior
    const dragBehavior = d3Drag<SVGGElement, GraphNode>()
      .on('start', (_event, d) => {
        d.fx = d.x;
        d.fy = d.y;
      })
      .on('drag', (event, d) => {
        // The layout moves again only once a page is really dragged: a press must not shift what it is aimed at.
        if (simulation.alphaTarget() === 0) simulation.alphaTarget(0.3).restart();
        d.fx = event.x;
        d.fy = event.y;
      })
      .on('end', (event, d) => {
        if (!event.active) simulation.alphaTarget(0);
        d.fx = null;
        d.fy = null;
      });

    nodeGroup.call(dragBehavior as any);
    spots.call(dragBehavior as any);

    const draw = () => {
      link
        .attr('x1', d => (d.source as GraphNode).x!)
        .attr('y1', d => (d.source as GraphNode).y!)
        .attr('x2', d => (d.target as GraphNode).x!)
        .attr('y2', d => (d.target as GraphNode).y!);

      nodeGroup.attr('transform', d => `translate(${d.x},${d.y})`);
      spots.attr('transform', d => `translate(${d.x},${d.y})`);
      names.attr('transform', d => `translate(${d.x},${d.y})`);
    };

    // Force simulation. Each page is drawn towards the middle, so that pages with no links do not drift out of the box;
    // the pull is stronger across the box's short side.
    const shape = container.clientHeight / container.clientWidth;
    const simulation = forceSimulation(simNodes)
      .force('link', forceLink<GraphNode, GraphEdge>(simEdges)
        .id(d => d.id)
        .distance(100)
        .strength(0.5))
      .force('charge', forceManyBody().strength(-200))
      .force('x', forceX<GraphNode>(0).strength(0.1 * Math.max(1, shape)))
      .force('y', forceY<GraphNode>(0).strength(0.1 * Math.max(1, 1 / shape)))
      .force('collide', forceCollide<GraphNode>().radius(d => radius(d) + 36))
      .stop()
      .on('tick', () => { draw(); giveNames(); });

    // The layout is worked out before it is shown.
    simulation.tick(300);
    draw();

    /**
     * Shows all of the graph, names included, at the largest zoom up to 1. A few pages in a wide box start further in,
     * as far as gives the most names room. The pages stay where they are.
     */
    const fit = () => {
      const width = container.clientWidth;
      const height = container.clientHeight;
      if (!width || !height) return;
      svgEl.attr('width', width).attr('height', height);
      const reach = (k: number) => {
        const edge = { left: Infinity, right: -Infinity, top: Infinity, bottom: -Infinity };
        for (const node of simNodes) {
          const r = onScreen(node, k);
          const half = Math.max(r, node.wide! / 2 + 2);
          edge.left = Math.min(edge.left, node.x! * k - half);
          edge.right = Math.max(edge.right, node.x! * k + half);
          edge.top = Math.min(edge.top, node.y! * k - r);
          edge.bottom = Math.max(edge.bottom, node.y! * k + r + 19);
        }
        return edge;
      };
      const fits = (k: number) => {
        const edge = reach(k);
        return edge.right - edge.left <= width - 16 && edge.bottom - edge.top <= height - 16;
      };
      let scale = 1;
      if (!fits(1)) {
        let low = 0.01;
        let high = 1;
        for (let step = 0; step < 20; step++) {
          const mid = (low + high) / 2;
          if (fits(mid)) low = mid; else high = mid;
        }
        scale = low;
      } else {
        let most = 0;
        for (let k = 1; k <= 2 && fits(k) && most < simNodes.length; k += 0.1) {
          zoom = k;
          giveNames();
          const named = simNodes.filter(node => node.named).length;
          if (named > most) { most = named; scale = k; }
        }
      }
      const edge = reach(scale);
      // A large graph starts further out than the usual least zoom, and can be brought back there.
      zoomBehavior.scaleExtent([Math.min(0.3, scale), 3]);
      zoom = 0;
      svgEl.call(zoomBehavior.transform, zoomIdentity
        .translate(width / 2 - (edge.left + edge.right) / 2, height / 2 - (edge.top + edge.bottom) / 2)
        .scale(scale));
    };
    fit();

    return { fit, stop: () => { simulation.stop(); } };
  }, [nodes, edges]);

  useEffect(() => {
    const graph = render();
    // A new window size only fits the view again, at most once a frame: the layout is not worked out anew.
    let frame = 0;
    const handleResize = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        graph?.fit();
      });
    };
    window.addEventListener('resize', handleResize);
    return () => {
      cancelAnimationFrame(frame);
      graph?.stop();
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
