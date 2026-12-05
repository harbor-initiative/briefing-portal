import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { DocumentView } from "@/components/document-view";
import { formatDate } from "@/components/format";
import { firstParam, type SearchParams } from "@/components/params";
import { ReaderWorkspace } from "@/components/reader/reader-workspace";
import { ReaderSession } from "@/components/reader-session";
import { listAnnotations } from "@/lib/annotations";
import { mintContentToken } from "@/lib/content";
import { withUser } from "@/lib/db";
import { publicDemoMode } from "@/lib/env";
import { getPreferences } from "@/lib/preferences";
import { getItem, getItemChangesets, listShares } from "@/lib/queries";
import { getReadSessionUser } from "@/lib/session";
import type { ContentKind } from "@/lib/types";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Briefing" };

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<SearchParams>;
};

function isMarkdown(mime: string | null, entryPath: string | null): boolean {
  const raw = (mime ?? "").toLowerCase();
  if (raw.includes("markdown")) return true;
  return Boolean(entryPath && /\.md$/i.test(entryPath));
}

export default async function ReaderPage({ params, searchParams }: Props) {
  const user = await getReadSessionUser();
  if (!user) redirect("/login");
  const readOnly = publicDemoMode();

  const { slug } = await params;
  const item = await getItem(user.id, slug);
  if (!item) notFound();

  const query = await searchParams;
  const requestedMode = firstParam(query.mode);
  const markdown = isMarkdown(item.mime, item.entryPath);
  const contentKind: ContentKind = item.interactive
    ? "interactive"
    : item.contentKind ?? "legacy";
  const semantic = contentKind === "semantic";
  const supportsModeToggle = semantic || markdown;

  const preferences = await getPreferences(user.id);
  const requestedView =
    requestedMode === "reader" || requestedMode === "original" ? requestedMode : null;
  const view: "original" | "reader" = semantic
    ? requestedView ?? preferences.readerMode
    : markdown
      ? requestedView ?? "reader"
      : "original";

  const isPdf =
    (item.mime ?? "").toLowerCase() === "application/pdf" ||
    /\.pdf$/i.test(item.entryPath ?? "");
  const annotations = semantic || isPdf
    ? await listAnnotations(user.id, item.id)
    : [];

  let contentToken: string | null = null;
  if (item.entryPath) {
    try {
      contentToken = await mintContentToken({
        itemId: item.id,
        mode: item.interactive ? "interactive" : "static",
        userId: user.id,
      });
    } catch {
      contentToken = null;
    }
  }

  const isOwner = !readOnly && user.isOwner;
  const changesets = isOwner ? await getItemChangesets(user.id, item.id) : [];
  const shares = isOwner ? await listShares(user.id, item.id) : [];
  const sharesNow = isOwner
    ? await withUser(user.id, async (client) => {
        const result = await client.query<{ now_ms: string }>(
          "select (extract(epoch from now()) * 1000)::bigint::text as now_ms",
        );
        return Number(result.rows[0]?.now_ms ?? 0);
      })
    : 0;

  return (
    <ReaderWorkspace
      key={item.id}
      slug={item.slug}
      itemId={item.id}
      title={item.title}
      contentKind={contentKind}
      view={view}
      supportsModeToggle={supportsModeToggle}
      readOnly={readOnly}
      canAnnotate={!readOnly && (semantic || isPdf) && Boolean(item.currentChangesetId)}
      currentChangesetId={item.currentChangesetId}
      annotations={annotations}
      notes={item.notes}
      preferences={preferences}
      isOwner={isOwner}
      changesets={changesets}
      shares={shares}
      sharesNow={sharesNow}
      readState={item.readState}
      details={{
        date: formatDate(item.publishedAt ?? item.createdAt),
        summary: item.summary,
        category: item.category,
        typeLabel: item.type.replace("-", " "),
        relPath: item.relPath,
        entryPath: item.entryPath,
        mime: item.mime,
        agentName: item.agentName,
        updatedAt: item.updatedAt,
        tags: item.tags,
        status: item.status,
        schemaVersion: item.schemaVersion ?? null,
        gitStatus: item.gitStatus,
        activityAt: item.activityAt,
        sourceDate: item.sourceDate,
        sourceMtime: item.sourceMtime,
        honorSourceDate: item.honorSourceDate,
      }}
    >
      {contentToken ? <ReaderSession /> : null}
      <DocumentView
        title={item.title}
        entryPath={item.entryPath}
        mime={item.mime}
        files={item.files}
        interactive={item.interactive}
        contentToken={contentToken}
        view={view}
        contentKind={contentKind}
        immersive
        progress={
          readOnly
            ? undefined
            : { slug: item.slug, itemId: item.id, initial: item.readState?.progress ?? 0 }
        }
        annotations={annotations}
        changesetId={item.currentChangesetId}
      />
    </ReaderWorkspace>
  );
}
