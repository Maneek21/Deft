'use client';

import { useEffect, useLayoutEffect, useRef, useCallback, useState } from 'react';
import {
  forceSimulation, forceLink, forceManyBody, forceCollide, forceX, forceY,
  type SimulationNodeDatum, type SimulationLinkDatum,
} from 'd3-force';
import { select } from 'd3-selection';
import { drag as d3Drag } from 'd3-drag';
import { zoom as d3Zoom, zoomIdentity, zoomTransform } from 'd3-zoom';
import { WIKI_TYPES, WikiTypeTag, wikiTypeVisual } from '@/components/wiki-marks';
import { GraphLineKey, LINE_COLOUR, dashFor, lineWords, linesOf, reasonOf, type GraphEdgeData } from './graph-lines';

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

interface GraphEdge extends SimulationLinkDatum<GraphNode>, Omit<GraphEdgeData, 'source' | 'target'> {
  source: string | GraphNode;
  target: string | GraphNode;
}

/**
 * What the readout under the map says: a line's reason, or the lines of the page with the keyboard focus. `shown` is how
 * many of the page's lines fit in the strip; the rest are counted, and the panel lists them all once the page is open.
 */
type Readout = { kind: 'line'; text: string } | { kind: 'page'; title: string; lines: string[]; shown: number } | null;

/** A circle grows with its page's links, up to 64 px across. */
const radius = (node: GraphNode) => Math.min(32, 12 + node.linkCount * 4);
/** The circle's radius in px on screen at a zoom: never under 12 px across, never over 64. */
const onScreen = (node: GraphNode, zoom: number) => Math.max(6, Math.min(32, radius(node) * zoom));
/** Half of the 44 px a finger needs. */
const PRESS = 22;
/** The halo under a page's name, in px on screen: lines pass behind the words. */
const NAME_HALO = 4;
/** What is pressed for a line, in px on screen: 44 px for a finger. It lies under the pages' own 44 px circles. */
const LINE_PRESS = { fine: 18, coarse: 44 };

interface Props {
  nodes: { id: string; slug: string; title: string; type: string; confidence: number }[];
  edges: GraphEdgeData[];
  /** `how` says whether a key or a pointer opened it: a key press moves the focus into what opens. */
  onNodeClick: (slug: string, how: 'key' | 'pointer') => void;
  /** The page open beside the map: its lines and neighbours stay highlighted. */
  selectedSlug?: string | null;
}

/** A page's lines listed in the readout; the rest are counted. */
const READOUT_LINES = 6;

export default function KnowledgeGraph({ nodes, edges, onNodeClick, selectedSlug = null }: Props) {
  const svgRef = useRef<SVGSVGElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // Held in a ref: the page passes a new function each time it renders, and that must not draw the graph anew.
  const openRef = useRef(onNodeClick);
  openRef.current = onNodeClick;
  const selectedRef = useRef(selectedSlug);
  selectedRef.current = selectedSlug;
  const [readout, setReadout] = useState<Readout>(null);
  const readoutRef = useRef<HTMLDivElement>(null);
  const graphRef = useRef<{ refit: () => void; stop: () => void; highlight: () => void } | null>(null);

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

    // Draw edges: a link a person or AI made is solid, a line the map found is dashed (graph-lines.ts), in one colour.
    const link = g.append('g')
      .selectAll('line')
      .data(simEdges)
      .enter()
      .append('line')
      .attr('data-line-kind', d => d.kind ?? 'link')
      .style('stroke', LINE_COLOUR)
      .attr('stroke-opacity', 1)
      // Width and dash are set against the zoom (paintLines), so that both keep their size on screen.
      .attr('stroke-width', 1.5);

    const idOf = (end: string | GraphNode) => (typeof end === 'object' ? end.id : end);
    const byId = new Map(simNodes.map(n => [n.id, n]));
    const titleOf = (id: string) => byId.get(id)?.title ?? 'A page';
    const plain = (d: GraphEdge): GraphEdgeData => ({ source: idOf(d.source), target: idOf(d.target), kind: d.kind, reason: d.reason });

    let pointed: GraphNode | null = null;
    let focused: GraphNode | null = null;
    /** The line under the pointer, and the one pressed last (touch has no hover): their reason shows. */
    let pointedLine: GraphEdge | null = null;
    let pressedLine: GraphEdge | null = null;
    /**
     * What was used last. After a key moves the focus, the page with the focus wins over whatever lies under a pointer
     * that has not moved (the map may even slide under it); a pointer that moves takes over again.
     */
    let lastInput: 'key' | 'pointer' = 'pointer';
    let pointerAt: [number, number] | null = null;
    let zoom = 1;

    const selectedNode = () => (selectedRef.current ? simNodes.find(n => n.slug === selectedRef.current) ?? null : null);

    /**
     * The readout under the map: a line's reason first, else the lines of the page with the keyboard focus. A page open
     * beside the map lists all of its lines there, so it does not fill the readout.
     */
    function speak() {
      const line = lastInput === 'key' && focused ? null : pointedLine ?? pressedLine;
      if (line) {
        setReadout({ kind: 'line', text: lineWords(plain(line), titleOf) });
        return;
      }
      const page = focused;
      if (!page) {
        setReadout(null);
        return;
      }
      const lines = linesOf(edges, page.id);
      setReadout({
        kind: 'page',
        title: page.title,
        lines: lines.map(({ edge, other }) => `${titleOf(other)}: ${reasonOf(edge)}`),
        shown: Math.min(lines.length, READOUT_LINES),
      });
    }

    // What is pressed for a line: a wide unseen stroke over it, under the pages.
    const lineSpots = g.append('g')
      .attr('aria-hidden', 'true')
      .selectAll('line')
      .data(simEdges)
      .enter()
      .append('line')
      .attr('data-line-spot', '')
      .style('stroke', 'transparent')
      .attr('stroke-width', window.matchMedia?.('(pointer: coarse)').matches ? LINE_PRESS.coarse : LINE_PRESS.fine)
      .attr('pointer-events', 'stroke')
      .attr('vector-effect', 'non-scaling-stroke')
      .attr('cursor', 'help')
      .on('mouseenter', (_event, d) => { pointedLine = d; speak(); })
      .on('mouseleave', () => { pointedLine = null; speak(); })
      .on('click', (event: MouseEvent, d) => {
        event.stopPropagation();
        lastInput = 'pointer';
        pressedLine = pressedLine === d ? null : d;
        showLine();
      });
    /** A pressed line keeps its reason in the readout until the map or another line is pressed. */
    function showLine() { speak(); }
    // A press on the empty map lets go of a pressed line.
    svgEl.on('click.lines', () => { if (!pressedLine) return; pressedLine = null; speak(); });
    // Only a pointer that really moves takes over from the keyboard: a browser may report a pointer over what slid under it.
    svgEl.on('pointermove.input', (event: PointerEvent) => {
      const moved = !pointerAt || pointerAt[0] !== event.clientX || pointerAt[1] !== event.clientY;
      pointerAt = [event.clientX, event.clientY];
      if (!moved || lastInput === 'pointer') return;
      lastInput = 'pointer';
      highlight();
      speak();
    });

    // What is pressed, unseen and behind every drawn circle, so that a circle under the pointer always wins: each
    // page's 44 px circle, and over those the places of the names. Each is pressed, pointed at and dragged as its page is.
    const behind = g.append('g').attr('aria-hidden', 'true');
    const presses = behind.selectAll('circle').data(simNodes).enter().append('circle').attr('data-hit', '');
    const nameSpots = behind.selectAll('rect').data(simNodes).enter().append('rect').attr('data-name-spot', '');
    const spots = behind.selectAll<SVGElement, GraphNode>('circle, rect');
    spots
      .attr('fill', 'transparent')
      .attr('cursor', 'pointer')
      .on('click', (_event, d) => openRef.current(d.slug, 'pointer'))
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
      .attr('data-graph-node', d => d.slug)
      .attr('aria-label', d => `${d.title} (${wikiTypeVisual(d.type).label}, ${Math.round(d.confidence * 100)}% confidence)`)
      .style('outline', 'none')
      .on('click', (event: MouseEvent, d) => openRef.current(d.slug, event.detail === 0 ? 'key' : 'pointer'))
      .on('keydown', (event: KeyboardEvent, d) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        openRef.current(d.slug, 'key');
      })
      .on('focus', function (_event, d) {
        const node = this as SVGGElement;
        if (!node.matches(':focus-visible')) return;
        focused = d;
        // The keyboard has moved on: no line pressed or pointed at before speaks over the page with the focus.
        lastInput = 'key';
        pressedLine = null;
        pointedLine = null;
        select(node).select('[data-focus-ring]').attr('opacity', 1);
        highlight();
        speak();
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
        highlight();
        speak();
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
    // so that on screen it is always 12 px. A halo in the card's own colour, 4 px on screen whatever the zoom (set with
    // the size below), lies under each name's ink: a line passes behind the words, in light and dark alike.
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
      .attr('stroke-width', NAME_HALO)
      .attr('stroke-linejoin', 'round')
      .attr('font-family', 'inherit')
      .each(function (d) { d.wide = this.getComputedTextLength(); });

    /** The page whose lines are shown: pointed at, else with the focus, else open beside the map; after a key, the focus first. */
    const active = () => (lastInput === 'key' ? focused ?? pointed : pointed ?? focused) ?? selectedNode();
    /** The pages at the other end of the active page's lines. */
    let neighbours = new Set<GraphNode>();

    /** Draws the names that have room, and the active page's always. */
    function showNames() {
      const now = active();
      names.attr('display', d => (d.named || d === now || d === pointed || d === focused ? null : 'none'));
      // A name shown only while its page is pointed at or has the focus may lie over another page: it is not pressed.
      nameSpots.attr('display', d => (d.named ? null : 'none'));
    }

    /**
     * Gives a name to each page whose name would lie over no name given before it, nor over another page's circle. The
     * page with the most links keeps its name even over circles: in the middle of its pages there is no free room.
     * The active page's name comes first and always holds its place; its neighbours come next, and like every other
     * name they are shown only where they have room (the page's lines are all listed beside the map).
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
      const now = active();
      const order = now
        ? [now, ...byLinks.filter(n => n !== now && neighbours.has(n)), ...byLinks.filter(n => n !== now && !neighbours.has(n))]
        : byLinks;
      for (const node of order) {
        const x = node.x! * zoom;
        const base = node.y! * zoom + onScreen(node, zoom) + 14;
        const at = { left: x - node.wide! / 2 - 3, right: x + node.wide! / 2 + 3, top: base - 12, bottom: base + 5 };
        node.named = !taken.some(o => over(at, o)) && (node === hub || !circles.some(c => c.node !== node && over(at, c)));
        if (node.named || node === now) taken.push(at);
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
      names.attr('font-size', 12 / zoom).attr('stroke-width', NAME_HALO / zoom).attr('dy', d => (onScreen(d, zoom) + 14) / zoom);
      paintLines();
      giveNames();
    }

    /** Whether the person zoomed or moved the map: a new size of the box then keeps their view. */
    let moved = false;
    // Zoom behavior. Moving the view alone changes neither a size nor which names have room.
    const zoomBehavior = d3Zoom<SVGSVGElement, unknown>()
      .on('zoom', (event) => {
        if (event.sourceEvent) moved = true;
        g.attr('transform', event.transform);
        if (event.transform.k === zoom) return;
        zoom = event.transform.k;
        size();
      });

    svgEl.call(zoomBehavior);

    const touches = (line: GraphEdge, node: GraphNode) => idOf(line.source) === node.id || idOf(line.target) === node.id;

    /**
     * Lines keep their width and dash on screen at any zoom. With a page active, its lines take its kind's colour and
     * twice the width; every other line stays as it was, as easy to see and to press. The dash still tells a found line
     * from a made one.
     */
    function paintLines() {
      const now = active();
      link
        .attr('stroke-dasharray', d => {
          const dash = dashFor(d.kind);
          return dash ? `${dash[0] / zoom},${dash[1] / zoom}` : null;
        })
        .attr('stroke-width', d => (now && touches(d, now) ? 3 : 1.5) / zoom)
        .attr('data-line-active', d => (now && touches(d, now) ? '' : null))
        .style('stroke', d => (now && touches(d, now) ? wikiTypeVisual(now.type).fg : LINE_COLOUR));
    }

    /** The page pointed at, with the focus or open beside the map stands out, with its lines and its neighbours. */
    function highlight() {
      const now = active();
      neighbours = new Set(now ? linesOf(edges, now.id).map(({ other }) => byId.get(other)).filter((n): n is GraphNode => Boolean(n)) : []);
      nodeGroup
        .attr('data-active', d => (d === now ? '' : null))
        .attr('data-neighbour', d => (neighbours.has(d) ? '' : null));
      nodeGroup.select('[data-mark]')
        // Only the active page has the wide edge, so that what is pointed at is never in doubt; its neighbours are
        // filled in, keep their names and are reached by its coloured lines.
        .attr('stroke-width', d => (d === now ? 3 : 2))
        .attr('fill-opacity', d => (d === now || neighbours.has(d) ? 1 : 0.5 + d.confidence * 0.5));
      names
        .style('fill', d => (d === now || neighbours.has(d) ? 'var(--on-surface)' : 'var(--on-surface-variant)'))
        .attr('font-weight', d => (d === now ? '600' : 'normal'));
      paintLines();
      giveNames();
    }

    // Hover effects
    nodeGroup
      .on('mouseenter', (_event, d) => { pointed = d; highlight(); })
      .on('mouseleave', () => { pointed = null; highlight(); });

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
      for (const lines of [link, lineSpots]) {
        lines
          .attr('x1', d => (d.source as GraphNode).x!)
          .attr('y1', d => (d.source as GraphNode).y!)
          .attr('x2', d => (d.target as GraphNode).x!)
          .attr('y2', d => (d.target as GraphNode).y!);
      }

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
    // A page already open beside the map (the map was drawn anew) is shown with its lines at once.
    highlight();
    speak();

    /** A new size of the box: fitted again, unless the person zoomed or moved the map, whose view then stays. */
    const refit = () => {
      if (!moved) { fit(); return; }
      svgEl.attr('width', container.clientWidth).attr('height', container.clientHeight);
    };
    return { refit, stop: () => { simulation.stop(); }, highlight: () => { highlight(); speak(); } };
  }, [nodes, edges]);

  useEffect(() => {
    const graph = render();
    graphRef.current = graph ?? null;
    // A new size of the window, or of the map when a panel opens beside it, only fits the view again, at most once a
    // frame: the layout is not worked out anew.
    let frame = 0;
    const handleResize = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        graph?.refit();
      });
    };
    window.addEventListener('resize', handleResize);
    let seen = '';
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(([entry]) => {
      const size = `${Math.round(entry!.contentRect.width)}x${Math.round(entry!.contentRect.height)}`;
      if (seen && size !== seen) handleResize();
      seen = size;
    });
    if (containerRef.current) observer?.observe(containerRef.current);
    return () => {
      cancelAnimationFrame(frame);
      graph?.stop();
      graphRef.current = null;
      observer?.disconnect();
      window.removeEventListener('resize', handleResize);
    };
  }, [render]);

  useEffect(() => { graphRef.current?.highlight(); }, [selectedSlug]);

  // A page's lines are listed only as far as the strip shows them, so nothing in it needs scrolling (the keyboard
  // could not scroll it without leaving the page): the rest are counted, one line fewer at a time until it fits.
  useLayoutEffect(() => {
    const strip = readoutRef.current;
    if (!strip || readout?.kind !== 'page' || readout.shown === 0) return;
    if (strip.scrollHeight > strip.clientHeight + 1) setReadout({ ...readout, shown: readout.shown - 1 });
  }, [readout]);

  return (
    <>
      <div ref={containerRef} data-graph-drawing className="relative min-h-[200px] w-full flex-1 overflow-hidden">
        <svg ref={svgRef} className="absolute inset-0 h-full w-full" />
      </div>
      {/*
        Why a line is drawn: for a pointer resting on it, a finger pressing it, and a page with the keyboard focus. Its
        own strip under the drawing, of one height, so it never lies over a page and the map's size never changes with it.
      */}
      {edges.length > 0 && (
        <div ref={readoutRef} data-graph-readout className="h-20 flex-shrink-0 overflow-y-auto border-t border-[var(--ghost-border)] px-3 py-1.5 text-[13px] [overflow-wrap:anywhere]">
          {!readout && (
            <p style={{ color: 'var(--on-surface-variant)' }}>Point at or tap a line, or focus a page, to see its connections.</p>
          )}
          <div data-graph-reason role="status" aria-live="polite" style={{ color: 'var(--on-surface)' }}>
            {readout?.kind === 'line' && readout.text}
            {readout?.kind === 'page' && (
              <>
                <span className="font-medium">{readout.title}</span>
                {readout.lines.length === 0 ? (
                  <span style={{ color: 'var(--on-surface-variant)' }}>: no lines yet.</span>
                ) : (
                  <ul className="mt-0.5" style={{ color: 'var(--on-surface-variant)' }}>
                    {readout.lines.slice(0, readout.shown).map((line, i) => <li key={i}>{line}</li>)}
                    {readout.lines.length > readout.shown && <li>and {readout.lines.length - readout.shown} more: open the page to see them all.</li>}
                  </ul>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {/* Legend */}
      <div data-graph-legend className="flex flex-shrink-0 flex-wrap items-center gap-1.5 border-t border-[var(--ghost-border)] p-2">
        <GraphLineKey />
        {WIKI_TYPES.map(type => <WikiTypeTag key={type} type={type} />)}
        <span className="deft-chip">Dashed ring: low confidence</span>
      </div>
    </>
  );
}
