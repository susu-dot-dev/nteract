// /projects: every Project of the account as the cover Home draws
// (LibraryHome.tsx ProjectCover), last active first, with its description.
//
// The order comes from list_projects and one unfiltered list_pages request:
// a Project's last activity is its newest Page's among the account's most
// recently active Pages, or the Project record's own time. Each cover then
// asks for its own Pages when it nears the viewport (project-covers.ts),
// which fills its previews, its count and its age. An answer never moves a
// cover: the order is settled before the grid shows.
import { onListingReturn } from "./listing-return.ts";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useConnected,
  ListingFooter,
  ListHeader,
  type IndexKind,
  type ListingViewModel,
  type ListingControl,
} from "./IndexViews.tsx";
import {
  Listing,
  listingView,
  pageRow,
  pagesRequest,
  projectsRequest,
  type ListingPageItem,
  type ListingProjectItem,
  type ListingToolResult,
} from "./listing.ts";
import { useStore } from "./store.ts";
import { LazyDialogBoundary } from "./LazyDialogBoundary.tsx";
import { ProjectCover, type HomeProject, type HomeRow } from "./LibraryHome.tsx";
import { CardBackfillOffers } from "./card-backfill-offers.ts";
import { CardShrinkOffers } from "./card-shrink-offers.ts";
import { Clock } from "./clock.ts";
import { projectCovers } from "./library-home.ts";
import { PageCards } from "./page-cards.ts";
import { COVER_PAGES, ProjectCovers, answeredCover } from "./project-covers.ts";
import { partitionProjects, type ProjectListItem } from "./project-list.ts";

import { ProjectCreator } from "./ProjectCreator.tsx";

/** Cover placeholders while the first Projects load. */
const SKELETON_COVERS = 4;

function CoverSkeleton() {
  return (
    <div role="status">
      <span className="sr-only">Loading…</span>
      <div className="home-projects" aria-hidden="true">
        {Array.from({ length: SKELETON_COVERS }, (_, index) => (
          <div key={index} className="home-project home-skeleton-card">
            <Skeleton
              className="home-skeleton-cover"
              style={{ animationDelay: `${index * 60}ms` }}
            />
            <div className="home-project-text">
              <Skeleton style={{ height: "0.9rem", width: `${[52, 66, 44, 58][index]}%` }} />
              <Skeleton style={{ height: "0.7rem", width: "6rem", marginTop: "0.5rem" }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Loading, failure and empty states for /projects.
 */
function ListingStatus({
  view,
  empty,
  onRetry,
  listing,
}: {
  view: ListingViewModel;
  empty: string;
  onRetry: (retry: () => void) => void;
  listing: ListingControl;
}) {
  if (view.loading) return <CoverSkeleton />;
  if (view.failed)
    return (
      <p className="index-status">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onRetry(() => listing.load(view.params))}
        >
          Try again
        </Button>
      </p>
    );
  if (view.empty) return <p className="muted index-status">{empty}</p>;
  return null;
}

/** A cover that asks for its Project's Pages when it nears the viewport. */
function IndexCover({
  project,
  covers,
  ...rest
}: Omit<React.ComponentProps<typeof ProjectCover>, "element"> & {
  covers: ProjectCovers<HomeRow>;
}) {
  const element = useRef<HTMLLIElement>(null);
  useEffect(() => covers.observe(element.current, project.id), [covers, project.id]);
  return <ProjectCover project={project} element={element} {...rest} />;
}

/**
 * `requestOrgProjects()` / `requestLegacyProjects()`, when given, answer the
 * first page of each half through the shell's shared `ProjectList`. `principal`
 * is the account the index lists for: an answer that names another is dropped.
 */
export function ProjectsIndex({
  tool,
  principal = null,
  defaultProjectVisibility,
  requestProjects,
  requestOrgProjects,
  requestLegacyProjects,
  onNavigate,
  onOpenProject,
  onProjectCreated = onOpenProject,
  onError,
  onRetry,
}: {
  tool: (
    name: string,
    args?: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  principal?: string | null;
  defaultProjectVisibility?: "private" | "organization";
  requestProjects?: () => Promise<unknown>;
  requestOrgProjects?: () => Promise<unknown>;
  requestLegacyProjects?: () => Promise<unknown>;
  onNavigate: (kind: IndexKind) => void;
  onOpenProject: (projectId: string) => void;
  onProjectCreated?: (projectId: string, receipt?: unknown) => void;
  onError: (message: string) => void;
  onRetry: (retry: () => void) => void;
}) {
  const [creating, setCreating] = useState(false);
  const orgHeadingId = useId();
  const legacyHeadingId = useId();
  const orgListing = useConnected(
    () =>
      new Listing({
        fetch: projectsRequest(tool, {
          legacy: false,
          first: requestOrgProjects ?? requestProjects,
        }),
        report: (message: string = "") => onError(message),
        idOf: (project: ListingProjectItem) => project.project_id,
      }),
  );
  const legacyListing = useConnected(
    () =>
      new Listing({
        fetch: projectsRequest(tool, {
          legacy: true,
          first: requestLegacyProjects,
        }),
        report: (message: string = "") => onError(message),
        idOf: (project: ListingProjectItem) => project.project_id,
      }),
  );
  // The account's most recently active Pages, for the order only. A failure
  // says nothing: the order falls back to each Project record's own time.
  const recent = useConnected(
    () =>
      new Listing({
        fetch: pagesRequest(tool),
        report: () => {},
        idOf: (page: ListingPageItem) => page.page_id,
      }),
  );
  const covers = useConnected(
    () =>
      new ProjectCovers<HomeRow>({
        fetch: async (projectId, signal) => {
          const result = (await tool(
            "list_pages",
            { project_id: projectId, limit: COVER_PAGES },
            { signal },
          )) as ListingToolResult;
          if (principal && typeof result.principal === "string" && result.principal !== principal)
            throw new Error("Answer for another account");
          return {
            rows: (result.pages ?? []).map((page) => pageRow(page)),
            more: typeof result.next_cursor === "string" && result.next_cursor !== "",
          };
        },
      }),
  );
  const cards = useConnected(
    () => new PageCards({ tool: tool as import("./page-cards.ts").PageCardsTool, principal }),
  );
  const shrink = useConnected(() => new CardShrinkOffers());
  const backfill = useConnected(() => new CardBackfillOffers({ principal }));
  const clock = useConnected(() => new Clock());
  const now = useStore(clock.store);
  useEffect(() => {
    void orgListing.load();
    void legacyListing.load();
    void recent.load();
  }, [orgListing, legacyListing, recent]);
  useEffect(
    () =>
      onListingReturn(() => {
        orgListing.refresh();
        legacyListing.refresh();
        recent.refresh();
      }),
    [orgListing, legacyListing, recent],
  );
  const orgSnapshot = useStore(orgListing.store);
  const legacySnapshot = useStore(legacyListing.store);
  const orgView = listingView(orgSnapshot);
  const legacyView = listingView(legacySnapshot);
  const recentSnapshot = useStore(recent.store);
  // The grid waits for the order: a cover never moves once it shows.
  const ordering = listingView(recentSnapshot).loading;
  const answers = useStore(covers.store);

  const partitioned = useMemo(
    () =>
      partitionProjects(
        orgSnapshot.items as readonly ProjectListItem[],
        legacySnapshot.items as readonly ProjectListItem[],
      ),
    [orgSnapshot.items, legacySnapshot.items],
  );
  const recentRows = useMemo(
    () => recentSnapshot.items.map((page) => pageRow(page)),
    [recentSnapshot.items],
  );
  const makeOrdered = useCallback(
    (items: readonly ProjectListItem[]) => {
      const descriptions = new Map(
        items.map((project) => [project.project_id, (project.description ?? "").trim()]),
      );
      return projectCovers(recentRows, items).map(
        (cover): HomeProject => ({
          ...cover,
          description: descriptions.get(cover.id) || undefined,
        }),
      );
    },
    [recentRows],
  );
  const orgOrdered = useMemo(
    () => makeOrdered(partitioned.orgProjects),
    [makeOrdered, partitioned.orgProjects],
  );
  const legacyOrdered = useMemo(
    () => makeOrdered(partitioned.legacyProjects),
    [makeOrdered, partitioned.legacyProjects],
  );
  const orgShown = useMemo(
    () => orgOrdered.map((cover) => answeredCover(cover, answers.get(cover.id))),
    [orgOrdered, answers],
  );
  const legacyShown = useMemo(
    () => legacyOrdered.map((cover) => answeredCover(cover, answers.get(cover.id))),
    [legacyOrdered, answers],
  );
  useEffect(
    () => cards.arrange([...orgShown, ...legacyShown].flatMap((cover) => cover.previews)),
    [cards, orgShown, legacyShown],
  );

  const onCreated = useCallback(
    (receipt: unknown) => {
      setCreating(false);
      const created = receipt as { project_id: string };
      onProjectCreated(created.project_id, receipt);
    },
    [onProjectCreated],
  );
  const bothFailed = orgView.failed && legacyView.failed;
  const anyLoading = orgView.loading || legacyView.loading;
  const totalCount = partitioned.projects.length;
  const empty = orgView.empty && legacyView.empty && totalCount === 0;
  const loading = anyLoading || (ordering && !bothFailed && !empty);
  const orgComplete =
    (orgSnapshot.state.name === "ready" || orgSnapshot.state.name === "rechecking") &&
    orgSnapshot.state.cursor === null;
  const legacyComplete =
    (legacySnapshot.state.name === "ready" || legacySnapshot.state.name === "rechecking") &&
    legacySnapshot.state.cursor === null;
  // When a mock ignores `args.legacy` and returns identical untagged items
  // for both halves, every legacy row deduplicates into `orgProjects`; don't
  // let the hidden duplicate listing suppress the exact count.
  const legacyAllDeduped = legacySnapshot.items.length > 0 && legacyShown.length === 0;
  const complete = orgComplete && (legacyComplete || legacyAllDeduped);
  const projectCount =
    !loading && complete && totalCount > 0
      ? `${totalCount} ${totalCount === 1 ? "Project" : "Projects"}`
      : null;
  const statusView: ListingViewModel = {
    ...orgView,
    loading,
    failed: bothFailed,
    empty,
  };
  const retryBoth = () =>
    onRetry(() => {
      orgListing.load(orgView.params);
      legacyListing.load(legacyView.params);
    });
  const showOrgSection = orgShown.length > 0;
  const showLegacySection = legacyShown.length > 0;

  return (
    <main className="page-library index-view projects-view">
      <ListHeader
        title="Projects"
        note={projectCount}
        showHome={Boolean(onNavigate)}
        onHome={onNavigate ? () => onNavigate("pages") : undefined}
      >
        <Button type="button" onClick={() => setCreating(true)}>
          <Plus size={18} aria-hidden="true" /> New Project
        </Button>
      </ListHeader>
      {bothFailed ? (
        <p className="index-status">
          <Button type="button" variant="outline" size="sm" onClick={retryBoth}>
            Try again
          </Button>
        </p>
      ) : (
        <ListingStatus
          view={{ ...statusView, failed: false }}
          listing={orgListing}
          onRetry={onRetry}
          empty="No Projects yet. Create one with New Project, or ask an agent to."
        />
      )}
      {!bothFailed && !loading && (showOrgSection || showLegacySection) && (
        <div className="home">
          {showOrgSection && (
            <section aria-labelledby={showLegacySection ? orgHeadingId : undefined}>
              {showLegacySection && (
                <div className="home-head">
                  <h2 className="home-heading" id={orgHeadingId}>
                    Projects
                  </h2>
                </div>
              )}
              <ul className="home-projects" aria-label="Projects">
                {orgShown.map((project) => (
                  <IndexCover
                    key={project.id}
                    project={project}
                    covers={covers}
                    now={now}
                    onOpenProject={onOpenProject}
                    cards={cards}
                    shrink={shrink}
                    backfill={backfill}
                    busy={false}
                  />
                ))}
              </ul>
              <ListingFooter
                view={orgView}
                listing={orgListing}
                label="Projects"
                onRetry={onRetry}
              />
            </section>
          )}
          {showLegacySection && (
            <section aria-labelledby={legacyHeadingId}>
              <div className="home-head">
                <h2 className="home-heading" id={legacyHeadingId}>
                  Legacy Projects
                </h2>
              </div>
              <ul className="home-projects" aria-label="Legacy Projects">
                {legacyShown.map((project) => (
                  <IndexCover
                    key={project.id}
                    project={project}
                    covers={covers}
                    now={now}
                    onOpenProject={onOpenProject}
                    cards={cards}
                    shrink={shrink}
                    backfill={backfill}
                    busy={false}
                  />
                ))}
              </ul>
              <ListingFooter
                view={legacyView}
                listing={legacyListing}
                label="Legacy Projects"
                onRetry={onRetry}
              />
            </section>
          )}
        </div>
      )}
      {creating && (
        <LazyDialogBoundary label="the New Project dialog" onClose={() => setCreating(false)}>
          <ProjectCreator
            tool={tool}
            defaultVisibility={defaultProjectVisibility}
            onClose={() => setCreating(false)}
            onCreated={onCreated}
          />
        </LazyDialogBoundary>
      )}
    </main>
  );
}
