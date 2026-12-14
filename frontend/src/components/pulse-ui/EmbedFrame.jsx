import { PageShell } from './PageHero';

/**
 * EmbedFrame — a page's frame that knows when it is a hub tab (8 Dec 26).
 *
 * TabHub renders each tab with `embedded`. A tab that still draws its own
 * PageShell nests a second shell inside the hub's, which steals clicks and
 * doubles the header. Wrap the page in this instead of PageShell:
 *
 *   <EmbedFrame embedded={embedded} className="my-page" hero={<PageHero … actions={…} />}>
 *
 * Standalone: exactly PageShell with the hero as its dock. Embedded: the hero is
 * dropped (the hub has one) and its `actions` become a toolbar row.
 */
export default function EmbedFrame({ embedded, hero, className, children }) {
  if (!embedded) return <PageShell className={className} dock={hero}>{children}</PageShell>;
  const actions = hero?.props?.actions;
  return (
    <div className={className}>
      {actions && (
        <div className="pulse-embed-toolbar" style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
          {actions}
        </div>
      )}
      {children}
    </div>
  );
}
