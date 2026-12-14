import { ReactNode, HTMLAttributes } from 'react';

type Props = HTMLAttributes<HTMLDivElement> & {
  children: ReactNode;
  /** When true, applies the right-edge fade indicating more content is scrollable. Default true. */
  fade?: boolean;
};

/**
 * Horizontally-scrollable strip with a right-edge mask-fade affordance.
 * Use for rows of filters and chips, or any chrome where mobile users would otherwise miss off-screen content.
 * A switch between views is SegmentedTabs, which keeps its open tab in view.
 * It has no role of its own: a caller whose children are role="tab" passes
 * role="tablist" (a tablist without tabs fails WCAG, 164 P11).
 */
export function TabStrip({ children, fade = true, className = '', ...rest }: Props) {
  const fadeStyle = fade
    ? {
        WebkitMaskImage: 'linear-gradient(to right, black 0, black calc(100% - 24px), transparent 100%)',
        maskImage: 'linear-gradient(to right, black 0, black calc(100% - 24px), transparent 100%)',
      }
    : undefined;
  return (
    <div
      // The 4 px edge is room for a focus ring, which the strip would cut off.
      className={`flex gap-1.5 overflow-x-auto overflow-y-hidden no-scrollbar ${fade ? '-m-1 p-1 ' : ''}${className}`}
      style={fadeStyle}
      {...rest}
    >
      {children}
    </div>
  );
}
