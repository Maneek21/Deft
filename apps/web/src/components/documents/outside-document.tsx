'use client';

// A copy of a doc as people outside see it: the page behind a link
// (outside-document-page.tsx) and the preview before one is made
// (document-outside-share.tsx) both draw this. Every element is made here from
// the copy's blocks (lib/document-outside-links.ts OutsideNode); no HTML of the
// content is ever read, and a block this does not know is shown as left out.
// Links open in a new tab and say nothing about where they were.

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { NOT_IN_COPY, type LoadImage, type OutsideDocumentPage, type OutsideNode } from '@/lib/document-outside-links';
import { DOCUMENT_BODY_CLASS } from '@/lib/editor/document-body-class';
import { endsAt } from '../drive/outside-file-page';

const text = (node: OutsideNode): string => node.type === 'text' ? node.text ?? '' : node.type === 'leftOut' ? NOT_IN_COPY : (node.content ?? []).map(text).join('');

function headingsOf(root: OutsideNode): OutsideNode[] {
  return (root.content ?? []).flatMap((node) => (node.type === 'heading' ? [node] : headingsOf(node)));
}

function Picture({ image, alt, width, height, load }: { image: number; alt: string; width: number; height: number; load: LoadImage }): JSX.Element {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let made: string | null = null;
    setUrl(null);
    setFailed(false);
    void load(image, controller.signal).catch(() => null).then((blob) => {
      if (controller.signal.aborted) return;
      if (blob) setUrl(made = URL.createObjectURL(blob)); else setFailed(true);
    });
    return () => { controller.abort(); if (made) URL.revokeObjectURL(made); };
  }, [image, load]);
  if (failed) return <p className="text-[13px]" style={{ color: 'var(--on-surface-variant)' }}>Image not available</p>;
  // The room it will take is kept while it loads, so nothing under it moves.
  const room = { aspectRatio: `${width} / ${height}`, width };
  return url
    // eslint-disable-next-line @next/next/no-img-element -- a blob URL made here
    ? <img src={url} alt={alt} className="h-auto max-w-full rounded-lg" style={room} />
    : <div role="status" aria-label="Loading an image" className="skeleton max-w-full rounded-lg" style={room} />;
}

const LEFT_OUT_STYLE = { background: 'var(--surface-container-high)', color: 'var(--on-surface-variant)' };

function marked(node: OutsideNode, key: number): ReactNode {
  let shown: ReactNode = node.text;
  for (const mark of node.marks ?? []) {
    switch (mark.type) {
      case 'bold': shown = <strong>{shown}</strong>; break;
      case 'italic': shown = <em>{shown}</em>; break;
      case 'strike': shown = <s>{shown}</s>; break;
      case 'underline': shown = <u>{shown}</u>; break;
      case 'code': shown = <code>{shown}</code>; break;
      case 'highlight': shown = <mark>{shown}</mark>; break;
      case 'link':
        // The API sends no other kind of address; asked here too, so the page never depends on it.
        if (/^(?:https?:\/\/|mailto:|tel:)/i.test(mark.href ?? '')) {
          shown = <a href={mark.href} target="_blank" rel="noopener noreferrer nofollow" referrerPolicy="no-referrer">{shown}</a>;
        }
        break;
      default: break;
    }
  }
  return <span key={key}>{shown}</span>;
}

type Drawing = { load: LoadImage; headings: OutsideNode[]; goTo: (index: number) => void };

function inline(nodes: OutsideNode[] | undefined): ReactNode {
  if (!nodes || nodes.length === 0) return <br />;
  return nodes.map((node, index) => {
    if (node.type === 'text') return marked(node, index);
    if (node.type === 'hardBreak') return <br key={index} />;
    return <span key={index} data-left-out="" className="whitespace-nowrap rounded-sm px-1 text-[0.875em]" style={LEFT_OUT_STYLE}>{NOT_IN_COPY}</span>;
  });
}

const spanOf = (value: unknown) => (typeof value === 'number' ? value : undefined);

function Block({ node, drawing }: { node: OutsideNode; drawing: Drawing }): JSX.Element | null {
  const { attrs = {} } = node;
  const children = (node.content ?? []).map((child, index) => <Block key={index} node={child} drawing={drawing} />);
  switch (node.type) {
    case 'paragraph': return <p>{inline(node.content)}</p>;
    case 'heading': {
      const Heading = attrs.level === 1 ? 'h1' : attrs.level === 2 ? 'h2' : 'h3';
      return <Heading tabIndex={-1} data-heading={drawing.headings.indexOf(node)} className="outline-none">{inline(node.content)}</Heading>;
    }
    case 'bulletList': return <ul>{children}</ul>;
    case 'orderedList': return <ol start={spanOf(attrs.start)}>{children}</ol>;
    case 'listItem': return <li>{children}</li>;
    case 'taskList': return <ul data-type="taskList">{children}</ul>;
    case 'taskItem': return (
      <li>
        {/* Not `disabled`, which greys it: it looks as in the doc, and nothing can change it. */}
        <label className="pointer-events-none"><input type="checkbox" checked={attrs.checked === true} readOnly tabIndex={-1} aria-disabled="true" aria-label={text(node) || 'Empty item'} /></label>
        <div>{children}</div>
      </li>
    );
    case 'blockquote': return <blockquote>{children}</blockquote>;
    // A code block that does not fit scrolls by itself, by keyboard too.
    case 'codeBlock': return <pre tabIndex={0} role="group" aria-label="Code"><code>{inline(node.content)}</code></pre>;
    case 'horizontalRule': return <hr />;
    case 'table': return <table><tbody>{children}</tbody></table>;
    case 'tableRow': return <tr>{children}</tr>;
    case 'tableHeader':
    case 'tableCell': {
      const Cell = node.type === 'tableHeader' ? 'th' : 'td';
      const align = attrs.align === 'center' || attrs.align === 'right' ? attrs.align : undefined;
      return <Cell colSpan={spanOf(attrs.colspan)} rowSpan={spanOf(attrs.rowspan)} style={align && { textAlign: align }}>{children}</Cell>;
    }
    case 'callout': return (
      <div className="deft-callout">
        <span className="deft-callout-emoji" aria-hidden="true">{String(attrs.emoji ?? '💡')}</span>
        <div className="deft-callout-body">{children}</div>
      </div>
    );
    case 'details': return <details className="deft-toggle" open={attrs.open === true}>{children}</details>;
    case 'detailsSummary': return <summary className="deft-toggle-summary"><span className="min-w-0">{inline(node.content)}</span></summary>;
    case 'detailsContent': return <div className="deft-toggle-content">{children}</div>;
    case 'image': return (
      <div className="my-2">
        <Picture image={Number(attrs.image)} alt={typeof attrs.alt === 'string' ? attrs.alt : 'Image'} width={Number(attrs.width) || 1} height={Number(attrs.height) || 1} load={drawing.load} />
      </div>
    );
    case 'tableOfContents': return drawing.headings.length === 0 ? null : (
      <nav aria-label="Contents" className="my-3.5">
        <ul>
          {drawing.headings.map((heading, index) => (
            // Buttons, not links to a place in the page: what is after `#` in the address is the link's token.
            <li key={index} style={{ marginLeft: (Number(heading.attrs?.level) - 1) * 16 }}>
              <button type="button" className="deft-control text-left underline-offset-2 hover:underline" style={{ color: 'var(--primary)' }} onClick={() => drawing.goTo(index)}>{text(heading) || 'Untitled'}</button>
            </li>
          ))}
        </ul>
      </nav>
    );
    default: return <p data-left-out="" className="my-2 rounded-md px-3 py-2 text-[14px]" style={LEFT_OUT_STYLE}>{NOT_IN_COPY}</p>;
  }
}

export function OutsideDocument({ page, load }: { page: OutsideDocumentPage; load: LoadImage }): JSX.Element {
  const body = useRef<HTMLDivElement>(null);
  const goTo = (index: number) => {
    const heading = body.current?.querySelector<HTMLElement>(`[data-heading="${index}"]`);
    heading?.scrollIntoView({ block: 'start' });
    heading?.focus({ preventScroll: true });
  };
  const drawing: Drawing = { load, headings: headingsOf(page.content), goTo };
  return (
    <article className="mx-auto w-full min-w-0 max-w-[calc(35rem+2.5rem)] px-5 py-8 md:py-14">
      <header className="mb-6">
        <p className="mb-3 text-[13px] [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface-variant)' }}>
          A doc from <strong className="font-medium" style={{ color: 'var(--on-surface)' }}>{page.workspace_name}</strong>
        </p>
        <h1 className="deft-doc-title [overflow-wrap:anywhere]" style={{ color: 'var(--on-surface)' }}>{page.title}</h1>
      </header>
      {/* A long word breaks where it must; in a table only once its column can't grow, so ordinary words stay whole and the table scrolls. */}
      <div ref={body} className={`${DOCUMENT_BODY_CLASS} [overflow-wrap:anywhere] [&_:is(td,th)]:[overflow-wrap:break-word]`}>
        {(page.content.content ?? []).map((node, index) => <Block key={index} node={node} drawing={drawing} />)}
      </div>
      <footer className="mt-10 border-t pt-4 text-[13px]" style={{ borderColor: 'var(--ghost-border)', color: 'var(--on-surface-variant)' }}>
        This is a copy. The link ends on {endsAt(page.expires_at)}.
      </footer>
    </article>
  );
}
