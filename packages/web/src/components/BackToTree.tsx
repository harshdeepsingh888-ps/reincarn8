/**
 * The way back from a selected row's details to its row, where the details
 * are below the tree (see lib/details-in-view.ts); beside it there is no
 * need of one.
 */
export function BackToTree({ onClick }: { onClick(): void }) {
  return (
    <div className="px-4 pt-3 lg:hidden">
      <button type="button" onClick={onClick} className="key small">
        <span aria-hidden="true">↑ </span>
        Back to the tree
      </button>
    </div>
  );
}
