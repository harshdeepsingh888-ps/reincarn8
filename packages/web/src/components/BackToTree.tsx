/**
 * The way back from a selected row's details to its row, where the details
 * are below the tree (see lib/details-in-view.ts); beside it there is no
 * need of one.
 */
export function BackToTree({ onClick }: { onClick(): void }) {
  return (
    <div className="px-4 pt-3 lg:hidden">
      <button type="button" onClick={onClick} className="py-1 text-sm text-indigo-600 underline dark:text-indigo-400">
        <span aria-hidden="true">↑ </span>
        Back to the tree
      </button>
    </div>
  );
}
