import { localSearch } from "@/lib/local-search";
import { thumbnail } from "@/lib/media";
import Link from "next/link";
import "../browse.css";
import { getLibraryVideos, getSourceCounts, getVideoTypeCounts, VIDEO_TYPES, type LibrarySort } from "@/lib/browse";
import { LibraryToolbar } from "@/components/browse/LibraryToolbar";
import { formatDuration, formatDate, formatCount } from "@/lib/format";
import { decodeEntities } from "@/lib/text";

export const dynamic = "force-dynamic";
export const metadata = { title: "Library", alternates: { canonical: "/library" } };

const PAGE = 24;
const MAX_PAGES = 40;
const SORTS: LibrarySort[] = ["recent", "cited", "viewed", "longest"];

interface SP { mode?: string; source?: string; type?: string; topic?: string; sort?: string; q?: string; page?: string }

/** Render a ts_headline excerpt (\u0001…\u0002 mark matches) as text + <mark>. */
function Snippet({ text }: { text: string }) {
  const parts = decodeEntities(text).split(/(\u0001[^\u0002]*\u0002)/);
  return (
    <p className="vsnip">
      …{parts.map((p, i) =>
        p.startsWith("\u0001") ? <mark key={i}>{p.slice(1, -1)}</mark> : <span key={i}>{p}</span>
      )}…
    </p>
  );
}

export default async function LibraryPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const sort = SORTS.find((s) => s === sp.sort) ?? "recent";
  const page = Math.min(MAX_PAGES, Math.max(1, parseInt(sp.page || "1", 10) || 1));
  const limit = PAGE * page;
  const source = sp.source === "youtube" || sp.source === "x" ? sp.source : sp.type === "X Space" ? "x" : undefined;
  const type = source === "x" ? undefined : VIDEO_TYPES.find((t) => t !== "X Space" && t === sp.type);
  const topic = typeof sp.topic === "string" && /^[a-z0-9-]{1,60}$/.test(sp.topic) ? sp.topic : undefined;
  const q = typeof sp.q === "string" ? sp.q.slice(0, 200) : "";

  const semantic = sp.mode === "semantic" && !!q.trim();
  const hits = semantic ? await localSearch(q.trim()).catch(() => null) : null;
  const passages = new Map(hits?.map(hit => [hit.id, hit]));
  const [{ rows, total }, typeCounts, counts] = await Promise.all([
    getLibraryVideos({ source, type, topic, q: hits ? undefined : q, rankedIds: hits?.map(hit => hit.id), sort, limit, offset: 0 }),
    getVideoTypeCounts().catch(() => []),
    getSourceCounts(),
  ]);

  return (
    <div className="wrap">
      <LibraryToolbar source={source || "all"} counts={counts} type={type || "all"} sort={sort} q={q} types={source === "x" ? [] : typeCounts.filter(t => t.type !== "X Space")} />

      <div className="count-line" role="status">
        {semantic && !hits && "Meaning search is temporarily unavailable. Showing keyword results. "}
        Showing <b>{rows.length}</b> of {formatCount(total)} {total === 1 ? "recording" : "recordings"}
        {hits ? <> related to “{q}”</> : q ? <> matching “{q}” in titles, channels, tags or transcripts</> : null}
        {topic ? <> in topic “{topic}”</> : null}
      </div>

      {rows.length === 0 ? (
        <div className="count-line" style={{ padding: "40px 0" }}>No recordings match — try a different filter or search.</div>
      ) : (
        <div className="lib-grid">
          {rows.map((v) => {
            const passage = passages.get(v.youtube_id);
            return (
            <Link
              className="vcard"
              key={v.youtube_id}
              href={passage?.sec != null ? `/video/${v.youtube_id}?t=${passage.sec}` : v.matched_in === "transcript" && q ? `/video/${v.youtube_id}?q=${encodeURIComponent(q)}` : `/video/${v.youtube_id}`}
            >
              <div className="th">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={thumbnail(v.youtube_id, "mqdefault")} alt="" loading="lazy" />
                {v.video_type ? <span className="type">{v.video_type}</span> : null}
                <span className="dur">{formatDuration(v.duration_seconds)}</span>
              </div>
              <div className="body">
                {v.video_type === "Interview" && v.channel_name && <div className="guest-host">{v.channel_name}</div>}
                <div className="vtitle">{decodeEntities(v.title)}</div>
                <div className="vmeta">
                  {v.published_at ? <span>{formatDate(v.published_at)}</span> : null}
                  <span className="sep">·</span>
                  {passage ? <span className="seg">{passage.sec == null ? "Transcript match" : "Jump to " + (formatDuration(passage.sec) || "0:00")}</span> : v.segment_count ? <span className="seg">{v.segment_count} segments</span> : <span>Transcript</span>}
                  {v.view_count ? <><span className="sep">·</span><span>{formatCount(v.view_count)} views</span></> : null}
                  {v.cite_count ? <><span className="sep">·</span><span>{v.cite_count} cites</span></> : null}
                </div>
                {passage && <p className="vsnip">…{passage.excerpt}…</p>}
                {v.matched_in === "transcript" && v.snippet ? <Snippet text={v.snippet} /> : null}
                {v.tags.length > 0 && (
                  <div className="vfoot"><div className="tags">{v.tags.map((t) => <span className="tg" key={t}>{t}</span>)}</div></div>
                )}
              </div>
            </Link>
          ); })}
        </div>
      )}

      {rows.length < total && page < MAX_PAGES && (
        <div className="loadmore">
          <Link className="btn" href={{ query: { ...sp, page: page + 1 } }} scroll={false}>Load {Math.min(PAGE, total - rows.length)} more ↓</Link>
        </div>
      )}
    </div>
  );
}
