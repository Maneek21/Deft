/** Rows in the shape of a list of documents while it loads. */
export function SkeletonRows() {
  return (
    <div className="mx-auto flex w-full max-w-[760px] min-w-0 flex-col pt-3" aria-busy="true" aria-label="Loading documents" data-testid="space-docs-loading">
      {[0, 1, 2].map((row) => (
        <div key={row} className="flex min-h-[52px] items-center gap-3 px-2">
          <div className="skeleton h-4 w-4 flex-shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="skeleton h-3.5 w-3/5" />
            <div className="skeleton h-3 w-2/5" />
          </div>
          <div className="skeleton h-5 w-16 flex-shrink-0 rounded-full" />
        </div>
      ))}
    </div>
  );
}
